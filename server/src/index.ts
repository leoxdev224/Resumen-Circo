import { config as loadDotenv } from 'dotenv';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import express, { type Request, type Response } from 'express';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncHgInvoices } from './hg.js';

type Direction = 'IN' | 'OUT';
type FeeType = 'TRANSACTION' | 'OUTBOUND' | 'C2C_INTERCOMPANY';
type NumberMap = Record<string, number>;

interface AuditConfig { walletRate: number; capRates: Record<Direction, number>; contractedRates: Record<FeeType, number>; accountRates: Record<string, Partial<Record<FeeType, number>>>; }
interface Transfer { id: string; occurredAt: string; account: string; counterparty: string; client?: string; direction: Direction; type: FeeType; amount: number; platformFee: number; networkFee: number; globalFee: number; reference: string; status: string; source: string; invoiceId?: string; periodStart?: string; periodEnd?: string; transferredAmount?: number; withdrawalAmount?: number; volume?: number; effectiveFeeRate?: number; }
interface AuditTransfer extends Transfer { contractedRate: number; capRate: number; platformRate: number; globalRate: number; expectedPlatformFee: number; expectedGlobalFee: number; platformDeviation: number; deviation: number; }
interface Store { config: AuditConfig; transfers: Transfer[]; }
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
const sessionCookie = 'circo_session';
const sessionDurationMs = 8 * 60 * 60 * 1000;
const sessions = new Map<string, Session>();
const emptyStore: Store = { config: { walletRate: 0.0102, capRates: { IN: 0.03, OUT: 0.002 }, contractedRates: { TRANSACTION: 0.0198, OUTBOUND: 0.002, C2C_INTERCOMPANY: 0.0288 }, accountRates: {} }, transfers: [] };
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function readStore(): Store {
  if (!existsSync(STORE_PATH)) return clone(emptyStore);
  try {
    const stored = JSON.parse(readFileSync(STORE_PATH, 'utf8')) as Partial<Store>;
    return { config: { ...clone(emptyStore.config), ...stored.config, walletRate: stored.config?.walletRate ?? emptyStore.config.walletRate, capRates: { ...emptyStore.config.capRates, ...stored.config?.capRates }, contractedRates: { ...emptyStore.config.contractedRates, ...stored.config?.contractedRates }, accountRates: stored.config?.accountRates ?? {} }, transfers: Array.isArray(stored.transfers) ? stored.transfers : [] };
  } catch { return clone(emptyStore); }
}
function saveStore(store: Store): void { mkdirSync(dirname(STORE_PATH), { recursive: true }); const tmp = `${STORE_PATH}.tmp`; writeFileSync(tmp, JSON.stringify(store, null, 2)); renameSync(tmp, STORE_PATH); }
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
  return { id, occurredAt: normalizeDate(text(raw, 'occurredAt', 'occurred_at', 'created_at', 'date', 'timestamp', 'Fecha') || new Date().toISOString()), account: text(raw, 'account', 'account_name', 'user', 'wallet', 'customer', 'Cuenta') || 'Sin cuenta', counterparty: text(raw, 'counterparty', 'destination', 'recipient', 'beneficiary', 'Destino nombre', 'Destino CUIT', 'Destino CBU', 'Destino CVU'), client: text(raw, 'client', 'cliente', 'Usuario') || undefined, direction: flow, type, amount: Math.abs(asNumber(amountValue)), platformFee, networkFee, globalFee: suppliedGlobal === undefined || suppliedGlobal === null ? platformFee + networkFee : Math.abs(asNumber(suppliedGlobal)), reference: text(raw, 'reference', 'coelsa_id', 'external_id', 'COELSA', 'External ID', 'ID') || id, status: text(raw, 'status', 'state', 'Estado') || 'Completada', source: text(raw, 'source', 'Origen') || 'import', invoiceId: text(raw, 'invoiceId', 'invoice_id') || undefined, periodStart: text(raw, 'periodStart', 'period_start') || undefined, periodEnd: text(raw, 'periodEnd', 'period_end') || undefined, transferredAmount: raw.transferredAmount === undefined ? undefined : asNumber(raw.transferredAmount), withdrawalAmount: raw.withdrawalAmount === undefined ? undefined : asNumber(raw.withdrawalAmount), volume: raw.volume === undefined ? undefined : asNumber(raw.volume), effectiveFeeRate: raw.effectiveFeeRate === undefined ? undefined : asNumber(raw.effectiveFeeRate) };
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
async function providerSync(from?: string, to?: string): Promise<Transfer[]> { return (await syncHgInvoices({ from, to })).map((item) => normalize({ ...item })); }

