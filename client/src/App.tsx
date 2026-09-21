import { ChangeEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { getAudit, getAuthStatus, getConfig, getHealth, getSyncStatus, getViewerBilling, importTransfers, login, logout, saveConfig, syncTransfers } from './api';
import type { AccountSummary, AuditResponse, AuthStatus, BillingReport, Config, Summary, SyncStatus, Transfer } from './types';

type View = 'summary' | 'daily' | 'transactions' | 'billing' | 'commissions' | 'config';
type Flow = { inbound: number; outbound: number };
type CommissionRow = { account: string; count: number; inboundCount: number; outboundCount: number; summaryCount: number; inbound: number; outbound: number; payInVolume: number; payOutVolume: number; volume: number; walletFee: number; platformFee: number; payInFee: number; payOutFee: number; charged: number; expected: number; difference: number; effectiveRate: number };

const money = new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS', maximumFractionDigits: 2 });
const pct = new Intl.NumberFormat('es-AR', { style: 'percent', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const emptySummary: Summary = { count: 0, inbound: 0, outbound: 0, net: 0, charged: 0, expected: 0, deviation: 0, accountCount: 0, clientCount: 0, accounts: [] };
const defaultConfig: Config = { walletRate: .0102, capRates: { IN: .03, OUT: .002 }, contractedRates: { TRANSACTION: .0198, OUTBOUND: .002, C2C_INTERCOMPANY: .0288 }, accountRates: {} };

function format(value: number): string { return money.format(value || 0); }
function todayIso(): string { const date = new Date(); return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`; }
function formatRecordDate(value?: string): string { if (!value) return 'sin registros'; const [year, month, day] = value.split('-').map(Number); return Number.isFinite(year) && Number.isFinite(month) && Number.isFinite(day) ? new Intl.DateTimeFormat('es-AR', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(year, month - 1, day))) : value; }
function nextRecordDate(value?: string): string | undefined { if (!value) return undefined; const [year, month, day] = value.split('-').map(Number); if (![year, month, day].every(Number.isFinite)) return undefined; const date = new Date(Date.UTC(year, month - 1, day + 1)); return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`; }
function flow(transfer: Transfer): Flow { return { inbound: transfer.transferredAmount ?? (transfer.direction === 'IN' ? transfer.amount : 0), outbound: transfer.withdrawalAmount ?? (transfer.direction === 'OUT' ? transfer.amount : 0) }; }

function csvRows(text: string): Record<string, string>[] {
  const source = text.replace(/^\uFEFF/, '').trim();
  if (!source) throw new Error('El CSV está vacío.');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const lineEnd = source.indexOf('\n');
  const separator = source.slice(0, lineEnd < 0 ? source.length : lineEnd).includes(';') ? ';' : ',';
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];
    if (char === '"' && quoted && next === '"') { field += '"'; index += 1; continue; }
    if (char === '"') { quoted = !quoted; continue; }
    if (char === separator && !quoted) { row.push(field.trim()); field = ''; continue; }
    if ((char === '\n' || char === '\r') && !quoted) { if (char === '\r' && next === '\n') index += 1; row.push(field.trim()); field = ''; if (row.some(Boolean)) rows.push(row); row = []; continue; }
    field += char;
  }
  if (field || row.length) { row.push(field.trim()); rows.push(row); }
  if (rows.length < 2) throw new Error('El CSV necesita encabezados y al menos una fila.');
  const keys = rows.shift()!.map((key) => key.trim());
  return rows.map((values) => Object.fromEntries(keys.map((key, index) => [key, values[index] ?? ''])));
}

function exportCsv(transfers: Transfer[]): void {
  const header = ['fecha', 'cuenta', 'entrante', 'saliente', 'monto_total', 'fee_plataforma', 'fee_coelsa', 'fee_global', 'tope_esperado', 'desvio', 'referencia'];
  const lines = transfers.map((transfer) => { const values = flow(transfer); return [transfer.occurredAt, transfer.account, values.inbound, values.outbound, transfer.amount, transfer.platformFee, transfer.networkFee, transfer.globalFee, transfer.expectedGlobalFee, transfer.deviation, transfer.reference].map((value) => `"${String(value ?? '').replaceAll('"', '""')}"`).join(','); });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([[header.join(','), ...lines].join('\n')], { type: 'text/csv;charset=utf-8' }));
  link.download = 'auditoria-comisiones.csv';
  link.click();
  URL.revokeObjectURL(link.href);
}

function dailyRows(transfers: Transfer[]): Array<{ date: string; account: string; invoices: number; inbound: number; outbound: number; net: number; charged: number; expected: number; deviation: number }> {
  const rows = new Map<string, { date: string; account: string; invoices: number; inbound: number; outbound: number; net: number; charged: number; expected: number; deviation: number }>();
  for (const transfer of transfers) {
    const date = (transfer.periodStart || transfer.occurredAt).slice(0, 10);
    const account = transfer.account || 'Sin cuenta';
    const values = flow(transfer);
    const key = `${date}::${account}`;
    const row = rows.get(key) ?? { date, account, invoices: 0, inbound: 0, outbound: 0, net: 0, charged: 0, expected: 0, deviation: 0 };
    row.invoices += 1;
    row.inbound += values.inbound;
    row.outbound += values.outbound;
    row.net += values.inbound - values.outbound;
    row.charged += transfer.globalFee;
    row.expected += transfer.expectedGlobalFee;
    row.deviation += transfer.deviation;
    rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) => b.date.localeCompare(a.date) || a.account.localeCompare(b.account, 'es-AR'));
}

