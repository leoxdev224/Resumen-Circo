import { config as loadDotenv } from 'dotenv';
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import express, { type Request, type Response } from 'express';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDatabaseConfigured, readDatabaseAuditSummary, readDatabaseConfig, readDatabaseStore, readDatabaseSyncState, readDatabaseTransfers, readDatabaseViewerBilling, writeDatabaseMutation, writeDatabaseStore, type DatabaseMutation, type DatabaseSyncCheckpoint, type DatabaseSyncState } from './db.js';
import { LocalAuditStore } from './local-store.js';
import { syncHgTransactionPages } from './hg.js';
import { viewerAccounts } from './viewer-accounts.js';

type Direction = 'IN' | 'OUT';
type FeeType = 'TRANSACTION' | 'OUTBOUND' | 'C2C_INTERCOMPANY';
type NumberMap = Record<string, number>;

interface AuditConfig { walletRate: number; capRates: Record<Direction, number>; contractedRates: Record<FeeType, number>; accountRates: Record<string, Partial<Record<FeeType, number>>>; }
interface Transfer { id: string; occurredAt: string; account: string; counterparty: string; client?: string; direction: Direction; type: FeeType; amount: number; platformFee: number; networkFee: number; globalFee: number; reference: string; status: string; source: string; invoiceId?: string; periodStart?: string; periodEnd?: string; transferredAmount?: number; withdrawalAmount?: number; volume?: number; effectiveFeeRate?: number; raw?: Raw; }
interface AuditTransfer extends Transfer { contractedRate: number; capRate: number; platformRate: number; globalRate: number; expectedPlatformFee: number; expectedGlobalFee: number; platformDeviation: number; deviation: number; }
interface Store { config: AuditConfig; transfers: Transfer[]; syncCheckpoint?: DatabaseSyncCheckpoint; }
type Raw = Record<string, unknown>;
type Session = { email: string; expiresAt: number };

const here = dirname(fileURLToPath(import.meta.url));
loadDotenv({ path: resolve(here, '../../.env') });
loadDotenv({ path: resolve(here, '../.env') });
const STORE_PATH = resolve(process.env.AUDIT_STORE_PATH?.trim() || (process.env.VERCEL ? '/tmp/audit-store.json' : resolve(here, '../data/audit-store.json')));
const CLIENT_DIST = resolve(here, '../../client/dist');
const port = Number(process.env.PORT ?? 3100);
const adminEmail = (process.env.ADMIN_EMAIL ?? 'adminhg@circo').trim().toLowerCase();
const adminPasswordHash = (process.env.ADMIN_PASSWORD_HASH ?? '').trim();
const hgWebhookSecret = (process.env.HG_WEBHOOK_SECRET ?? '').trim();
const sessionCookie = 'circo_session';
const sessionDurationMs = 8 * 60 * 60 * 1000;
const sessions = new Map<string, Session>();
const emptyStore: Store = { config: { walletRate: 0.0102, capRates: { IN: 0.03, OUT: 0.002 }, contractedRates: { TRANSACTION: 0.0198, OUTBOUND: 0.002, C2C_INTERCOMPANY: 0.0288 }, accountRates: {} }, transfers: [] };
const localStore = new LocalAuditStore(STORE_PATH, emptyStore.config);
let databaseReady: Promise<void> | undefined;
let writeQueue: Promise<unknown> = Promise.resolve();
let syncRunning = false;

async function prepareDatabase(): Promise<void> {
  if (!databaseReady) {
    databaseReady = (async () => {
      const stored = await readDatabaseSyncState();
      if (stored.transferCount === 0 && !stored.syncCheckpoint) {
        const legacy = await localStore.read();
        if (legacy.transfers.length > 0 || legacy.syncCheckpoint) await writeDatabaseStore(legacy);
      }
    })().catch((error) => { databaseReady = undefined; throw error; });
  }
  await databaseReady;
}

async function readStore(): Promise<Store> {
  if (!isDatabaseConfigured()) return localStore.read();
  await prepareDatabase();
  return readDatabaseStore(emptyStore.config);
}