const app = express(); app.use(express.json({ limit: '5mb' }));
app.get('/api/auth/status', (req, res) => { const session = currentSession(req); res.json({ configured: Boolean(adminPasswordHash), authenticated: Boolean(session), email: session?.email ?? null }); });
app.post('/api/auth/login', (req, res) => { const email = String(req.body?.email ?? '').trim().toLowerCase(); const password = String(req.body?.password ?? ''); if (!adminPasswordHash) return res.status(503).json({ error: 'Falta configurar ADMIN_PASSWORD_HASH en el servidor.' }); if (email !== adminEmail || !validPassword(password)) return res.status(401).json({ error: 'Usuario o contraseña incorrectos.' }); const token = randomBytes(32).toString('hex'); sessions.set(token, { email: adminEmail, expiresAt: Date.now() + sessionDurationMs }); res.cookie(sessionCookie, token, { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: sessionDurationMs, path: '/' }); res.json({ configured: true, authenticated: true, email: adminEmail }); });
app.post('/api/auth/logout', (req, res) => { const token = cookieValue(req, sessionCookie); if (token) sessions.delete(token); res.clearCookie(sessionCookie, { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', path: '/' }); res.json({ configured: Boolean(adminPasswordHash), authenticated: false, email: null }); });
app.get('/api/health', requireAuth, (_req, res) => res.json({ apiConfigured: Boolean(process.env.HG_TOKEN || process.env.HG_API_TOKEN), provider: 'hg-trpc', baseUrl: (process.env.HG_API_BASE_URL ?? 'https://api.hg.cash/trpc/').replace(/\/+$/, '') }));
app.get('/api/config', requireAuth, (_req, res) => res.json(readStore().config));
app.put('/api/config', requireAuth, (req, res) => { const store=readStore(), update=req.body as Partial<AuditConfig>; store.config={...store.config,...update,walletRate:update.walletRate ?? store.config.walletRate,capRates:{...store.config.capRates,...update.capRates},contractedRates:{...store.config.contractedRates,...update.contractedRates},accountRates:update.accountRates ?? store.config.accountRates}; saveStore(store); res.json(store.config); });
app.get('/api/audit', requireAuth, (req, res) => { const transfers=filterAudits(readStore(),req.query); res.json({transfers,summary:summary(transfers)}); });
app.post('/api/transfers/import', requireAuth, (req, res) => { const list=(req.body as {transfers?:unknown}).transfers; if(!Array.isArray(list))return res.status(400).json({error:'Esperaba un arreglo transfers.'}); const store=readStore(), merged=new Map(store.transfers.map((item)=>[item.id,item])); for(const raw of records(list)) { const item=normalize(raw); merged.set(item.id,item); } store.transfers=[...merged.values()]; saveStore(store); res.status(201).json({imported:list.length,total:store.transfers.length}); });
app.post('/api/sync', requireAuth, async (req, res, next) => { try { const body=req.body as {from?:string;to?:string}; const incoming=await providerSync(body.from,body.to), store=readStore(), existingIds=new Set(store.transfers.map((item)=>item.id)), merged=new Map(store.transfers.map((item)=>[item.id,item])); incoming.forEach((item)=>merged.set(item.id,item)); store.transfers=[...merged.values()]; saveStore(store); res.json({received:incoming.length,inserted:incoming.filter((item)=>!existingIds.has(item.id)).length,total:store.transfers.length}); } catch(error) { next(error); } });
app.get('/healthz', (_req, res) => res.status(200).json({ ok: true }));
app.use(express.static(CLIENT_DIST));
app.use((req, res, next) => { if (req.method === 'GET' && !req.path.startsWith('/api')) { res.sendFile(resolve(CLIENT_DIST, 'index.html')); return; } next(); });
app.use((error: Error, _req: Request, res: Response, _next: express.NextFunction) => { res.status(500).json({ error: error.message || 'Error inesperado.' }); });
export default app;
if (!process.env.VERCEL) app.listen(port, () => console.log(`API de auditoría en http://localhost:${port}`));