function commissionTransfers(transfers: Transfer[]): Transfer[] {
  const detailedDays = new Set(transfers.filter((transfer) => !transfer.id.startsWith('invoice:')).map((transfer) => `${(transfer.periodStart || transfer.occurredAt).slice(0, 10)}::${transfer.account || 'Sin cuenta'}`));
  return transfers.filter((transfer) => {
    const date = (transfer.periodStart || transfer.occurredAt).slice(0, 10);
    const account = transfer.account || 'Sin cuenta';
    return !transfer.id.startsWith('invoice:') || !detailedDays.has(`${date}::${account}`);
  });
}

function commissionRows(transfers: Transfer[]): CommissionRow[] {
  const grouped = new Map<string, Omit<CommissionRow, 'effectiveRate'>>();
  for (const transfer of commissionTransfers(transfers)) {
    const account = transfer.account || 'Sin cuenta';
    const isSummary = transfer.id.startsWith('invoice:');
    const row = grouped.get(account) ?? { account, count: 0, inboundCount: 0, outboundCount: 0, summaryCount: 0, inbound: 0, outbound: 0, payInVolume: 0, payOutVolume: 0, volume: 0, walletFee: 0, platformFee: 0, payInFee: 0, payOutFee: 0, charged: 0, expected: 0, difference: 0 };
    const values = flow(transfer);
    row.count += 1;
    row.inbound += values.inbound;
    row.outbound += values.outbound;
    row.volume += values.inbound + values.outbound;
    row.walletFee += transfer.networkFee;
    row.platformFee += transfer.platformFee;
    if (isSummary) row.summaryCount += 1;
    else if (transfer.direction === 'OUT') { row.outboundCount += 1; row.payOutVolume += transfer.amount; row.payOutFee += transfer.globalFee; }
    else { row.inboundCount += 1; row.payInVolume += transfer.amount; row.payInFee += transfer.globalFee; }
    row.charged += transfer.globalFee;
    row.expected += transfer.expectedGlobalFee;
    row.difference += transfer.globalFee - transfer.expectedGlobalFee;
    grouped.set(account, row);
  }
  return [...grouped.values()].map((row) => ({ ...row, effectiveRate: row.volume ? row.charged / row.volume : 0 })).sort((a, b) => a.account.localeCompare(b.account, 'es-AR'));
}

function feeRate(fee: number, volume: number): number { return volume ? fee / volume : 0; }

