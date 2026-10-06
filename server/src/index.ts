import { config as loadDotenv } from 'dotenv';
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import express, { type Request, type Response } from 'express';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDatabaseConfigured, readDatabaseAccounts, readDatabaseAuditSummary, readDatabaseBootstrapState, readDatabaseConfig, readDatabaseStore, readDatabaseSyncState, readDatabaseTransfers, readDatabaseViewerBilling, readDatabaseWeeklyClosureRows, writeDatabaseMutation, writeDatabaseStore, type DatabaseMutation, type DatabaseSyncCheckpoint, type DatabaseSyncState, type DatabaseTeam } from './db.js';
import { LocalAuditStore } from './local-store.js';
import { syncHgTransactionPages } from './hg.js';
import { getViewer, publicViewers, viewerToken, viewers, type ViewerKey } from './viewers.js';
import { buildWeeklyClosures, sourceRowsFromTransfers, weekLabel, weeklyRange, type WeeklyClosureSourceRow } from './weekly-closures.js';

type Direction = 'IN' | 'OUT';
type FeeType = 'TRANSACTION' | 'OUTBOUND' | 'C2C_INTERCOMPANY';
type NumberMap = Record<string, number>;

interface AuditConfig { walletRate: number; capRates: Record<Direction, number>; contractedRates: Record<FeeType, number>; accountRates: Record<string, Partial<Record<FeeType, number>>>; teams: DatabaseTeam[]; }
interface Transfer { id: string; sourceKey?: string; occurredAt: string; account: string; counterparty: string; client?: string; direction: Direction; type: FeeType; amount: number; platformFee: number; networkFee: number; globalFee: number; reference: string; status: string; source: string; invoiceId?: string; periodStart?: string; periodEnd?: string; transferredAmount?: number; withdrawalAmount?: number; volume?: number; effectiveFeeRate?: number; raw?: Raw; }
interface AuditTransfer extends Transfer { contractedRate: number; capRate: number; platformRate: number; globalRate: number; expectedPlatformFee: number; expectedGlobalFee: number; platformDeviation: number; deviation: number; }
interface Store { config: AuditConfig; transfers: Transfer[]; syncCheckpoint?: DatabaseSyncCheckpoint; }
type Raw = Record<string, unknown>;
type Session = { email: string; expiresAt: number };
class InputError extends Error {}
class SyncConflictError extends Error {}

const here = dirname(fileURLToPath(import.meta.url));
loadDotenv({ path: resolve(here, '../../.env') });
loadDotenv({ path: resolve(here, '../.env') });
const STORE_PATH = resolve(process.env.AUDIT_STORE_PATH?.trim() || (process.env.VERCEL ? '/tmp/audit-store.json' : resolve(here, '../data/audit-store.json')));
const CLIENT_DIST = resolve(here, '../../client/dist');
const port = Number(process.env.PORT ?? 3100);
const adminEmail = (process.env.ADMIN_EMAIL ?? 'adminhg@circo').trim().toLowerCase();
const adminPasswordHash = (process.env.ADMIN_PASSWORD_HASH ?? '').trim();
const hgWebhookSecret = (process.env.HG_WEBHOOK_SECRET ?? '').trim();
const telegramBotToken = (process.env.TELEGRAM_BOT_TOKEN ?? '').trim();
const telegramChatId = (process.env.TELEGRAM_CHAT_ID ?? '').trim();
const sessionCookie = 'circo_session';
const sessionDurationMs = 8 * 60 * 60 * 1000;
const sessions = new Map<string, Session>();
const emptyStore: Store = { config: { walletRate: 0.0102, capRates: { IN: 0.03, OUT: 0.002 }, contractedRates: { TRANSACTION: 0.0198, OUTBOUND: 0.002, C2C_INTERCOMPANY: 0.0288 }, accountRates: {}, teams: [] }, transfers: [] };
const localStore = new LocalAuditStore(STORE_PATH, emptyStore.config);
let databaseReady: Promise<void> | undefined;
let writeQueue: Promise<unknown> = Promise.resolve();
const syncRunning = new Set<ViewerKey>();