async function readSyncState(): Promise<DatabaseSyncState> {
  if (!isDatabaseConfigured()) {
    const store = await localStore.read();
    const dates = store.transfers.map((transfer) => transfer.occurredAt.slice(0, 10)).filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date)).sort();
    return {
      transferCount: store.transfers.length,
      oldestRecordDate: dates[0],
      latestRecordDate: dates.at(-1),
      syncCheckpoint: store.syncCheckpoint,
    };
  }
  await prepareDatabase();
  return readDatabaseSyncState();
}

async function readConfig(): Promise<AuditConfig> {
  if (!isDatabaseConfigured()) return (await localStore.read()).config;
  await prepareDatabase();
  return readDatabaseConfig(emptyStore.config);
}

function mutateStore(mutation: DatabaseMutation): Promise<{ inserted: number }> {
  const result = writeQueue.then(async () => {
    if (!isDatabaseConfigured()) return localStore.mutate(mutation);
    await prepareDatabase();
    return writeDatabaseMutation(mutation, emptyStore.config);
  });
  writeQueue = result.catch(() => undefined);
  return result;
}
function cookieValue(req: Request, name: string): string { const cookieHeader = req.headers.cookie ?? ''; const match = cookieHeader.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}=`)); return match ? decodeURIComponent(match.slice(name.length + 1)) : ''; }
function validPassword(password: string): boolean {
  const parts = adminPasswordHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  try { const expected = Buffer.from(parts[2], 'hex'); const actual = scryptSync(password, parts[1], expected.length); return expected.length === actual.length && timingSafeEqual(expected, actual); } catch { return false; }
}
function currentSession(req: Request): Session | undefined { const token = cookieValue(req, sessionCookie); const session = sessions.get(token); if (!session) return undefined; if (session.expiresAt <= Date.now()) { sessions.delete(token); return undefined; } return session; }
function requireAuth(req: Request, res: Response, next: express.NextFunction): void { if (currentSession(req)) { next(); return; } res.status(401).json({ error: 'Sesión requerida.' }); }
function asNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  let text = String(value ?? '').replace(/[^0-9,.-]/g, ''); const comma = text.lastIndexOf(','), dot = text.lastIndexOf('.');
  if (comma !== -1 && dot !== -1) text = comma > dot ? text.replace(/\./g, '').replace(',', '.') : text.replace(/,/g, '');
  else if (comma !== -1) text = text.length - comma - 1 <= 2 ? text.replace(',', '.') : text.replace(/,/g, '');
  const number = Number(text); return Number.isFinite(number) ? number : 0;
}
function normalizedKey(value: string): string { return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/gi, '').toLowerCase(); }
function isRaw(value: unknown): value is Raw { return typeof value === 'object' && value !== null && !Array.isArray(value); }
function normalizeDate(value: string): string {
  const raw = value.trim();
  const match = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:,\s*(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (!match) return raw;
  const [, day, month, year, hour = '00', minute = '00', second = '00'] = match;
  return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}T${hour.padStart(2, '0')}:${minute}:${second}`;
}
function text(raw: Raw, ...keys: string[]): string {
  for (const key of keys) if (raw[key] !== undefined && raw[key] !== null) return String(raw[key]).trim();
  const wanted = new Set(keys.map(normalizedKey));
  for (const [key, value] of Object.entries(raw)) if (wanted.has(normalizedKey(key)) && value !== undefined && value !== null) return String(value).trim();
  return '';
}
function direction(value: unknown): Direction { return ['OUT', 'OUTBOUND', 'DEBIT', 'SALIDA', 'SALIENTE', 'OUTGOING'].includes(String(value ?? '').toUpperCase()) ? 'OUT' : 'IN'; }
function feeType(value: unknown, flow: Direction): FeeType { const candidate = String(value ?? '').toUpperCase(); if (candidate === 'C2C' || candidate === 'C2C_INTERCOMPANY') return 'C2C_INTERCOMPANY'; return candidate === 'OUTBOUND' || flow === 'OUT' ? 'OUTBOUND' : 'TRANSACTION'; }
function normalize(raw: Raw): Transfer {
  const amountValue = raw.amount ?? raw.total ?? raw.value ?? raw.gross_amount ?? raw.Monto;
  const signedAmount = asNumber(amountValue);
  const explicitDirection = raw.direction ?? raw.dir ?? raw.flow ?? raw.Direction ?? raw.Direccion ?? raw.Tipo ?? raw.tipo;
  const flow = explicitDirection === undefined || explicitDirection === null || String(explicitDirection).trim() === '' ? (signedAmount < 0 ? 'OUT' : 'IN') : direction(explicitDirection);
  const type = feeType(raw.feeType ?? raw.fee_type ?? raw.type ?? raw.transaction_type ?? raw.Proposito ?? raw.Propósito, flow);
  const id = text(raw, 'id', 'uuid', 'transaction_id', 'transfer_id', 'reference', 'coelsa_id') || `manual-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const platformFee = Math.abs(asNumber(raw.platformFee ?? raw.platform_fee ?? raw.fee_real ?? raw.fee ?? raw.Fee ?? raw.commission));
  const networkFee = Math.abs(asNumber(raw.networkFee ?? raw.network_fee ?? raw.coelsa_fee ?? raw.fee_plat ?? raw.Coelsa ?? raw.coelsa));
  const suppliedGlobal = raw.globalFee ?? raw.global_fee ?? raw.total_fee ?? raw.fee_global;
  return { id, occurredAt: normalizeDate(text(raw, 'occurredAt', 'occurred_at', 'created_at', 'date', 'timestamp', 'Fecha') || new Date().toISOString()), account: text(raw, 'account', 'account_name', 'user', 'wallet', 'customer', 'Cuenta') || 'Sin cuenta', counterparty: text(raw, 'counterparty', 'destination', 'recipient', 'beneficiary', 'Destino nombre', 'Destino CUIT', 'Destino CBU', 'Destino CVU'), client: text(raw, 'client', 'cliente', 'Usuario') || undefined, direction: flow, type, amount: Math.abs(asNumber(amountValue)), platformFee, networkFee, globalFee: suppliedGlobal === undefined || suppliedGlobal === null ? platformFee + networkFee : Math.abs(asNumber(suppliedGlobal)), reference: text(raw, 'reference', 'coelsa_id', 'external_id', 'COELSA', 'External ID', 'ID') || id, status: text(raw, 'status', 'state', 'Estado') || 'Completada', source: text(raw, 'source', 'Origen') || 'import', invoiceId: text(raw, 'invoiceId', 'invoice_id') || undefined, periodStart: text(raw, 'periodStart', 'period_start') || undefined, periodEnd: text(raw, 'periodEnd', 'period_end') || undefined, transferredAmount: raw.transferredAmount === undefined ? undefined : asNumber(raw.transferredAmount), withdrawalAmount: raw.withdrawalAmount === undefined ? undefined : asNumber(raw.withdrawalAmount), volume: raw.volume === undefined ? undefined : asNumber(raw.volume), effectiveFeeRate: raw.effectiveFeeRate === undefined ? undefined : asNumber(raw.effectiveFeeRate), raw };
}
function audit(item: Transfer, config: AuditConfig): AuditTransfer { const contractedRate = asNumber(config.accountRates[item.account]?.[item.type] ?? config.contractedRates[item.type]); const capRate = asNumber(config.capRates[item.direction]); return { ...item, contractedRate, capRate, platformRate: item.amount ? item.platformFee / item.amount : 0, globalRate: item.amount ? item.globalFee / item.amount : 0, expectedPlatformFee: item.amount * contractedRate, expectedGlobalFee: item.amount * capRate, platformDeviation: item.amount * contractedRate - item.platformFee, deviation: item.amount * capRate - item.globalFee }; }
function filterAudits(store: Store, query: Request['query']): AuditTransfer[] { const from=String(query.from ?? ''), to=String(query.to ?? ''), q=String(query.q ?? '').toLocaleLowerCase('es-AR'), deviations=query.onlyDeviation === '1'; return store.transfers.map((item) => audit(item, store.config)).filter((item) => { const date=(item.periodStart || item.occurredAt).slice(0,10); return (!from || date >= from) && (!to || date <= to) && (!q || `${item.account} ${item.counterparty} ${item.client ?? ''} ${item.id} ${item.reference}`.toLocaleLowerCase('es-AR').includes(q)) && (!deviations || Math.abs(item.deviation) > .01); }).sort((a,b) => b.occurredAt.localeCompare(a.occurredAt)); }
function movement(item: Transfer): { inbound: number; outbound: number } {
  const inbound = item.transferredAmount ?? (item.direction === 'IN' ? item.amount : 0);
  const outbound = item.withdrawalAmount ?? (item.direction === 'OUT' ? item.amount : 0);
  return { inbound, outbound };
}
function summary(items: AuditTransfer[]) {
  const totals = items.reduce((value, item) => { const flow = movement(item); return { count:value.count+1, inbound:value.inbound+flow.inbound, outbound:value.outbound+flow.outbound, charged:value.charged+item.globalFee, expected:value.expected+item.expectedGlobalFee, deviation:value.deviation+item.deviation }; }, { count:0,inbound:0,outbound:0,charged:0,expected:0,deviation:0 });
  const accounts=new Map<string,{account:string;count:number;inbound:number;outbound:number;charged:number;expected:number;deviation:number}>();
  for (const item of items) { const flow=movement(item); const account=accounts.get(item.account) ?? {account:item.account,count:0,inbound:0,outbound:0,charged:0,expected:0,deviation:0}; account.count++; account.inbound+=flow.inbound; account.outbound+=flow.outbound; account.charged+=item.globalFee; account.expected+=item.expectedGlobalFee; account.deviation+=item.deviation; accounts.set(item.account,account); }
  const clients = new Set(items.map((item) => item.client || item.counterparty || item.account).filter(Boolean));
  return { ...totals, net:totals.inbound-totals.outbound, accountCount:accounts.size, clientCount:clients.size, accounts:[...accounts.values()].sort((a,b)=>a.deviation-b.deviation) };
}
function records(payload: unknown): Raw[] { if (Array.isArray(payload)) return payload.filter((item): item is Raw => typeof item === 'object' && item !== null); if (typeof payload !== 'object' || payload === null) return []; const data=payload as Raw; const list=data.data ?? data.transfers ?? data.items ?? data.results; return Array.isArray(list) ? list.filter((item): item is Raw => typeof item === 'object' && item !== null) : []; }

function sameSecret(left: string, right: string): boolean {
  const leftValue = Buffer.from(left, 'utf8');
  const rightValue = Buffer.from(right, 'utf8');
  return leftValue.length === rightValue.length && timingSafeEqual(leftValue, rightValue);
}

function validHgWebhookSignature(rawBody: Buffer, signature: string | undefined): boolean {
  if (!hgWebhookSecret || !signature) return false;
  // HG documents HMAC-SHA256 but may prefix the digest with "sha256=".
  const supplied = signature.trim().replace(/^sha256=/i, '');
  const digest = createHmac('sha256', hgWebhookSecret).update(rawBody).digest();
  const expectedHex = digest.toString('hex');
  const expectedBase64 = digest.toString('base64');
  return sameSecret(supplied.toLowerCase(), expectedHex) || sameSecret(supplied, expectedBase64);
}

function transactionFromHgWebhook(payload: unknown): Raw | undefined {
  if (!isRaw(payload)) return undefined;
  const eventType = text(payload, 'type', 'eventType', 'event_type').toLowerCase();
  // Transaction requests are a different resource from ledger transactions.
  if (eventType.includes('request')) return undefined;

  const candidates: unknown[] = [payload.transaction, payload.ledgerTransaction, payload.data, payload.payload, payload];
  for (const candidate of candidates) {
    if (!isRaw(candidate)) continue;
    if (isRaw(candidate.transaction)) return candidate.transaction;
    if (isRaw(candidate.ledgerTransaction)) return candidate.ledgerTransaction;
    if (text(candidate, 'id', 'uuid', 'transaction_id', 'externalID', 'external_id')) return candidate;
  }
  return undefined;
}

function normalizeHgWebhookTransaction(transaction: Raw): Raw {
  const account = isRaw(transaction.account) ? transaction.account : {};
  const transactionType = isRaw(transaction.transactionType) ? transaction.transactionType : {};
  const transactionStatus = isRaw(transaction.transactionStatus) ? transaction.transactionStatus : {};
  const flow = direction(transaction.direction);
  return {
    ...transaction,
    occurredAt: transaction.externalDate ?? transaction.createdAt ?? transaction.occurredAt,
    account: text(account, 'name', 'accountName') || transaction.account,
    counterparty: flow === 'OUT' ? transaction.toName : transaction.fromName,
    type: text(transactionType, 'name') || transaction.feeType,
    status: text(transactionStatus, 'name') || transaction.status,
    platformFee: transaction.feeAmountAtCreation ?? transaction.platformFee,
    networkFee: transaction.platformFeeAmount ?? transaction.networkFee,
    reference: transaction.coelsaCode ?? transaction.externalID ?? transaction.reference,
    source: 'hg-webhook',
  };
}

const app = express();
// This must precede express.json(): HMAC verification is over the original bytes,
// not a JSON object re-serialized by the server.
app.post('/webhooks/hg', express.raw({ type: 'application/json', limit: '5mb' }), async (req, res, next) => {
  try {
    if (!hgWebhookSecret) return res.status(503).json({ error: 'HG_WEBHOOK_SECRET no está configurado.' });
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const header = req.headers['x-hg-webhook-signature'];
    const signature = Array.isArray(header) ? header[0] : header;
    if (!validHgWebhookSignature(rawBody, signature)) return res.status(401).json({ error: 'Firma de webhook inválida.' });

    let payload: unknown;
    try { payload = JSON.parse(rawBody.toString('utf8')) as unknown; }
    catch { return res.status(400).json({ error: 'El webhook no contiene JSON válido.' }); }
    const rawTransaction = transactionFromHgWebhook(payload);
    if (!rawTransaction) return res.status(200).json({ received: true, processed: false });

    const item = normalize(normalizeHgWebhookTransaction(rawTransaction));
    await mutateStore({ transfers: [{ ...item, source: 'hg-webhook', raw: rawTransaction }] });
    return res.status(200).json({ received: true, processed: true, id: item.id });
  } catch (error) { next(error); }
});
app.use(express.json({ limit: '5mb' }));
app.get('/api/auth/status', (req, res) => { const session = currentSession(req); res.json({ configured: Boolean(adminPasswordHash), authenticated: Boolean(session), email: session?.email ?? null }); });
app.post('/api/auth/login', (req, res) => { const email = String(req.body?.email ?? '').trim().toLowerCase(); const password = String(req.body?.password ?? ''); if (!adminPasswordHash) return res.status(503).json({ error: 'Falta configurar ADMIN_PASSWORD_HASH en el servidor.' }); if (email !== adminEmail || !validPassword(password)) return res.status(401).json({ error: 'Usuario o contraseña incorrectos.' }); const token = randomBytes(32).toString('hex'); sessions.set(token, { email: adminEmail, expiresAt: Date.now() + sessionDurationMs }); res.cookie(sessionCookie, token, { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: sessionDurationMs, path: '/' }); res.json({ configured: true, authenticated: true, email: adminEmail }); });
app.post('/api/auth/logout', (req, res) => { const token = cookieValue(req, sessionCookie); if (token) sessions.delete(token); res.clearCookie(sessionCookie, { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', path: '/' }); res.json({ configured: Boolean(adminPasswordHash), authenticated: false, email: null }); });
app.get('/api/health', requireAuth, (_req, res) => res.json({ apiConfigured: Boolean(process.env.HG_TOKEN || process.env.HG_API_TOKEN), databaseConfigured: isDatabaseConfigured(), provider: 'hg-trpc', baseUrl: (process.env.HG_API_BASE_URL ?? 'https://api.hg.cash/trpc/').replace(/\/+$/, '') }));
app.get('/api/config', requireAuth, async (_req, res) => res.json(await readConfig()));
app.get('/api/sync/status', requireAuth, async (_req, res) => {
  const state = await readSyncState();
  res.json({ transferCount: state.transferCount, oldestRecordDate: state.oldestRecordDate, latestRecordDate: state.latestRecordDate, syncing: Boolean(state.syncCheckpoint) });
});
app.put('/api/config', requireAuth, async (req, res) => { const current=await readConfig(), update=req.body as Partial<AuditConfig>; const config={...current,...update,walletRate:update.walletRate ?? current.walletRate,capRates:{...current.capRates,...update.capRates},contractedRates:{...current.contractedRates,...update.contractedRates},accountRates:update.accountRates ?? current.accountRates}; await mutateStore({ config }); res.json(config); });
app.get('/api/audit', requireAuth, async (req, res) => { const config=await readConfig(); const query={ from: String(req.query.from ?? ''), to: String(req.query.to ?? ''), query: String(req.query.q ?? ''), onlyDeviation: req.query.onlyDeviation === '1', capRates: config.capRates }; if (isDatabaseConfigured()) { const [records, summary] = await Promise.all([readDatabaseTransfers(query), readDatabaseAuditSummary(query)]); res.json({ transfers: records.map((item) => audit(item, config)), summary }); return; } const store=await readStore(); const transfers=filterAudits(store,req.query); res.json({transfers,summary:summary(transfers)}); });
app.get('/api/billing/viewer', requireAuth, async (req, res) => {
  if (!isDatabaseConfigured()) return res.status(503).json({ error: 'El informe por visualizador requiere PostgreSQL.' });
  const email = String(req.query.email ?? '').trim().toLowerCase();
  const from = String(req.query.from ?? '2026-05-15');
  const to = String(req.query.to ?? '2026-09-30');
  if (!email || !email.includes('@')) return res.status(400).json({ error: 'Ingresá un correo de visualizador válido.' });
  const accounts = viewerAccounts[email];
  if (!accounts) return res.status(404).json({ error: 'No hay una lista de cuentas configurada para ese visualizador.' });
  res.json({ email, from, to, accountCount: accounts.length, days: await readDatabaseViewerBilling(accounts, from, to) });
});
app.post('/api/transfers/import', requireAuth, async (req, res) => { const list=(req.body as {transfers?:unknown}).transfers; if(!Array.isArray(list))return res.status(400).json({error:'Esperaba un arreglo transfers.'}); await mutateStore({ transfers: records(list).map(normalize) }); res.status(201).json({imported:list.length,total:(await readSyncState()).transferCount}); });
app.post('/api/sync', requireAuth, async (req, res, next) => {
  if (syncRunning) return res.status(409).json({ error: 'Ya hay una sincronización en curso. Esperá a que termine; cada página se guarda automáticamente.' });
  syncRunning = true;
  try {
    const body = req.body as { from?: string; to?: string };
    const from = body.from ?? '';
    const to = body.to ?? '';
    const state = await readSyncState();
    const checkpoint = state.syncCheckpoint?.from === from && state.syncCheckpoint?.to === to ? state.syncCheckpoint : undefined;
    if (state.syncCheckpoint && !checkpoint) await mutateStore({ syncCheckpoint: null });
    if (checkpoint) console.info(`[HG sync] Reanudando desde la página ${checkpoint.page + 1}.`);
    let inserted = 0;
    let lastPage = checkpoint?.page ?? 0;
    const received = await syncHgTransactionPages({ from: body.from, to: body.to, cursor: checkpoint?.cursor, startPage: checkpoint ? checkpoint.page + 1 : 1 }, async (incoming, progress) => {
      const started = performance.now();
      const saved = await mutateStore({
        transfers: incoming,
        syncCheckpoint: progress.complete ? null : { from, to, cursor: progress.nextCursor ?? '', page: progress.page, updatedAt: new Date().toISOString() },
      });
      inserted += saved.inserted;
      lastPage = progress.page;
      console.info(`[HG sync] Página ${progress.page} guardada: ${incoming.length} movimientos del rango (${Math.round(performance.now() - started)} ms).`);
    });
    res.json({ received, inserted, total: (await readSyncState()).transferCount, pages: lastPage, resumed: Boolean(checkpoint) });
  } catch (error) { next(error); }
  finally { syncRunning = false; }
});
app.get('/healthz', (_req, res) => res.status(200).json({ ok: true }));
app.use(express.static(CLIENT_DIST));
app.use((req, res, next) => { if (req.method === 'GET' && !req.path.startsWith('/api')) { res.sendFile(resolve(CLIENT_DIST, 'index.html')); return; } next(); });
app.use((error: Error, req: Request, res: Response, _next: express.NextFunction) => {
  console.error(`[API] ${req.method} ${req.path} falló:`, error);
  res.status(500).json({ error: error.message || 'Error inesperado.' });
});
export default app;
if (!process.env.VERCEL) app.listen(port, () => console.log(`API de auditoría en http://localhost:${port}`));