export default function App() {
  const initialDate = todayIso();
  const [view, setView] = useState<View>('summary');
  const [config, setConfig] = useState<Config>(defaultConfig);
  const [audit, setAudit] = useState<AuditResponse>({ transfers: [], summary: emptySummary });
  const [from, setFrom] = useState(initialDate);
  const [to, setTo] = useState(initialDate);
  const [query, setQuery] = useState('');
  const [onlyDeviation, setOnlyDeviation] = useState(false);
  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [apiReady, setApiReady] = useState(false);
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [viewerEmail, setViewerEmail] = useState('Martin.cuentaa1@gmail.com');
  const [billing, setBilling] = useState<BillingReport | null>(null);
  const params = useMemo(() => { const value = new URLSearchParams(); if (from) value.set('from', from); if (to) value.set('to', to); if (query) value.set('q', query); if (onlyDeviation) value.set('onlyDeviation', '1'); return value; }, [from, to, query, onlyDeviation]);
  const load = useCallback(async () => { try { setAudit(await getAudit(params)); } catch (error) { setNotice((error as Error).message); } }, [params]);

  useEffect(() => {
    let active = true;
    void getAuthStatus().then((status) => {
      if (!active) return;
      setAuth(status);
      if (!status.authenticated) return;
      return Promise.all([getConfig().then(setConfig), getHealth().then((health) => setApiReady(health.apiConfigured)), getSyncStatus().then(setSyncStatus)]).then(load);
    }).catch((error: Error) => { if (active) setNotice(error.message); });
    return () => { active = false; };
  }, [load]);

  async function signIn(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    try { setBusy(true); const status = await login(loginEmail, loginPassword); setAuth(status); setLoginPassword(''); await Promise.all([getConfig().then(setConfig), getHealth().then((health) => setApiReady(health.apiConfigured)), getSyncStatus().then(setSyncStatus)]); await load(); }
    catch (error) { setNotice((error as Error).message); }
    finally { setBusy(false); }
  }

  async function signOut(): Promise<void> {
    try { await logout(); setAuth({ configured: Boolean(auth?.configured), authenticated: false, email: null }); setAudit({ transfers: [], summary: emptySummary }); setApiReady(false); setSyncStatus(null); }
    catch (error) { setNotice((error as Error).message); }
  }

  async function upload(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      setBusy(true);
      const raw = await file.text();
      const parsed = file.name.toLowerCase().endsWith('.json') ? JSON.parse(raw) : csvRows(raw);
      const transfers = Array.isArray(parsed) ? parsed : parsed.transfers;
      if (!Array.isArray(transfers)) throw new Error('El JSON debe ser un arreglo o incluir transfers.');
      const result = await importTransfers(transfers);
      setNotice(`Se importaron ${result.imported} transferencias.`);
      await Promise.all([load(), getSyncStatus().then(setSyncStatus)]);
    } catch (error) { setNotice((error as Error).message); }
    finally { setBusy(false); event.target.value = ''; }
  }

  async function sync(): Promise<void> {
    try { setBusy(true); const result = await syncTransfers(from, to); setNotice(`Sincronización terminada: ${result.received} movimientos recibidos, ${result.inserted} nuevos.`); await Promise.all([load(), getSyncStatus().then(setSyncStatus)]); }
    catch (error) { setNotice((error as Error).message); }
    finally { setBusy(false); }
  }

  async function syncCurrentYear(): Promise<void> {
    const year = new Date().getFullYear();
    const yearFrom = `${year}-01-01`;
    const yearTo = `${year}-12-31`;
    try {
      setBusy(true);
      const result = await syncTransfers(yearFrom, yearTo);
      setFrom(yearFrom);
      setTo(yearTo);
      setNotice(`Histórico ${year} sincronizado: ${result.received} movimientos recibidos, ${result.inserted} nuevos.`);
      setAudit(await getAudit(new URLSearchParams({ from: yearFrom, to: yearTo })));
      setSyncStatus(await getSyncStatus());
    } catch (error) { setNotice((error as Error).message); }
    finally { setBusy(false); }
  }

  async function loadBilling(): Promise<void> {
    try { setBusy(true); setBilling(await getViewerBilling(viewerEmail)); setNotice('Facturación por período actualizada.'); }
    catch (error) { setNotice((error as Error).message); }
    finally { setBusy(false); }
  }

  async function updateRules(nextConfig: Config = config): Promise<void> {
    try { setBusy(true); const updated = await saveConfig({ walletRate: nextConfig.walletRate, capRates: nextConfig.capRates, contractedRates: nextConfig.contractedRates }); setConfig(updated); setNotice('Reglas actualizadas.'); await load(); }
    catch (error) { setNotice((error as Error).message); }
    finally { setBusy(false); }
  }

  function selectAccount(account: string): void {
    setQuery(account);
    setView('transactions');
    const nextParams = new URLSearchParams(params);
    nextParams.set('q', account);
    void getAudit(nextParams).then(setAudit).catch((error: Error) => setNotice(error.message));
  }

  const rows = dailyRows(audit.transfers);
  if (auth === null) return notice ? <SessionError message={notice} retry={() => window.location.reload()} /> : <main className="login-shell"><div className="login-card"><p className="eyebrow">CIRCO / AUDIT</p><h1>Verificando sesión…</h1></div></main>;
  if (!auth.authenticated) return <LoginView configured={auth.configured} email={loginEmail} password={loginPassword} setEmail={setLoginEmail} setPassword={setLoginPassword} submit={signIn} busy={busy} notice={notice} />;
  return <>
    <header>
      <div className="brand"><b>C</b>circo<span>/audit</span></div>
      <nav className="nav">{([['summary', 'Resumen'], ['daily', 'Diario'], ['transactions', 'Transacciones'], ['billing', 'Facturación'], ['commissions', 'Comisiones'], ['config', 'Config']] as Array<[View, string]>).map(([key, label]) => <button key={key} className={view === key ? 'active' : ''} onClick={() => { setView(key); if (key === 'billing' && !billing) void loadBilling(); }}>{label}</button>)}</nav>
      <div className="header-actions"><span className="user-pill">{auth.email}</span><button className="link" onClick={() => void signOut()}>Salir</button><div className={`status ${apiReady ? 'ready' : ''}`}><i /> {apiReady ? 'API lista' : 'Modo local'}</div></div>
    </header>
    <main>
      <section className="hero"><div><p className="eyebrow">CONTROL FINANCIERO</p><h1>Comisiones claras,<br /><em>desvíos visibles.</em></h1><p>Un resumen simple de lo entrante, lo saliente y lo cobrado de más.</p><div className="notice sync-status" aria-live="polite">{syncStatus ? syncStatus.latestRecordDate ? <><strong>Último registro descargado: {formatRecordDate(syncStatus.latestRecordDate)}.</strong><span>Para continuar sin repetir, sincronizá desde {formatRecordDate(nextRecordDate(syncStatus.latestRecordDate))}.</span></> : <strong>Todavía no hay registros descargados.</strong> : <span>Consultando la última fecha descargada…</span>}</div></div><div className="actions"><button className="primary" disabled={busy} onClick={() => void sync()}>Sincronizar API</button><button className="button" disabled={busy} onClick={() => void syncCurrentYear()}>Histórico {new Date().getFullYear()}</button><label className="button">Importar CSV / JSON<input hidden type="file" accept=".csv,.json" onChange={upload} /></label></div></section>
      <Filters from={from} to={to} query={query} onlyDeviation={onlyDeviation} setFrom={setFrom} setTo={setTo} setQuery={setQuery} setOnlyDeviation={setOnlyDeviation} apply={() => void load()} setPeriod={() => { setFrom('2026-05-15'); setTo('2026-05-21'); }} />
      {notice && <div className="notice">{notice}<button onClick={() => setNotice('')}>×</button></div>}
      {view !== 'commissions' && <Metrics summary={audit.summary} />}
      {view === 'summary' && <SummaryView summary={audit.summary} onExport={() => exportCsv(audit.transfers)} onConfig={() => setView('config')} onAccountSelect={selectAccount} config={config} />}
      {view === 'daily' && <DailyView rows={rows} />}
      {view === 'transactions' && <TransactionsView transfers={audit.transfers} onExport={() => exportCsv(audit.transfers)} />}
      {view === 'billing' && <BillingView email={viewerEmail} setEmail={setViewerEmail} report={billing} load={() => void loadBilling()} busy={busy} />}
      {view === 'commissions' && <CommissionsView transfers={audit.transfers} from={from} to={to} />}
      {view === 'config' && <ConfigView config={config} setConfig={setConfig} save={(nextConfig) => void updateRules(nextConfig)} busy={busy} />}
    </main>
  </>;
}