async function prepareDatabase(): Promise<void> {
  if (!databaseReady) {
    databaseReady = (async () => {
      const stored = await readDatabaseBootstrapState();
      if (!stored.hasTransfers && !stored.syncCheckpoint) {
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

async function readSyncState(sourceKey: ViewerKey): Promise<DatabaseSyncState> {
  if (!isDatabaseConfigured()) {
    const store = await localStore.read();
    const dates = store.transfers.filter((transfer) => transfer.sourceKey === sourceKey).map((transfer) => transfer.occurredAt.slice(0, 10)).filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date)).sort();
    const saved = store.syncStates[sourceKey];
    return {
      hasTransfers: dates.length > 0,
      latestRecordDate: dates.at(-1),
      syncCheckpoint: saved?.syncCheckpoint,
      status: saved?.status ?? 'sin_sincronizar',
      page: saved?.page ?? 0,
      error: saved?.error,
      autoFrontierId: saved?.autoFrontierId,
    };
  }
  await prepareDatabase();
  return readDatabaseSyncState(sourceKey);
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
function filterAudits(store: Store, query: Request['query'], sourceKey: ViewerKey): AuditTransfer[] { const from=String(query.from ?? ''), to=String(query.to ?? ''), q=String(query.q ?? '').toLocaleLowerCase('es-AR'), deviations=query.onlyDeviation === '1'; return store.transfers.filter((item) => (item.sourceKey ?? 'martin') === sourceKey).map((item) => audit(item, store.config)).filter((item) => { const date=(item.periodStart || item.occurredAt).slice(0,10); return (!from || date >= from) && (!to || date <= to) && (!q || `${item.account} ${item.counterparty} ${item.client ?? ''} ${item.id} ${item.reference}`.toLocaleLowerCase('es-AR').includes(q)) && (!deviations || Math.abs(item.deviation) > .01); }).sort((a,b) => b.occurredAt.localeCompare(a.occurredAt)); }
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
    await mutateStore({ sourceKey: 'martin', transfers: [{ ...item, sourceKey: 'martin', source: 'hg-webhook', raw: rawTransaction }] });
    return res.status(200).json({ received: true, processed: true, id: item.id });
  } catch (error) { next(error); }
});
app.use(express.json({ limit: '5mb' }));
app.get('/api/auth/status', (req, res) => { const session = currentSession(req); res.json({ configured: Boolean(adminPasswordHash), authenticated: Boolean(session), email: session?.email ?? null }); });
app.post('/api/auth/login', (req, res) => { const email = String(req.body?.email ?? '').trim().toLowerCase(); const password = String(req.body?.password ?? ''); if (!adminPasswordHash) return res.status(503).json({ error: 'Falta configurar ADMIN_PASSWORD_HASH en el servidor.' }); if (email !== adminEmail || !validPassword(password)) return res.status(401).json({ error: 'Usuario o contraseña incorrectos.' }); const token = randomBytes(32).toString('hex'); sessions.set(token, { email: adminEmail, expiresAt: Date.now() + sessionDurationMs }); res.cookie(sessionCookie, token, { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: sessionDurationMs, path: '/' }); res.json({ configured: true, authenticated: true, email: adminEmail }); });
app.post('/api/auth/logout', (req, res) => { const token = cookieValue(req, sessionCookie); if (token) sessions.delete(token); res.clearCookie(sessionCookie, { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', path: '/' }); res.json({ configured: Boolean(adminPasswordHash), authenticated: false, email: null }); });
function requestedViewer(value: unknown): ViewerKey | undefined { return getViewer(value)?.key; }
function validDate(value: unknown): value is string { return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)); }
function redactTokens(value: string): string { return [...(['martin', 'recash', 'gestionusdt'] as ViewerKey[]).map(viewerToken), telegramBotToken].filter(Boolean).reduce((message, token) => message.replaceAll(token, '[redactado]'), value); }

function closureDefaults(): { biPrice: number; ratePercent: number } {
  const biPrice = asNumber(process.env.WEEKLY_CLOSURE_BI_PRICE ?? 1600);
  const ratePercent = asNumber(process.env.WEEKLY_CLOSURE_RATE_PERCENT ?? 1.11);
  return { biPrice: biPrice > 0 ? biPrice : 1600, ratePercent: ratePercent >= 0 && ratePercent <= 100 ? ratePercent : 1.11 };
}

function legacyWeeklyClientMap(): Map<string, string> {
  const map = new Map<string, string>();
  try {
    const parsed: unknown = JSON.parse(process.env.USER_MAP_JSON ?? '[]');
    if (!Array.isArray(parsed)) return map;
    for (const item of parsed) {
      if (!isRaw(item) || !Array.isArray(item.accountNames)) continue;
      const client = text(item, 'cliente');
      if (!client) continue;
      for (const candidate of item.accountNames) map.set(String(candidate).replace(/\s+/g, ' ').trim().toUpperCase(), client);
    }
  } catch { return map; }
  return map;
}

function configuredWeeklyClient(account: string, sourceKey: ViewerKey, teams: DatabaseTeam[], legacyClients: Map<string, string>, current?: string): string | undefined {
  const savedTeam = teams.find((team) => team.sourceKey === sourceKey && team.accountNames.includes(account));
  if (savedTeam) return savedTeam.name;
  if (current?.trim()) return current.trim();
  return legacyClients.get(account.replace(/\s+/g, ' ').trim().toUpperCase());
}

function applyWeeklyClientMap(rows: WeeklyClosureSourceRow[], sourceKey: ViewerKey, teams: DatabaseTeam[]): WeeklyClosureSourceRow[] {
  const legacyClients = legacyWeeklyClientMap();
  return rows.map((row) => ({ ...row, client: configuredWeeklyClient(row.account, sourceKey, teams, legacyClients, row.client) }));
}

async function weeklyClosures(sourceKey: ViewerKey, weekEnding: string, biPrice: number, ratePercent: number, account = '') {
  const range = weeklyRange(weekEnding);
  let rows: WeeklyClosureSourceRow[];
  if (isDatabaseConfigured()) rows = await readDatabaseWeeklyClosureRows(sourceKey, range.from, range.to);
  else rows = sourceRowsFromTransfers((await readStore()).transfers.filter((transfer) => (transfer.sourceKey ?? 'martin') === sourceKey), range.from, range.to);
  if (account) rows = rows.filter((row) => row.account === account);
  const config = await readConfig();
  return { ...range, biPrice, ratePercent, generatedAt: new Date().toISOString(), telegramConfigured: Boolean(telegramBotToken && telegramChatId), closures: buildWeeklyClosures(applyWeeklyClientMap(rows, sourceKey, config.teams), { ...range, biPrice, ratePercent }) };
}

async function callTelegram(method: 'sendMessage' | 'sendPhoto', body: Record<string, unknown> | FormData): Promise<void> {
  if (!telegramBotToken || !telegramChatId) throw new Error('Falta configurar TELEGRAM_BOT_TOKEN y TELEGRAM_CHAT_ID.');
  const response = await fetch(`https://api.telegram.org/bot${telegramBotToken}/${method}`, body instanceof FormData ? { method: 'POST', body } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  let payload: unknown;
  try { payload = await response.json(); } catch { payload = undefined; }
  const description = isRaw(payload) ? text(payload, 'description') : '';
  if (!response.ok || (isRaw(payload) && payload.ok !== true)) throw new Error(description || `Telegram respondió HTTP ${response.status}.`);
}

async function sendTelegramText(message: string): Promise<number> {
  if (message.length > 4096) throw new Error('El cierre supera el límite de 4096 caracteres de Telegram. Enviá la versión en imagen.');
  await callTelegram('sendMessage', { chat_id: telegramChatId, text: message, parse_mode: 'HTML' });
  return 1;
}

async function accountsForViewer(sourceKey: ViewerKey): Promise<string[]> {
  if (isDatabaseConfigured()) return readDatabaseAccounts(sourceKey);
  const store = await readStore();
  return [...new Set(store.transfers.filter((transfer) => (transfer.sourceKey ?? 'martin') === sourceKey).map((transfer) => transfer.account.trim()).filter(Boolean))].sort((left, right) => left.localeCompare(right, 'es-AR'));
}

function teamsForViewer(config: AuditConfig, sourceKey: ViewerKey): DatabaseTeam[] {
  return config.teams.filter((team) => team.sourceKey === sourceKey).sort((left, right) => left.name.localeCompare(right.name, 'es-AR'));
}

async function teamFromRequest(sourceKey: ViewerKey, body: unknown, currentTeams: DatabaseTeam[], editingId?: string): Promise<Omit<DatabaseTeam, 'id'>> {
  const input = isRaw(body) ? body : {};
  const name = String(input.name ?? '').replace(/\s+/g, ' ').trim();
  const accountNames = [...new Set((Array.isArray(input.accountNames) ? input.accountNames : []).map((account) => String(account).trim()).filter(Boolean))];
  if (!name || name.length > 80) throw new InputError('El nombre del equipo es obligatorio y puede tener hasta 80 caracteres.');
  if (currentTeams.some((team) => team.id !== editingId && team.sourceKey === sourceKey && team.name.toLocaleLowerCase('es-AR') === name.toLocaleLowerCase('es-AR'))) throw new InputError('Ya existe un equipo con ese nombre.');
  const available = new Set(await accountsForViewer(sourceKey));
  const unknown = accountNames.find((account) => !available.has(account));
  if (unknown) throw new InputError(`La caja ${unknown} no existe en los registros sincronizados de este visualizador.`);
  const occupied = currentTeams.find((team) => team.id !== editingId && team.sourceKey === sourceKey && team.accountNames.some((account) => accountNames.includes(account)));
  if (occupied) throw new InputError(`Una de las cajas seleccionadas ya pertenece al equipo ${occupied.name}.`);
  return { sourceKey, name, accountNames };
}

app.get('/api/viewers', requireAuth, (_req, res) => res.json(publicViewers()));
app.get('/api/health', requireAuth, (req, res) => { const key = requestedViewer(req.query.sourceKey ?? 'martin'); if (!key) return res.status(400).json({ error: 'Visualizador inválido.' }); res.json({ apiConfigured: Boolean(viewerToken(key)), databaseConfigured: isDatabaseConfigured(), provider: 'hg-trpc' }); });
app.get('/api/accounts', requireAuth, async (req, res) => { const sourceKey = requestedViewer(req.query.sourceKey ?? 'martin'); if (!sourceKey) return res.status(400).json({ error: 'Visualizador inválido.' }); res.json(await accountsForViewer(sourceKey)); });
app.get('/api/teams', requireAuth, async (req, res) => { const sourceKey = requestedViewer(req.query.sourceKey ?? 'martin'); if (!sourceKey) return res.status(400).json({ error: 'Visualizador inválido.' }); res.json(teamsForViewer(await readConfig(), sourceKey)); });
app.post('/api/teams', requireAuth, async (req, res, next) => {
  try {
    const sourceKey = requestedViewer(req.body?.sourceKey ?? 'martin');
    if (!sourceKey) return res.status(400).json({ error: 'Visualizador inválido.' });
    const config = await readConfig();
    const team = await teamFromRequest(sourceKey, req.body, config.teams);
    const created: DatabaseTeam = { id: randomBytes(12).toString('hex'), ...team };
    const updated = { ...config, teams: [...config.teams, created] };
    await mutateStore({ config: updated });
    res.status(201).json(created);
  } catch (error) { if (error instanceof InputError) return res.status(400).json({ error: error.message }); next(error); }
});
app.put('/api/teams/:id', requireAuth, async (req, res, next) => {
  try {
    const sourceKey = requestedViewer(req.body?.sourceKey ?? 'martin');
    if (!sourceKey) return res.status(400).json({ error: 'Visualizador inválido.' });
    const id = String(req.params.id);
    const config = await readConfig();
    const existing = config.teams.find((team) => team.id === id && team.sourceKey === sourceKey);
    if (!existing) return res.status(404).json({ error: 'No se encontró el equipo.' });
    const team = await teamFromRequest(sourceKey, req.body, config.teams, id);
    const updatedTeam: DatabaseTeam = { id, ...team };
    await mutateStore({ config: { ...config, teams: config.teams.map((item) => item.id === id ? updatedTeam : item) } });
    res.json(updatedTeam);
  } catch (error) { if (error instanceof InputError) return res.status(400).json({ error: error.message }); next(error); }
});
app.delete('/api/teams/:id', requireAuth, async (req, res, next) => {
  try {
    const sourceKey = requestedViewer(req.query.sourceKey ?? 'martin');
    if (!sourceKey) return res.status(400).json({ error: 'Visualizador inválido.' });
    const id = String(req.params.id);
    const config = await readConfig();
    if (!config.teams.some((team) => team.id === id && team.sourceKey === sourceKey)) return res.status(404).json({ error: 'No se encontró el equipo.' });
    await mutateStore({ config: { ...config, teams: config.teams.filter((team) => team.id !== id) } });
    res.json({ deleted: true });
  } catch (error) { next(error); }
});
app.get('/api/config', requireAuth, async (_req, res) => res.json(await readConfig()));
app.get('/api/sync/status', requireAuth, async (req, res) => {
  const key = requestedViewer(req.query.sourceKey ?? 'martin'); if (!key) return res.status(400).json({ error: 'Visualizador inválido.' });
  const state = await readSyncState(key);
  res.json({ latestRecordDate: state.latestRecordDate, status: syncRunning.has(key) ? 'sincronizando' : state.status === 'sincronizando' ? 'pausado' : state.status, page: state.page, checkpoint: state.syncCheckpoint ? { from: state.syncCheckpoint.from, to: state.syncCheckpoint.to, page: state.syncCheckpoint.page } : undefined, error: state.error });
});
app.put('/api/config', requireAuth, async (req, res) => { const current=await readConfig(), update=req.body as Partial<AuditConfig>; const config={...current,...update,walletRate:update.walletRate ?? current.walletRate,capRates:{...current.capRates,...update.capRates},contractedRates:{...current.contractedRates,...update.contractedRates},accountRates:update.accountRates ?? current.accountRates,teams:current.teams}; await mutateStore({ config }); res.json(config); });
app.get('/api/audit', requireAuth, async (req, res) => { const sourceKey = requestedViewer(req.query.sourceKey ?? 'martin'); if (!sourceKey) return res.status(400).json({ error: 'Visualizador inválido.' }); const config=await readConfig(); const query={ sourceKey, from: String(req.query.from ?? ''), to: String(req.query.to ?? ''), query: String(req.query.q ?? ''), onlyDeviation: req.query.onlyDeviation === '1', capRates: config.capRates }; if (isDatabaseConfigured()) { const [records, summary] = await Promise.all([readDatabaseTransfers(query), readDatabaseAuditSummary(query)]); res.json({ transfers: records.map((item) => audit(item, config)), summary }); return; } const store=await readStore(); const transfers=filterAudits(store,req.query,sourceKey); res.json({transfers,summary:summary(transfers)}); });
app.get('/api/billing/viewer', requireAuth, async (req, res) => { const sourceKey = requestedViewer(req.query.sourceKey ?? 'martin'); if (!sourceKey) return res.status(400).json({ error: 'Visualizador inválido.' }); const from = req.query.from, to = req.query.to; if (!validDate(from) || !validDate(to) || from > to) return res.status(400).json({ error: 'Indicá un rango de fechas válido.' }); if (isDatabaseConfigured()) return res.json(await readDatabaseViewerBilling(sourceKey, from, to)); const store = await readStore(); const grouped = new Map<string, {date:string;amount:number;walletFee:number;platformFee:number;globalFee:number;count:number}>(); for (const item of store.transfers) { const date = item.occurredAt.slice(0,10); if ((item.sourceKey ?? 'martin') !== sourceKey || item.direction !== 'IN' || date < from || date > to) continue; const row = grouped.get(date) ?? { date, amount:0, walletFee:0, platformFee:0, globalFee:0, count:0 }; row.amount += item.transferredAmount ?? item.amount; row.walletFee += item.networkFee; row.platformFee += item.platformFee; row.globalFee += item.globalFee; row.count++; grouped.set(date,row); } res.json([...grouped.values()].sort((a,b)=>a.date.localeCompare(b.date))); });
app.get('/api/weekly-closures', requireAuth, async (req, res, next) => {
  try {
    const sourceKey = requestedViewer(req.query.sourceKey ?? 'martin');
    if (!sourceKey) return res.status(400).json({ error: 'Visualizador inválido.' });
    const weekEnding = String(req.query.weekEnding ?? '');
    if (!validDate(weekEnding)) return res.status(400).json({ error: 'Indicá el jueves de cierre.' });
    const defaults = closureDefaults();
    const biPrice = req.query.biPrice === undefined ? defaults.biPrice : asNumber(req.query.biPrice);
    const ratePercent = req.query.ratePercent === undefined ? defaults.ratePercent : asNumber(req.query.ratePercent);
    if (biPrice <= 0 || ratePercent < 0 || ratePercent > 100) return res.status(400).json({ error: 'Revisá el precio BI y el porcentaje.' });
    res.json(await weeklyClosures(sourceKey, weekEnding, biPrice, ratePercent, String(req.query.account ?? '').trim()));
  } catch (error) { next(error); }
});
app.post('/api/weekly-closures/telegram', requireAuth, async (req, res, next) => {
  try {
    const sourceKey = requestedViewer(req.body?.sourceKey ?? 'martin');
    if (!sourceKey) return res.status(400).json({ error: 'Visualizador inválido.' });
    const weekEnding = String(req.body?.weekEnding ?? '');
    if (!validDate(weekEnding)) return res.status(400).json({ error: 'Indicá el jueves de cierre.' });
    const defaults = closureDefaults();
    const biPrice = req.body?.biPrice === undefined ? defaults.biPrice : asNumber(req.body.biPrice);
    const ratePercent = req.body?.ratePercent === undefined ? defaults.ratePercent : asNumber(req.body.ratePercent);
    if (biPrice <= 0 || ratePercent < 0 || ratePercent > 100) return res.status(400).json({ error: 'Revisá el precio BI y el porcentaje.' });
    const account = String(req.body?.account ?? '').trim();
    const report = await weeklyClosures(sourceKey, weekEnding, biPrice, ratePercent, account);
    const requestedClient = String(req.body?.client ?? '').trim();
    const closures = requestedClient ? report.closures.filter((closure) => closure.client === requestedClient) : report.closures;
    if (closures.length === 0) return res.status(404).json({ error: requestedClient ? 'No se encontró ese equipo en el cierre.' : 'No hay transferencias para esta semana.' });
    const mode = req.body?.mode === 'photo' ? 'photo' : 'text';
    if (mode === 'photo') {
      if (closures.length !== 1) return res.status(400).json({ error: 'La imagen se envía de a un cliente por vez.' });
      const match = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body?.imageDataUrl ?? ''));
      if (!match) return res.status(400).json({ error: 'La imagen PNG no es válida.' });
      const photo = Buffer.from(match[1], 'base64');
      if (photo.length === 0 || photo.length > 4_000_000) return res.status(400).json({ error: 'La imagen debe pesar menos de 4 MB.' });
      const form = new FormData();
      form.append('chat_id', telegramChatId);
      form.append('caption', `Equipo ${closures[0].client} · ${weekLabel(report.from, report.to)} · Total ${closures[0].totalUsd.toLocaleString('es-AR', { style: 'currency', currency: 'USD' })}`);
      form.append('photo', new Blob([photo], { type: 'image/png' }), `cierre-${report.to}-${closures[0].client.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.png`);
      await callTelegram('sendPhoto', form);
      return res.json({ sent: 1, mode });
    }
    let sent = 0;
    for (const closure of closures) sent += await sendTelegramText(closure.message);
    res.json({ sent, mode });
  } catch (error) { next(error); }
});
app.post('/api/transfers/import', requireAuth, async (req, res) => { const sourceKey = requestedViewer(req.body?.sourceKey ?? 'martin'); if (!sourceKey) return res.status(400).json({ error: 'Visualizador inválido.' }); const list=(req.body as {transfers?:unknown}).transfers; if(!Array.isArray(list))return res.status(400).json({error:'Esperaba un arreglo transfers.'}); await mutateStore({ sourceKey, transfers: records(list).map((raw) => ({ ...normalize(raw), sourceKey })) }); res.status(201).json({imported:list.length}); });
async function syncViewerRange(sourceKey: ViewerKey, from: string, to: string, automatic = false): Promise<{ received: number; inserted: number; pages: number; resumed: boolean }> {
  if (syncRunning.has(sourceKey)) throw new SyncConflictError('Este visualizador ya se está sincronizando.');
  syncRunning.add(sourceKey);
  let syncStarted = false;
  try {
    const token = viewerToken(sourceKey);
    if (!token) throw new Error('Falta configurar el token de este visualizador en el servidor.');
    const state = await readSyncState(sourceKey);
    const checkpoint = state.syncCheckpoint?.from === from && state.syncCheckpoint?.to === to ? state.syncCheckpoint : undefined;
    if (state.syncCheckpoint && !checkpoint) throw new SyncConflictError(`Hay una sincronización pendiente del ${state.syncCheckpoint.from} al ${state.syncCheckpoint.to}. Completá ese rango antes de iniciar otro.`);
    const incremental = checkpoint ? checkpoint.mode === 'auto' : automatic;
    await mutateStore({ sourceKey, syncStatus: 'sincronizando', syncError: null });
    syncStarted = true;
    if (checkpoint) console.info(`[HG sync ${sourceKey}] Reanudando desde la página ${checkpoint.page + 1}.`);
    let inserted = 0;
    let lastPage = checkpoint?.page ?? 0;
    const received = await syncHgTransactionPages({ from, to, token, cursor: checkpoint?.cursor, startPage: checkpoint ? checkpoint.page + 1 : 1, stopAtId: incremental && !checkpoint ? state.autoFrontierId : undefined, useCreatedAtForRange: incremental }, async (incoming, progress) => {
      const writeStarted = performance.now();
      const saved = await mutateStore({
        sourceKey, transfers: incoming.map((item) => ({ ...item, sourceKey })),
        syncCheckpoint: progress.complete ? null : { from, to, cursor: progress.nextCursor ?? '', page: progress.page, updatedAt: new Date().toISOString(), mode: incremental ? 'auto' : 'manual' },
        syncStatus: progress.complete ? 'completo' : 'sincronizando', syncPage: progress.page,
        autoFrontierId: progress.newestTransactionId,
      });
      inserted += saved.inserted;
      lastPage = progress.page;
      console.info(`[HG sync ${sourceKey}] Página ${progress.page} guardada: ${incoming.length} movimientos del rango (${Math.round(performance.now() - writeStarted)} ms).`);
    });
    return { received, inserted, pages: lastPage, resumed: Boolean(checkpoint) };
  } catch (error) {
    if (syncStarted) await mutateStore({ sourceKey, syncStatus: 'error', syncError: redactTokens(error instanceof Error ? error.message : 'Error inesperado.') }).catch(() => undefined);
    throw error;
  }
  finally { syncRunning.delete(sourceKey); }
}

app.post('/api/sync', requireAuth, async (req, res, next) => {
  const sourceKey = requestedViewer(req.body?.sourceKey ?? 'martin');
  if (!sourceKey) return res.status(400).json({ error: 'Visualizador inválido.' });
  if (!viewerToken(sourceKey)) return res.status(503).json({ error: 'Falta configurar el token de este visualizador en el servidor.' });
  const body = req.body as { from?: string; to?: string };
  const from = body.from ?? (sourceKey === 'martin' ? '' : '2026-01-01');
  const to = body.to ?? new Date().toISOString().slice(0,10);
  if (!validDate(from) || !validDate(to) || from > to) return res.status(400).json({ error: 'Indicá un rango de fechas válido.' });
  try { res.json(await syncViewerRange(sourceKey, from, to)); }
  catch (error) { if (error instanceof SyncConflictError) return res.status(409).json({ error: error.message }); next(error); }
});

const AUTO_SYNC_INTERVAL_MS = 30 * 60 * 1000;
let autoSyncRunning = false;
function previousDay(date: string): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() - 1);
  return value.toISOString().slice(0, 10);
}
async function runAutoSync(): Promise<void> {
  if (autoSyncRunning) return;
  autoSyncRunning = true;
  try {
    for (const viewer of viewers) {
      const sourceKey = viewer.key;
      if (!viewerToken(sourceKey) || syncRunning.has(sourceKey)) continue;
      try {
        const state = await readSyncState(sourceKey);
        // The first historical download is started by the operator. After that,
        // each pass overlaps one day to catch delayed transactions.
        if (!state.syncCheckpoint && (!state.hasTransfers || !state.latestRecordDate)) continue;
        const from = state.syncCheckpoint?.from ?? previousDay(state.latestRecordDate!);
        const to = state.syncCheckpoint?.to ?? new Date().toISOString().slice(0, 10);
        if (from > to || !validDate(from) || !validDate(to)) continue;
        const result = await syncViewerRange(sourceKey, from, to, !state.syncCheckpoint || state.syncCheckpoint.mode === 'auto');
        console.info(`[HG auto ${sourceKey}] ${result.received} movimientos recibidos, ${result.inserted} nuevos.`);
      } catch (error) {
        console.error(`[HG auto ${sourceKey}] ${redactTokens(error instanceof Error ? error.message : 'Error inesperado.')}`);
      }
    }
  } finally { autoSyncRunning = false; }
}
app.get('/healthz', (_req, res) => res.status(200).json({ ok: true }));
app.use(express.static(CLIENT_DIST));
app.use((req, res, next) => { if (req.method === 'GET' && !req.path.startsWith('/api')) { res.sendFile(resolve(CLIENT_DIST, 'index.html')); return; } next(); });
app.use((error: Error, req: Request, res: Response, _next: express.NextFunction) => {
  const message = redactTokens(error.message || 'Error inesperado.');
  console.error(`[API] ${req.method} ${req.path} falló: ${message}`);
  res.status(500).json({ error: message });
});
export default app;
if (!process.env.VERCEL) app.listen(port, () => {
  console.log(`API de auditoría en http://localhost:${port}`);
  if (process.env.HG_AUTO_SYNC_ENABLED === 'true') {
    if (!isDatabaseConfigured()) console.warn('[HG auto] Requiere DATABASE_URL; la sincronización automática no se inició.');
    else {
      console.info('[HG auto] Sincronización habilitada cada 30 minutos.');
      const firstRun = setTimeout(() => void runAutoSync(), 30_000);
      firstRun.unref();
      const interval = setInterval(() => void runAutoSync(), AUTO_SYNC_INTERVAL_MS);
      interval.unref();
    }
  }
});
