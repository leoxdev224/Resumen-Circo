import { ChangeEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { createTeam, deleteTeam, getAccounts, getAudit, getAuthStatus, getBilling, getConfig, getHealth, getSyncStatus, getTeams, getViewers, getWeeklyClosures, importTransfers, login, logout, saveConfig, sendWeeklyClosure, syncTransfers, updateTeam } from './api';
import type { AccountSummary, AuditResponse, AuthStatus, BillingDay, Config, Summary, SyncStatus, Team, Transfer, Viewer, WeeklyClosure, WeeklyClosuresResponse } from './types';

type View = 'summary' | 'daily' | 'transactions' | 'commissions' | 'billing' | 'weekly' | 'teams' | 'config';
type Flow = { inbound: number; outbound: number };
type CommissionRow = { account: string; count: number; inboundCount: number; outboundCount: number; summaryCount: number; inbound: number; outbound: number; payInVolume: number; payOutVolume: number; volume: number; walletFee: number; platformFee: number; payInFee: number; payOutFee: number; charged: number; expected: number; difference: number; effectiveRate: number };

const money = new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS', maximumFractionDigits: 2 });
const dollars = new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pct = new Intl.NumberFormat('es-AR', { style: 'percent', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const emptySummary: Summary = { count: 0, inbound: 0, outbound: 0, net: 0, charged: 0, expected: 0, deviation: 0, accountCount: 0, clientCount: 0, accounts: [] };
const defaultConfig: Config = { walletRate: .0102, capRates: { IN: .03, OUT: .002 }, contractedRates: { TRANSACTION: .0198, OUTBOUND: .002, C2C_INTERCOMPANY: .0288 }, accountRates: {}, teams: [] };

function format(value: number): string { return money.format(value || 0); }
function todayIso(): string { const date = new Date(); return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`; }
function formatRecordDate(value?: string): string { if (!value) return 'sin registros'; const [year, month, day] = value.split('-').map(Number); return Number.isFinite(year) && Number.isFinite(month) && Number.isFinite(day) ? new Intl.DateTimeFormat('es-AR', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(year, month - 1, day))) : value; }
function flow(transfer: Transfer): Flow { return { inbound: transfer.transferredAmount ?? (transfer.direction === 'IN' ? transfer.amount : 0), outbound: transfer.withdrawalAmount ?? (transfer.direction === 'OUT' ? transfer.amount : 0) }; }

function latestCompletedThursday(): string {
  const today = new Date();
  const daysBack = (today.getDay() - 4 + 7) % 7 || 7;
  const thursday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - daysBack);
  return `${thursday.getFullYear()}-${String(thursday.getMonth() + 1).padStart(2, '0')}-${String(thursday.getDate()).padStart(2, '0')}`;
}

function latestThursdayOnOrBefore(value?: string): string {
  if (!value) return latestCompletedThursday();
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  const date = new Date(year, month - 1, day);
  if (Number.isNaN(date.getTime())) return latestCompletedThursday();
  const daysBack = (date.getDay() - 4 + 7) % 7;
  date.setDate(date.getDate() - daysBack);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function parseLocaleNumber(value: string): number {
  const normalized = value.trim().replace(/\s/g, '').replace(/\.(?=\d{3}(?:\D|$))/g, '').replace(',', '.');
  return Number(normalized);
}

function shortRange(from: string, to: string): string { return `${shortDate(from)} al ${shortDate(to)}`; }

function filteredClosures(report: WeeklyClosuresResponse | null, account: string): WeeklyClosure[] {
  if (!report || !account) return report?.closures ?? [];
  return report.closures.flatMap((closure) => {
    const rows = closure.rows.filter((row) => row.account === account);
    if (rows.length === 0) return [];
    return [{ ...closure, rows, transferTotal: rows.reduce((sum, row) => sum + row.transferAmount, 0), totalUsd: rows.reduce((sum, row) => sum + row.totalUsd, 0) }];
  });
}

function closurePlainMessage(closure: WeeklyClosure): string {
  const lines = [`📊 Equipo ${closure.client}`, `💵 Precio BI: ${format(closure.biPrice)}`, `🗓 Semana: ${shortRange(closure.from, closure.to)}`, `📈 Porcentaje: ${closure.ratePercent.toLocaleString('es-AR')}%`];
  closure.rows.forEach((row) => lines.push('', `👤 Titular: ${row.account}`, `↗️ Transferencia: ${format(row.transferAmount)}`, `💲 Total a cobrar en USD: ${dollars.format(row.totalUsd)}`));
  if (closure.rows.length > 1) lines.push('', `✅ Total del equipo: ${dollars.format(closure.totalUsd)}`);
  return lines.join('\n');
}

function closureCanvas(closure: WeeklyClosure): HTMLCanvasElement {
  const width = 1500;
  const rowHeight = 174;
  const headerHeight = 190;
  const tableHeaderHeight = 34;
  const totalHeight = closure.rows.length > 1 ? 78 : 0;
  const height = headerHeight + tableHeaderHeight + closure.rows.length * rowHeight + totalHeight + 48;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('No se pudo crear la imagen del cierre.');
  context.fillStyle = '#302d3d';
  context.fillRect(0, 0, width, height);
  context.fillStyle = '#ffffff';
  context.font = '700 52px Arial, sans-serif';
  context.fillText(`Equipo ${closure.client}`, 56, 78);
  context.textAlign = 'right';
  context.fillText(`Precio BI ${money.format(closure.biPrice)}`, width - 56, 78);
  context.font = '500 27px Arial, sans-serif';
  context.fillStyle = '#d8d5e1';
  context.fillText(`Semana ${shortRange(closure.from, closure.to)} · ${closure.ratePercent.toLocaleString('es-AR')}%`, width - 56, 132);
  context.textAlign = 'left';
  const fit = (value: string, maxWidth: number): string => { let text = value; while (text.length > 1 && context.measureText(text).width > maxWidth) text = `${text.slice(0, -2)}…`; return text; };
  closure.rows.forEach((row, rowIndex) => {
    const top = headerHeight + tableHeaderHeight + rowIndex * rowHeight;
    context.fillStyle = rowIndex % 2 ? '#393646' : '#373442';
    context.fillRect(44, top + 8, width - 88, rowHeight - 18);
    context.strokeStyle = '#716c7e';
    context.lineWidth = 2;
    context.strokeRect(44, top + 8, width - 88, rowHeight - 18);
    context.font = '700 20px Arial, sans-serif';
    context.fillStyle = '#ccff52';
    context.fillText(`RESUMEN SEMANAL · CAJA ${rowIndex + 1}`, 72, top + 45);
    context.font = '700 29px Arial, sans-serif';
    context.fillStyle = '#ffffff';
    context.fillText(fit(row.account, 610), 72, top + 86);
    const columns = [72, 650, 1040];
    const labels = ['Transferencia', 'Total a cobrar en USD', 'Semana'];
    const values = [money.format(row.transferAmount), dollars.format(row.totalUsd), shortRange(closure.from, closure.to)];
    context.font = '500 18px Arial, sans-serif';
    context.fillStyle = '#bdb8c8';
    labels.forEach((label, index) => context.fillText(label, columns[index], top + 119));
    context.font = '700 24px Arial, sans-serif';
    context.fillStyle = '#ffffff';
    values.forEach((value, index) => context.fillText(value, columns[index], top + 149));
  });
  if (closure.rows.length > 1) {
    context.font = '700 27px Arial, sans-serif';
    context.fillStyle = '#ccff52';
    context.textAlign = 'right';
    context.fillText(`Total del equipo: ${dollars.format(closure.totalUsd)}`, width - 56, height - 48);
  }
  return canvas;
}

function downloadClosureImage(closure: WeeklyClosure): void {
  const link = document.createElement('a');
  link.href = closureCanvas(closure).toDataURL('image/png');
  link.download = `cierre-${closure.to}-${closure.client.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.png`;
  link.click();
}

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
  const [viewers, setViewers] = useState<Viewer[]>([]);
  const [sourceKey, setSourceKey] = useState('martin');
  const [billing, setBilling] = useState<BillingDay[]>([]);
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const params = useMemo(() => { const value = new URLSearchParams({ sourceKey }); if (from) value.set('from', from); if (to) value.set('to', to); if (query) value.set('q', query); if (onlyDeviation) value.set('onlyDeviation', '1'); return value; }, [sourceKey, from, to, query, onlyDeviation]);
  const load = useCallback(async () => { try { setAudit(await getAudit(params)); } catch (error) { setNotice((error as Error).message); } }, [params]);

  useEffect(() => {
    let active = true;
    void getAuthStatus().then((status) => {
      if (!active) return;
      setAuth(status);
      if (!status.authenticated) return;
      void getSyncStatus(sourceKey).then((value) => { if (active) setSyncStatus(value); }).catch((error: Error) => { if (active) setNotice(error.message); });
      return Promise.all([getConfig(), getHealth(sourceKey), getViewers(), getAudit(params)]).then(([nextConfig, health, nextViewers, nextAudit]) => { if (!active) return; setConfig(nextConfig); setApiReady(health.apiConfigured); setViewers(nextViewers); setAudit(nextAudit); });
    }).catch((error: Error) => { if (active) setNotice(error.message); });
    return () => { active = false; };
  }, [sourceKey, params]);

  useEffect(() => {
    if (!auth?.authenticated || !from || !to) return;
    let active = true;
    void getBilling(sourceKey, from, to).then((rows) => { if (active) setBilling(rows); }).catch((error: Error) => { if (active) setNotice(error.message); });
    return () => { active = false; };
  }, [auth?.authenticated, sourceKey, from, to]);

  useEffect(() => {
    if (!auth?.authenticated) return;
    const timer = window.setInterval(() => { void getSyncStatus(sourceKey).then(setSyncStatus).catch(() => undefined); }, 5000);
    return () => window.clearInterval(timer);
  }, [auth?.authenticated, sourceKey]);

  async function signIn(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    try { setBusy(true); const status = await login(loginEmail, loginPassword); setAuth(status); setLoginPassword(''); await Promise.all([getConfig().then(setConfig), getHealth(sourceKey).then((health) => setApiReady(health.apiConfigured)), getViewers().then(setViewers)]); void getSyncStatus(sourceKey).then(setSyncStatus).catch((error: Error) => setNotice(error.message)); await load(); }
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
      const result = await importTransfers(sourceKey, transfers);
      setNotice(`Se importaron ${result.imported} transferencias.`);
      await Promise.all([load(), getSyncStatus(sourceKey).then(setSyncStatus)]);
    } catch (error) { setNotice((error as Error).message); }
    finally { setBusy(false); event.target.value = ''; }
  }

  async function sync(): Promise<void> {
    const syncFrom = syncStatus?.checkpoint?.from ?? syncStatus?.latestRecordDate ?? (sourceKey === 'martin' ? todayIso() : '2026-01-01');
    const syncTo = syncStatus?.checkpoint?.to ?? todayIso();
    if (syncFrom > syncTo) { setNotice('La última fecha descargada es posterior a hoy; no hay registros pendientes para sincronizar.'); return; }
    try {
      setBusy(true);
      const result = await syncTransfers(sourceKey, syncFrom, syncTo);
      const nextParams = new URLSearchParams({ sourceKey, from: syncFrom, to: syncTo });
      setFrom(syncFrom);
      setTo(syncTo);
      setNotice(`Sincronización del ${formatRecordDate(syncFrom)} al ${formatRecordDate(syncTo)}: ${result.received} movimientos recibidos, ${result.inserted} nuevos.`);
      const [nextAudit, nextStatus, nextBilling] = await Promise.all([getAudit(nextParams), getSyncStatus(sourceKey), getBilling(sourceKey, syncFrom, syncTo)]);
      setAudit(nextAudit);
      setSyncStatus(nextStatus);
      setBilling(nextBilling);
    }
    catch (error) { setNotice((error as Error).message); void getSyncStatus(sourceKey).then(setSyncStatus).catch(() => undefined); }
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
      <nav className="nav">{([['summary', 'Resumen'], ['daily', 'Diario'], ['transactions', 'Transacciones'], ['commissions', 'Comisiones'], ['billing', 'Facturación'], ['weekly', 'Cierres'], ['teams', 'Equipos'], ['config', 'Config']] as Array<[View, string]>).map(([key, label]) => <button key={key} className={view === key ? 'active' : ''} onClick={() => setView(key)}>{label}</button>)}</nav>
      <div className="header-actions"><span className="user-pill">{auth.email}</span><button className="link" onClick={() => void signOut()}>Salir</button><div className={`status ${apiReady ? 'ready' : ''}`}><i /> {apiReady ? 'API lista' : 'Modo local'}</div></div>
    </header>
    <main>
      <section className="hero"><div><p className="eyebrow">CONTROL FINANCIERO</p><h1>Comisiones claras,<br /><em>desvíos visibles.</em></h1><p>Un resumen simple de lo entrante, lo saliente y lo cobrado de más.</p><label className="viewer-select">Visualizador<select value={sourceKey} disabled={busy} onChange={(event) => { setSourceKey(event.target.value); setAudit({ transfers: [], summary: emptySummary }); setBilling([]); setSyncStatus(null); setApiReady(false); setQuery(''); setNotice(''); }}>{viewers.map((viewer) => <option key={viewer.key} value={viewer.key}>{viewer.name} · {viewer.email}</option>)}</select></label><div className="notice sync-status" aria-live="polite">{syncStatus ? <><strong>Estado: {{ sin_sincronizar: 'Sin sincronizar', sincronizando: 'Sincronizando', pausado: 'Pausado', completo: 'Completo', error: 'Con error' }[syncStatus.status]}.</strong><span>{syncStatus.latestRecordDate ? `Último registro: ${formatRecordDate(syncStatus.latestRecordDate)}.` : 'Todavía no hay registros.'} {syncStatus.page > 0 ? `Página ${syncStatus.page}.` : ''} {syncStatus.checkpoint ? `Pendiente: ${syncStatus.checkpoint.from} al ${syncStatus.checkpoint.to}.` : ''}</span>{syncStatus.error && <span>{syncStatus.error}</span>}</> : <span>Consultando el estado…</span>}</div></div><div className="actions"><button className="primary" disabled={busy || !syncStatus || !apiReady || syncStatus.status === 'sincronizando'} onClick={() => void sync()}>{busy ? 'Sincronizando…' : 'Sincronizar API'}</button><label className="button">Importar CSV / JSON<input hidden type="file" accept=".csv,.json" onChange={upload} /></label></div></section>
      {view !== 'weekly' && view !== 'teams' && <Filters from={from} to={to} query={query} onlyDeviation={onlyDeviation} setFrom={setFrom} setTo={setTo} setQuery={setQuery} setOnlyDeviation={setOnlyDeviation} apply={() => void load()} />}
      {notice && <div className="notice">{notice}<button onClick={() => setNotice('')}>×</button></div>}
      {view !== 'commissions' && view !== 'weekly' && view !== 'teams' && <Metrics summary={audit.summary} />}
      {view === 'summary' && <SummaryView summary={audit.summary} onExport={() => exportCsv(audit.transfers)} onConfig={() => setView('config')} onAccountSelect={selectAccount} config={config} />}
      {view === 'daily' && <DailyView rows={rows} />}
      {view === 'transactions' && <TransactionsView transfers={audit.transfers} onExport={() => exportCsv(audit.transfers)} />}
      {view === 'commissions' && <CommissionsView transfers={audit.transfers} from={from} to={to} />}
      {view === 'billing' && <BillingView rows={billing} from={from} to={to} />}
      {view === 'weekly' && <WeeklyClosuresView sourceKey={sourceKey} latestRecordDate={syncStatus?.latestRecordDate} onNotice={setNotice} />}
      {view === 'teams' && <TeamsView sourceKey={sourceKey} onNotice={setNotice} />}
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

function Filters({ from, to, query, onlyDeviation, setFrom, setTo, setQuery, setOnlyDeviation, apply }: { from: string; to: string; query: string; onlyDeviation: boolean; setFrom: (value: string) => void; setTo: (value: string) => void; setQuery: (value: string) => void; setOnlyDeviation: (value: boolean) => void; apply: () => void }) {
  return <section className="filters"><label>Desde<input value={from} onChange={(event) => setFrom(event.target.value)} type="date" /></label><label>Hasta<input value={to} onChange={(event) => setTo(event.target.value)} type="date" /></label><label className="search">Buscar<input value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => event.key === 'Enter' && apply()} placeholder="Cuenta, COELSA o ID" /></label><label className="check"><input checked={onlyDeviation} onChange={(event) => setOnlyDeviation(event.target.checked)} type="checkbox" /> Solo con desvío</label><button className="link" onClick={apply}>Aplicar</button></section>;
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

function shortDate(value: string): string { const [year, month, day] = value.split('-'); return `${day}/${month}/${year}`; }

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
      {totals.summaryCount > 0 && <div className="notice commission-warning">Hay {totals.summaryCount.toLocaleString('es-AR')} facturas resumidas sin desglose exacto de Pay In y Pay Out. Usá Sincronizar API para traer los movimientos individuales; los resúmenes se omiten automáticamente cuando ya existe el detalle del mismo día y cuenta.</div>}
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

function TeamsView({ sourceKey, onNotice }: { sourceKey: string; onNotice: (message: string) => void }) {
  const [teams, setTeams] = useState<Team[]>([]);
  const [accounts, setAccounts] = useState<string[]>([]);
  const [selectedId, setSelectedId] = useState('new');
  const [name, setName] = useState('');
  const [selectedAccounts, setSelectedAccounts] = useState<string[]>([]);
  const [working, setWorking] = useState(false);
  const assignedTo = useMemo(() => new Map(teams.flatMap((team) => team.accountNames.map((account) => [account, team] as const))), [teams]);

  async function loadTeams(preferredId = ''): Promise<void> {
    try {
      setWorking(true);
      const [nextTeams, nextAccounts] = await Promise.all([getTeams(sourceKey), getAccounts(sourceKey)]);
      setTeams(nextTeams);
      setAccounts(nextAccounts);
      const selected = nextTeams.find((team) => team.id === preferredId);
      if (selected) { setSelectedId(selected.id); setName(selected.name); setSelectedAccounts(selected.accountNames); }
      else { setSelectedId('new'); setName(''); setSelectedAccounts([]); }
    } catch (error) { onNotice((error as Error).message); }
    finally { setWorking(false); }
  }

  useEffect(() => { void loadTeams(); }, [sourceKey]);

  function edit(team?: Team): void {
    if (!team) { setSelectedId('new'); setName(''); setSelectedAccounts([]); return; }
    setSelectedId(team.id); setName(team.name); setSelectedAccounts(team.accountNames);
  }

  function toggleAccount(account: string): void {
    setSelectedAccounts((current) => current.includes(account) ? current.filter((item) => item !== account) : [...current, account]);
  }

  async function save(): Promise<void> {
    if (!name.trim()) { onNotice('Escribí un nombre para el equipo.'); return; }
    try {
      setWorking(true);
      const saved = selectedId === 'new' ? await createTeam(sourceKey, name.trim(), selectedAccounts) : await updateTeam(selectedId, sourceKey, name.trim(), selectedAccounts);
      onNotice(`Equipo ${saved.name} guardado con ${saved.accountNames.length.toLocaleString('es-AR')} cajas.`);
      await loadTeams(saved.id);
    } catch (error) { onNotice((error as Error).message); }
    finally { setWorking(false); }
  }

  async function remove(): Promise<void> {
    const team = teams.find((item) => item.id === selectedId);
    if (!team || !window.confirm(`¿Eliminar el equipo ${team.name}? Sus cajas quedarán sin equipo.`)) return;
    try { setWorking(true); await deleteTeam(team.id, sourceKey); onNotice(`Equipo ${team.name} eliminado.`); await loadTeams(); }
    catch (error) { onNotice((error as Error).message); }
    finally { setWorking(false); }
  }

  const unassigned = accounts.filter((account) => !assignedTo.has(account)).length;
  return <section className="teams-view">
    <section className="panel teams-header"><div className="panel-head"><div><p className="eyebrow">ADMINISTRACIÓN</p><h2>Equipos y cajas</h2><small>Asigná cada cuenta sincronizada a un equipo. Los cierres usarán esta organización automáticamente.</small></div><button className="primary" onClick={() => edit()}>Nuevo equipo</button></div><div className="commission-context"><span>{teams.length.toLocaleString('es-AR')} equipos</span><span>{accounts.length.toLocaleString('es-AR')} cajas detectadas</span><span>{unassigned.toLocaleString('es-AR')} sin equipo</span></div></section>
    <div className="teams-layout">
      <aside className="panel team-list"><button className={selectedId === 'new' ? 'active' : ''} onClick={() => edit()}><strong>Nuevo equipo</strong><small>Crear y asignar cajas</small></button>{teams.map((team) => <button key={team.id} className={selectedId === team.id ? 'active' : ''} onClick={() => edit(team)}><strong>{team.name}</strong><small>{team.accountNames.length.toLocaleString('es-AR')} cajas</small></button>)}</aside>
      <section className="panel team-editor"><div className="panel-head"><div><p className="eyebrow">{selectedId === 'new' ? 'NUEVO EQUIPO' : 'EDITAR EQUIPO'}</p><h2>{selectedId === 'new' ? 'Crear equipo' : name}</h2></div>{selectedId !== 'new' && <button className="link danger-link" disabled={working} onClick={() => void remove()}>Eliminar equipo</button>}</div><label className="team-name">Nombre del equipo<input value={name} maxLength={80} onChange={(event) => setName(event.target.value)} placeholder="Ejemplo: Pedro" /></label><div className="account-picker"><div className="account-picker-head"><strong>Cuentas / cajas</strong><small>Una caja solo puede pertenecer a un equipo.</small></div>{accounts.length === 0 ? <p className="empty">Sincronizá la API para detectar las cajas disponibles.</p> : accounts.map((account) => { const owner = assignedTo.get(account); const disabled = Boolean(owner && owner.id !== selectedId); return <label className={`account-option ${disabled ? 'disabled' : ''}`} key={account}><input type="checkbox" checked={selectedAccounts.includes(account)} disabled={disabled || working} onChange={() => toggleAccount(account)} /><span>{account}</span>{owner && owner.id !== selectedId ? <small>{owner.name}</small> : selectedAccounts.includes(account) ? <small>En este equipo</small> : <small>Sin asignar</small>}</label>; })}</div><div className="actions right"><span className="selection-count">{selectedAccounts.length.toLocaleString('es-AR')} cajas seleccionadas</span><button className="primary" disabled={working} onClick={() => void save()}>{working ? 'Guardando…' : 'Guardar equipo'}</button></div></section>
    </div>
  </section>;
}

function WeeklyClosuresView({ sourceKey, latestRecordDate, onNotice }: { sourceKey: string; latestRecordDate?: string; onNotice: (message: string) => void }) {
  const [weekEnding, setWeekEnding] = useState(() => latestThursdayOnOrBefore(latestRecordDate));
  const [biPrice, setBiPrice] = useState('1600');
  const [ratePercent, setRatePercent] = useState('1,11');
  const [report, setReport] = useState<WeeklyClosuresResponse | null>(null);
  const [selectedAccount, setSelectedAccount] = useState('');
  const [working, setWorking] = useState(false);
  const accounts = useMemo(() => [...new Set(report?.closures.flatMap((closure) => closure.rows.map((row) => row.account)) ?? [])].sort((left, right) => left.localeCompare(right, 'es-AR')), [report]);
  const visibleClosures = useMemo(() => filteredClosures(report, selectedAccount), [report, selectedAccount]);

  async function generate(): Promise<void> {
    const price = parseLocaleNumber(biPrice);
    const rate = parseLocaleNumber(ratePercent);
    if (!Number.isFinite(price) || price <= 0) { onNotice('El precio BI debe ser mayor a cero.'); return; }
    if (!Number.isFinite(rate) || rate < 0 || rate > 100) { onNotice('El porcentaje debe estar entre 0 y 100.'); return; }
    try { setWorking(true); setSelectedAccount(''); setReport(await getWeeklyClosures(sourceKey, weekEnding, price, rate)); }
    catch (error) { onNotice((error as Error).message); }
    finally { setWorking(false); }
  }

  useEffect(() => { setWeekEnding(latestThursdayOnOrBefore(latestRecordDate)); setSelectedAccount(''); setReport(null); }, [sourceKey, latestRecordDate]);

  async function copyMessage(closure: WeeklyClosure): Promise<void> {
    await navigator.clipboard.writeText(closurePlainMessage(closure));
    onNotice(`Mensaje de ${closure.client} copiado.`);
  }

  async function send(client?: string, mode: 'text' | 'photo' = 'text', closure?: WeeklyClosure): Promise<void> {
    if (!report) return;
    try {
      setWorking(true);
      const imageDataUrl = mode === 'photo' && closure ? closureCanvas(closure).toDataURL('image/png') : undefined;
      const result = await sendWeeklyClosure({ sourceKey, weekEnding: report.to, biPrice: report.biPrice, ratePercent: report.ratePercent, client, account: selectedAccount || undefined, mode, imageDataUrl });
      onNotice(`${result.sent} cierre${result.sent === 1 ? '' : 's'} enviado${result.sent === 1 ? '' : 's'} a Telegram como ${mode === 'photo' ? 'imagen' : 'mensaje'}.`);
    } catch (error) { onNotice((error as Error).message); }
    finally { setWorking(false); }
  }

  return <section className="weekly-view">
    <section className="panel weekly-controls">
      <div className="panel-head"><div><p className="eyebrow">CIERRES SEMANALES</p><h2>De viernes a jueves, por equipo</h2><small>Transferencia × porcentaje ÷ precio BI = total a cobrar en USD.</small></div>{visibleClosures.length ? <button className="primary" disabled={working || !report?.telegramConfigured} onClick={() => void send()}>{report?.telegramConfigured ? (selectedAccount ? 'Enviar esta caja por Telegram' : 'Enviar todos por Telegram') : 'Telegram sin configurar'}</button> : null}</div>
      <div className="settings closure-settings"><label>Jueves de cierre<input type="date" value={weekEnding} onChange={(event) => { setWeekEnding(event.target.value); setReport(null); }} /></label><label>Precio BI<input inputMode="decimal" value={biPrice} onChange={(event) => { setBiPrice(event.target.value); setReport(null); }} /></label><label>Porcentaje a cobrar<input inputMode="decimal" value={ratePercent} onChange={(event) => { setRatePercent(event.target.value); setReport(null); }} /></label><button className="primary" disabled={working} onClick={() => void generate()}>{working ? 'Generando…' : 'Generar registro semanal'}</button></div>
      {report ? <><label className="closure-account-filter">Caja<select value={selectedAccount} onChange={(event) => setSelectedAccount(event.target.value)}><option value="">Todas las cajas</option>{accounts.map((account) => <option key={account} value={account}>{account}</option>)}</select></label><div className="commission-context"><span>Semana: {shortRange(report.from, report.to)}</span><span>{visibleClosures.length.toLocaleString('es-AR')} equipos</span><span>{visibleClosures.reduce((sum, closure) => sum + closure.rows.length, 0).toLocaleString('es-AR')} cajas</span><span>Generado: {new Date(report.generatedAt).toLocaleString('es-AR')}</span></div></> : <p className="closure-help">Después de sincronizar la API, elegí el jueves y generá el registro. No se recalcula automáticamente.</p>}
    </section>
    {visibleClosures.some((closure) => closure.client === 'Sin equipo asignado') && <div className="notice closure-warning">Hay cajas sin equipo. Abrí la sección <strong>Equipos</strong> y asignalas antes de enviar el cierre.</div>}
    {report && visibleClosures.length === 0 && <section className="panel empty">No hay transferencias para la semana o caja seleccionada.</section>}
    <div className="closure-grid">{visibleClosures.map((closure) => <article className="panel closure-card" key={closure.client}>
      <div className="closure-title"><div><p className="eyebrow">EQUIPO</p><h2>{closure.client}</h2></div><div><p className="eyebrow">PRECIO BI</p><strong>{format(closure.biPrice)}</strong></div></div>
      <div className="scroll"><table className="closure-table"><thead><tr><th>Titular</th><th>Transferencia</th><th>Total a cobrar en USD</th><th>Semana</th></tr></thead><tbody>{closure.rows.map((row) => <tr key={row.account}><td><strong>{row.account}</strong></td><td>{format(row.transferAmount)}</td><td>{dollars.format(row.totalUsd)}</td><td>{shortRange(closure.from, closure.to)}</td></tr>)}</tbody><tfoot><tr><th>Total</th><th>{format(closure.transferTotal)}</th><th>{dollars.format(closure.totalUsd)}</th><th>{closure.ratePercent.toLocaleString('es-AR')}%</th></tr></tfoot></table></div>
      <div className="actions closure-actions"><button className="link" onClick={() => void copyMessage(closure)}>Copiar mensaje</button><button className="link" onClick={() => downloadClosureImage(closure)}>Descargar PNG</button><button className="button" disabled={working || !report?.telegramConfigured} onClick={() => void send(closure.client)}>Enviar mensaje</button><button className="primary" disabled={working || !report?.telegramConfigured} onClick={() => void send(closure.client, 'photo', closure)}>Enviar foto</button></div>
    </article>)}</div>
  </section>;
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

function BillingView({ rows, from, to }: { rows: BillingDay[]; from: string; to: string }) {
  const totals = rows.reduce((sum, row) => ({ amount: sum.amount + row.amount, walletFee: sum.walletFee + row.walletFee, platformFee: sum.platformFee + row.platformFee, globalFee: sum.globalFee + row.globalFee, count: sum.count + row.count }), { amount: 0, walletFee: 0, platformFee: 0, globalFee: 0, count: 0 });
  return <section className="panel"><div className="panel-head"><div><p className="eyebrow">FACTURACIÓN</p><h2>Entradas del {from} al {to}</h2><small>Todos los movimientos entrantes del visualizador seleccionado.</small></div></div><section className="commission-metrics"><Metric label="Volumen" value={format(totals.amount)} detail={`${totals.count.toLocaleString('es-AR')} movimientos`} /><Metric label="Fee billetera" value={format(totals.walletFee)} detail="Total del período" /><Metric label="Fee plataforma" value={format(totals.platformFee)} detail="Total del período" /><Metric label="Fee global" value={format(totals.globalFee)} detail="Total del período" /></section><div className="scroll"><table><thead><tr><th>Fecha</th><th>Movimientos</th><th>Volumen</th><th>Fee billetera</th><th>Fee plataforma</th><th>Fee global</th></tr></thead><tbody>{rows.length === 0 ? <tr><td colSpan={6} className="empty">No hay movimientos entrantes en este período.</td></tr> : rows.map((row) => <tr key={row.date}><td>{row.date}</td><td>{row.count.toLocaleString('es-AR')}</td><td>{format(row.amount)}</td><td>{format(row.walletFee)}</td><td>{format(row.platformFee)}</td><td>{format(row.globalFee)}</td></tr>)}</tbody></table></div></section>;
}

function Metric({ label, value, detail, bad = false }: { label: string; value: string; detail: string; bad?: boolean }) { return <article className={`metric ${bad ? 'bad' : ''}`}><p>{label}</p><strong>{value}</strong><small>{detail}</small></article>; }
function Rule({ label, value }: { label: string; value: number }) { return <div className="rule"><span>{label}</span><strong>{pct.format(value)}</strong><small>tope global</small></div>; }