function LoginView({ configured, email, password, setEmail, setPassword, submit, busy, notice }: { configured: boolean; email: string; password: string; setEmail: (value: string) => void; setPassword: (value: string) => void; submit: (event: React.FormEvent<HTMLFormElement>) => void; busy: boolean; notice: string }) {
  return <main className="login-shell"><form className="login-card" onSubmit={submit}><p className="eyebrow">CIRCO / AUDIT</p><h1>Acceso seguro</h1><p>Ingresá para consultar y auditar los movimientos de HG.</p>{!configured && <div className="notice">Falta configurar <code>ADMIN_PASSWORD_HASH</code> en el servidor.</div>}{notice && <div className="notice">{notice}</div>}<label>Usuario<input value={email} onChange={(event) => setEmail(event.target.value)} autoComplete="username" disabled={!configured} /></label><label>Contraseña<input value={password} onChange={(event) => setPassword(event.target.value)} type="password" autoComplete="current-password" disabled={!configured} /></label><button className="primary" disabled={busy || !configured}>{busy ? 'Ingresando…' : 'Ingresar'}</button></form></main>;
}

function SessionError({ message, retry }: { message: string; retry: () => void }) {
  return <main className="login-shell"><div className="login-card"><p className="eyebrow">CIRCO / AUDIT</p><h1>No se pudo conectar</h1><p>{message}</p><button className="primary" onClick={retry}>Reintentar</button></div></main>;
}

function Filters({ from, to, query, onlyDeviation, setFrom, setTo, setQuery, setOnlyDeviation, apply, setPeriod }: { from: string; to: string; query: string; onlyDeviation: boolean; setFrom: (value: string) => void; setTo: (value: string) => void; setQuery: (value: string) => void; setOnlyDeviation: (value: boolean) => void; apply: () => void; setPeriod: () => void }) {
  return <section className="filters"><label>Desde<input value={from} onChange={(event) => setFrom(event.target.value)} type="date" /></label><label>Hasta<input value={to} onChange={(event) => setTo(event.target.value)} type="date" /></label><label className="search">Buscar<input value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => event.key === 'Enter' && apply()} placeholder="Cuenta, COELSA o ID" /></label><label className="check"><input checked={onlyDeviation} onChange={(event) => setOnlyDeviation(event.target.checked)} type="checkbox" /> Solo con desvío</label><button className="link" onClick={apply}>Aplicar</button><button className="link period" onClick={setPeriod}>15–21 mayo</button></section>;
}

function Metrics({ summary }: { summary: Summary }) {
  return <section className="metrics"><Metric label="Entrante" value={format(summary.inbound)} detail="Transferido en el período" /><Metric label="Saliente" value={format(summary.outbound)} detail="Retiros en el período" /><Metric label="Neto" value={format(summary.net)} detail="Entrante − saliente" /><Metric label="Clientes / cuentas" value={summary.clientCount.toLocaleString('es-AR')} detail={`${summary.accountCount.toLocaleString('es-AR')} cuentas activas`} /><Metric label="Fee global cobrado" value={format(summary.charged)} detail={`${summary.count.toLocaleString('es-AR')} registros`} /><Metric label="Fee esperado" value={format(summary.expected)} detail={`sobre ${format(summary.inbound + summary.outbound)}`} /><Metric label="Desvío" value={format(summary.deviation)} detail={summary.deviation < 0 ? 'Cobro por encima del tope' : 'Cobro por debajo del tope'} bad={summary.deviation < 0} /><Metric label="Volumen total" value={format(summary.inbound + summary.outbound)} detail="Entrante + saliente" /></section>;
}

function SummaryView({ summary, onExport, onConfig, onAccountSelect, config }: { summary: Summary; onExport: () => void; onConfig: () => void; onAccountSelect: (account: string) => void; config: Config }) {
  return <><section className="panel"><div className="panel-head"><div><p className="eyebrow">RESUMEN POR CUENTA</p><h2>Qué pasó en el período</h2></div><button className="link" onClick={onExport}>Exportar CSV</button></div><div className="scroll"><table><thead><tr><th>Cuenta</th><th>Registros</th><th>Entrante</th><th>Saliente</th><th>Neto</th><th>Fee global</th><th>Desvío</th></tr></thead><tbody>{summary.accounts.length === 0 ? <tr><td colSpan={7} className="empty">No hay datos para este período.</td></tr> : summary.accounts.map((account) => <AccountRow key={account.account} account={account} onSelect={onAccountSelect} />)}</tbody></table></div></section><section className="grid"><article className="panel rules"><p className="eyebrow">REGLA ACTIVA</p><h2>Cómo se audita</h2><Rule label="Pay In" value={config.capRates.IN} /><Rule label="Pay Out" value={config.capRates.OUT} /><p>Desvío = fee esperado − fee global cobrado. Un valor negativo implica cobro por encima del tope.</p><button className="link" onClick={onConfig}>Configurar reglas →</button></article></section></>;
}

function AccountRow({ account, onSelect }: { account: AccountSummary; onSelect: (account: string) => void }) {
  return <tr className="account-row" onClick={() => onSelect(account.account)} title={`Ver registros de ${account.account}`} tabIndex={0} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onSelect(account.account); } }}><td>{account.account}</td><td>{account.count.toLocaleString('es-AR')}</td><td>{format(account.inbound)}</td><td>{format(account.outbound)}</td><td className={account.inbound - account.outbound < 0 ? 'negative' : 'positive'}>{format(account.inbound - account.outbound)}</td><td>{format(account.charged)}</td><td className={account.deviation < 0 ? 'negative' : 'positive'}>{format(account.deviation)}</td></tr>;
}

function DailyView({ rows }: { rows: Array<{ date: string; account: string; invoices: number; inbound: number; outbound: number; net: number; charged: number; expected: number; deviation: number }> }) {
  return <section className="panel"><div className="panel-head"><div><p className="eyebrow">EVOLUCIÓN DIARIA</p><h2>Totales por día y cuenta</h2></div><small>{rows.length.toLocaleString('es-AR')} filas</small></div><div className="scroll"><table><thead><tr><th>Día</th><th>Cuenta</th><th>Registros</th><th>Entrante</th><th>Saliente</th><th>Neto</th><th>Fee global</th><th>Fee esperado</th><th>Desvío</th></tr></thead><tbody>{rows.length === 0 ? <tr><td colSpan={9} className="empty">No hay datos para este período.</td></tr> : rows.map((row) => <tr key={`${row.date}-${row.account}`}><td>{row.date}</td><td>{row.account}</td><td>{row.invoices.toLocaleString('es-AR')}</td><td>{format(row.inbound)}</td><td>{format(row.outbound)}</td><td className={row.net < 0 ? 'negative' : 'positive'}>{format(row.net)}</td><td>{format(row.charged)}</td><td>{format(row.expected)}</td><td className={row.deviation < 0 ? 'negative' : 'positive'}>{format(row.deviation)}</td></tr>)}</tbody></table></div></section>;
}

function TransactionsView({ transfers, onExport }: { transfers: Transfer[]; onExport: () => void }) {
  return <section className="panel"><div className="panel-head"><div><p className="eyebrow">DETALLE</p><h2>Registros auditados</h2></div><div className="actions"><small>{transfers.length.toLocaleString('es-AR')} registros</small><button className="link" onClick={onExport}>Exportar CSV</button></div></div><div className="scroll"><table><thead><tr><th>Fecha</th><th>Cuenta</th><th>Entrante</th><th>Saliente</th><th>Total</th><th>Plataforma</th><th>COELSA</th><th>Global</th><th>Esperado</th><th>Desvío</th><th>Referencia</th></tr></thead><tbody>{transfers.length === 0 ? <tr><td colSpan={11} className="empty">No hay movimientos para estos filtros.</td></tr> : transfers.map((transfer) => { const values = flow(transfer); return <tr key={transfer.id}><td>{new Date(transfer.occurredAt).toLocaleString('es-AR', { dateStyle: 'short', timeStyle: 'short' })}</td><td>{transfer.account}</td><td>{format(values.inbound)}</td><td>{format(values.outbound)}</td><td>{format(transfer.amount)}</td><td>{format(transfer.platformFee)}</td><td>{format(transfer.networkFee)}</td><td>{format(transfer.globalFee)}</td><td>{format(transfer.expectedGlobalFee)}</td><td className={transfer.deviation < -.01 ? 'negative' : transfer.deviation > .01 ? 'positive' : ''}>{format(transfer.deviation)}</td><td>{transfer.reference}</td></tr>; })}</tbody></table></div></section>;
}

const billingPeriods = [
  ['2026-05-15', '2026-05-21'], ['2026-05-22', '2026-05-28'], ['2026-05-29', '2026-06-04'],
  ['2026-06-05', '2026-06-11'], ['2026-06-12', '2026-06-18'], ['2026-06-19', '2026-06-25'],
  ['2026-06-26', '2026-07-02'], ['2026-07-03', '2026-07-09'], ['2026-07-10', '2026-07-17'],
  ['2026-07-18', '2026-07-24'], ['2026-07-25', '2026-07-31'], ['2026-08-01', '2026-08-07'],
  ['2026-08-08', '2026-08-14'], ['2026-08-15', '2026-08-21'], ['2026-08-22', '2026-08-28'],
  ['2026-08-29', '2026-09-04'], ['2026-09-05', '2026-09-11'], ['2026-09-12', '2026-09-18'],
  ['2026-09-19', '2026-09-25'], ['2026-09-26', '2026-09-30'],
] as const;

function shortDate(value: string): string { const [year, month, day] = value.split('-'); return `${day}/${month}/${year}`; }

function BillingView({ email, setEmail, report, load, busy }: { email: string; setEmail: (value: string) => void; report: BillingReport | null; load: () => void; busy: boolean }) {
  const totals = new Map<string, { amount: number; walletFee: number; platformFee: number; globalFee: number; count: number }>();
  for (const [from, to] of billingPeriods) {
    const days = report?.days.filter((day) => day.date >= from && day.date <= to) ?? [];
    totals.set(`${from}:${to}`, days.reduce((total, day) => ({ amount: total.amount + day.amount, walletFee: total.walletFee + day.walletFee, platformFee: total.platformFee + day.platformFee, globalFee: total.globalFee + day.globalFee, count: total.count + day.count }), { amount: 0, walletFee: 0, platformFee: 0, globalFee: 0, count: 0 }));
  }
  return <section className="panel"><div className="panel-head"><div><p className="eyebrow">FACTURACIÓN MOVIDA</p><h2>Control por período y visualizador</h2></div></div><div className="filters"><label className="search">Visualizador<input value={email} onChange={(event) => setEmail(event.target.value)} placeholder="correo@ejemplo.com" /></label><button className="primary" disabled={busy} onClick={load}>{busy ? 'Calculando…' : 'Calcular períodos'}</button></div><p>{report ? `${report.accountCount} cuentas configuradas. ` : ''}Incluye únicamente movimientos entrantes de las cajas visibles para este visualizador.</p><div className="scroll"><table><thead><tr><th>Período</th><th>Ingresos</th><th>Fee billetera / COELSA</th><th>Fee plataforma</th><th>Fee global</th><th>Transacciones</th></tr></thead><tbody>{billingPeriods.map(([from, to]) => { const total = totals.get(`${from}:${to}`)!; return <tr key={from}><td>{shortDate(from)} al {shortDate(to)}</td><td><strong>{report ? format(total.amount) : '—'}</strong></td><td>{report ? format(total.walletFee) : '—'}</td><td>{report ? format(total.platformFee) : '—'}</td><td>{report ? format(total.globalFee) : '—'}</td><td>{report ? total.count.toLocaleString('es-AR') : '—'}</td></tr>; })}</tbody></table></div></section>;
}

function CommissionsView({ transfers, from, to }: { transfers: Transfer[]; from: string; to: string }) {
  const [selectedAccount, setSelectedAccount] = useState<string | null>(null);
  const activeTransfers = useMemo(() => commissionTransfers(selectedAccount ? transfers.filter((transfer) => transfer.account === selectedAccount) : transfers), [transfers, selectedAccount]);
  const rows = useMemo(() => commissionRows(activeTransfers), [activeTransfers]);
  const totals = useMemo(() => rows.reduce((total, row) => ({
    inbound: total.inbound + row.inbound,
    outbound: total.outbound + row.outbound,
    payInVolume: total.payInVolume + row.payInVolume,
    payOutVolume: total.payOutVolume + row.payOutVolume,
    volume: total.volume + row.volume,
    walletFee: total.walletFee + row.walletFee,
    platformFee: total.platformFee + row.platformFee,
    payInFee: total.payInFee + row.payInFee,
    payOutFee: total.payOutFee + row.payOutFee,
    charged: total.charged + row.charged,
    expected: total.expected + row.expected,
    inboundCount: total.inboundCount + row.inboundCount,
    outboundCount: total.outboundCount + row.outboundCount,
    summaryCount: total.summaryCount + row.summaryCount,
  }), { inbound: 0, outbound: 0, payInVolume: 0, payOutVolume: 0, volume: 0, walletFee: 0, platformFee: 0, payInFee: 0, payOutFee: 0, charged: 0, expected: 0, inboundCount: 0, outboundCount: 0, summaryCount: 0 }), [rows]);
  const accountCount = new Set(rows.map((row) => row.account)).size;
  const difference = totals.charged - totals.expected;

  const rangeLabel = from && to ? `${shortDate(from)} al ${shortDate(to)}` : from ? `Desde ${shortDate(from)}` : to ? `Hasta ${shortDate(to)}` : 'Todo el historial';

  return <>
    <section className="commission-metrics"><Metric label="Entradas" value={format(totals.inbound)} detail={`${totals.inboundCount.toLocaleString('es-AR')} movimientos detallados`} /><Metric label="Fee billetera" value={format(totals.walletFee)} detail={`${pct.format(feeRate(totals.walletFee, totals.inbound))} sobre entradas`} /><Metric label="Fee plataforma" value={format(totals.platformFee)} detail={`${pct.format(feeRate(totals.platformFee, totals.volume))} sobre volumen`} /><Metric label="Pay In total" value={totals.payInVolume ? format(totals.payInFee) : '—'} detail={totals.payInVolume ? `${pct.format(feeRate(totals.payInFee, totals.payInVolume))} cobrado` : 'Requiere movimientos detallados'} /><Metric label="Salidas" value={format(totals.outbound)} detail={`${totals.outboundCount.toLocaleString('es-AR')} movimientos detallados`} /><Metric label="Pay Out total" value={totals.payOutVolume ? format(totals.payOutFee) : '—'} detail={totals.payOutVolume ? `${pct.format(feeRate(totals.payOutFee, totals.payOutVolume))} cobrado` : 'Requiere movimientos detallados'} /><Metric label="Fee global" value={format(totals.charged)} detail={`${pct.format(feeRate(totals.charged, totals.volume))} sobre ${format(totals.volume)}`} /><Metric label="Diferencia" value={format(difference)} detail={`${format(totals.expected)} esperado`} bad={difference > 0} /></section>
    <section className="panel commissions-view">
      <div className="panel-head"><div><p className="eyebrow">{selectedAccount ? 'DETALLE DE COMISIONES' : 'COMISIONES POR CUENTA'}</p><h2>{selectedAccount || 'Totales del rango seleccionado'}</h2><small>{rangeLabel}. {selectedAccount ? 'Cada fila corresponde a un movimiento de esta cuenta.' : 'Seleccioná una cuenta para ver sus movimientos y comisiones.'}</small></div>{selectedAccount && <button className="link" onClick={() => setSelectedAccount(null)}>← Todas las cuentas</button>}</div>
      {totals.summaryCount > 0 && <div className="notice commission-warning">Hay {totals.summaryCount.toLocaleString('es-AR')} facturas resumidas sin desglose exacto de Pay In y Pay Out. Usá Histórico {new Date().getFullYear()} para traer los movimientos individuales; los resúmenes se omiten automáticamente cuando ya existe el detalle del mismo día y cuenta.</div>}
      <div className="commission-context"><span>{selectedAccount ? `${activeTransfers.length.toLocaleString('es-AR')} movimientos o resúmenes` : `${accountCount.toLocaleString('es-AR')} cuentas`}</span><span>Período: {rangeLabel}</span>{!selectedAccount && <span>Hacé clic en una cuenta para abrir el detalle</span>}</div>
      <div className="scroll">{selectedAccount ? <CommissionMovementsTable transfers={activeTransfers} /> : <table className="commissions-table"><thead><tr><th>Cuenta</th><th>Entradas</th><th>Fee billetera</th><th>Fee plataforma</th><th>Pay In</th><th>Salidas</th><th>Pay Out</th><th>Volumen total</th><th>Fee global</th><th>Esperado</th><th>Diferencia</th></tr></thead><tbody>{rows.length === 0 ? <tr><td colSpan={11} className="empty">No hay datos para los filtros seleccionados.</td></tr> : rows.map((row) => <tr className="account-row" key={row.account} tabIndex={0} title={`Ver movimientos de ${row.account}`} onClick={() => setSelectedAccount(row.account)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setSelectedAccount(row.account); } }}><td><strong>{row.account}</strong></td><td><AmountDetail amount={row.inbound} detail={`${row.inboundCount.toLocaleString('es-AR')} mov. IN${row.summaryCount ? ` · ${row.summaryCount} resumen` : ''}`} /></td><td><AmountDetail amount={row.walletFee} detail={pct.format(feeRate(row.walletFee, row.inbound))} /></td><td><AmountDetail amount={row.platformFee} detail={pct.format(feeRate(row.platformFee, row.volume))} /></td><td><FeeDetail amount={row.payInFee} volume={row.payInVolume} hasSummary={row.summaryCount > 0} /></td><td><AmountDetail amount={row.outbound} detail={`${row.outboundCount.toLocaleString('es-AR')} mov. OUT${row.summaryCount ? ` · ${row.summaryCount} resumen` : ''}`} /></td><td><FeeDetail amount={row.payOutFee} volume={row.payOutVolume} hasSummary={row.summaryCount > 0} /></td><td>{format(row.volume)}</td><td><AmountDetail amount={row.charged} detail={pct.format(row.effectiveRate)} /></td><td>{format(row.expected)}</td><td className={row.difference > .01 ? 'negative' : row.difference < -.01 ? 'positive' : ''}>{format(row.difference)}</td></tr>)}</tbody></table>}</div>
    </section>
  </>;
}

function CommissionMovementsTable({ transfers }: { transfers: Transfer[] }) {
  return <table className="commissions-table movement-commissions-table"><thead><tr><th>Fecha</th><th>Tipo</th><th>Entrante</th><th>Fee billetera</th><th>Fee plataforma</th><th>Pay In</th><th>Saliente</th><th>Pay Out</th><th>Fee global</th><th>Tasa real</th><th>Esperado</th><th>Diferencia</th><th>Referencia</th></tr></thead><tbody>{transfers.length === 0 ? <tr><td colSpan={13} className="empty">No hay movimientos para esta cuenta y período.</td></tr> : transfers.map((transfer) => { const values = flow(transfer); const isSummary = transfer.id.startsWith('invoice:'); const difference = transfer.globalFee - transfer.expectedGlobalFee; return <tr key={transfer.id}><td>{isSummary && transfer.periodStart ? shortDate(transfer.periodStart.slice(0, 10)) : new Date(transfer.occurredAt).toLocaleString('es-AR', { dateStyle: 'short', timeStyle: 'short' })}</td><td>{isSummary ? <mark>RESUMEN</mark> : <mark className={transfer.direction === 'OUT' ? 'out' : ''}>{transfer.direction}</mark>}</td><td>{format(values.inbound)}</td><td><AmountDetail amount={transfer.networkFee} detail={pct.format(feeRate(transfer.networkFee, transfer.amount))} /></td><td><AmountDetail amount={transfer.platformFee} detail={pct.format(feeRate(transfer.platformFee, transfer.amount))} /></td><td>{transfer.direction === 'IN' && !isSummary ? <AmountDetail amount={transfer.globalFee} detail={pct.format(feeRate(transfer.globalFee, transfer.amount))} /> : <span className="muted-value">—</span>}</td><td>{format(values.outbound)}</td><td>{transfer.direction === 'OUT' && !isSummary ? <AmountDetail amount={transfer.globalFee} detail={pct.format(feeRate(transfer.globalFee, transfer.amount))} /> : <span className="muted-value">—</span>}</td><td>{format(transfer.globalFee)}</td><td>{pct.format(feeRate(transfer.globalFee, transfer.amount))}</td><td>{format(transfer.expectedGlobalFee)}</td><td className={difference > .01 ? 'negative' : difference < -.01 ? 'positive' : ''}>{format(difference)}</td><td>{transfer.reference}</td></tr>; })}</tbody></table>;
}

function AmountDetail({ amount, detail }: { amount: number; detail: string }) {
  return <span className="amount-detail"><strong>{format(amount)}</strong><small>{detail}</small></span>;
}

function FeeDetail({ amount, volume, hasSummary }: { amount: number; volume: number; hasSummary: boolean }) {
  if (!volume) return <span className="amount-detail"><strong>—</strong><small>{hasSummary ? 'Sin desglose' : 'Sin movimientos'}</small></span>;
  return <span className="amount-detail"><strong>{format(amount)}</strong><small>{pct.format(feeRate(amount, volume))}{hasSummary ? ' · parcial' : ''}</small></span>;
}

function ConfigView({ config, setConfig, save, busy }: { config: Config; setConfig: (value: Config) => void; save: (value: Config) => void; busy: boolean }) {
  const [draft, setDraft] = useState(() => ({
    walletRate: String(config.walletRate),
    capRates: { IN: String(config.capRates.IN), OUT: String(config.capRates.OUT) },
    contractedRates: { TRANSACTION: String(config.contractedRates.TRANSACTION), OUTBOUND: String(config.contractedRates.OUTBOUND), C2C_INTERCOMPANY: String(config.contractedRates.C2C_INTERCOMPANY) },
  }));
  const [error, setError] = useState('');

  useEffect(() => {
    setDraft({
      walletRate: String(config.walletRate),
      capRates: { IN: String(config.capRates.IN), OUT: String(config.capRates.OUT) },
      contractedRates: { TRANSACTION: String(config.contractedRates.TRANSACTION), OUTBOUND: String(config.contractedRates.OUTBOUND), C2C_INTERCOMPANY: String(config.contractedRates.C2C_INTERCOMPANY) },
    });
  }, [config]);

  function parseRate(value: string, label: string): number {
    const parsed = Number(value.trim().replace(',', '.'));
    if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`${label} debe ser un número válido mayor o igual a cero.`);
    return parsed;
  }

  function submit(): void {
    try {
      const nextConfig: Config = {
        ...config,
        walletRate: parseRate(draft.walletRate, 'El fee de billetera'),
        capRates: { IN: parseRate(draft.capRates.IN, 'El tope IN'), OUT: parseRate(draft.capRates.OUT, 'El tope OUT') },
        contractedRates: {
          TRANSACTION: parseRate(draft.contractedRates.TRANSACTION, 'La tasa TRANSACTION'),
          OUTBOUND: parseRate(draft.contractedRates.OUTBOUND, 'La tasa OUTBOUND'),
          C2C_INTERCOMPANY: parseRate(draft.contractedRates.C2C_INTERCOMPANY, 'La tasa C2C_INTERCOMPANY'),
        },
      };
      setError('');
      setConfig(nextConfig);
      save(nextConfig);
    } catch (validationError) {
      setError((validationError as Error).message);
    }
  }

  return <section className="panel config-view"><div className="panel-head"><div><p className="eyebrow">CONFIGURACIÓN</p><h2>Reglas de auditoría</h2></div></div><p>El token de HG permanece en el servidor. Acá solo se editan las reglas de cálculo.</p><div className="rate-summary"><strong>Pay In total: {pct.format(config.capRates.IN)}</strong><span>Billetera {pct.format(config.walletRate)} + Plataforma {pct.format(config.contractedRates.TRANSACTION)}</span><span>Pay Out {pct.format(config.capRates.OUT)} · C2C {pct.format(config.contractedRates.C2C_INTERCOMPANY)}</span></div><div className="settings"><label>Fee billetera · Pay In<input type="text" inputMode="decimal" value={draft.walletRate} onChange={(event) => setDraft({ ...draft, walletRate: event.target.value })} /></label>{(['IN', 'OUT'] as const).map((key) => <label key={key}>Tope global · {key}<input type="text" inputMode="decimal" value={draft.capRates[key]} onChange={(event) => setDraft({ ...draft, capRates: { ...draft.capRates, [key]: event.target.value } })} /></label>)}{(['TRANSACTION', 'OUTBOUND', 'C2C_INTERCOMPANY'] as const).map((key) => <label key={key}>Pactado · {key}<input type="text" inputMode="decimal" value={draft.contractedRates[key]} onChange={(event) => setDraft({ ...draft, contractedRates: { ...draft.contractedRates, [key]: event.target.value } })} /></label>)}</div>{error && <div className="notice">{error}</div>}<div className="actions right"><button className="primary" disabled={busy} onClick={submit}>Guardar reglas</button></div></section>;
}

function Metric({ label, value, detail, bad = false }: { label: string; value: string; detail: string; bad?: boolean }) { return <article className={`metric ${bad ? 'bad' : ''}`}><p>{label}</p><strong>{value}</strong><small>{detail}</small></article>; }
function Rule({ label, value }: { label: string; value: number }) { return <div className="rule"><span>{label}</span><strong>{pct.format(value)}</strong><small>tope global</small></div>; }
