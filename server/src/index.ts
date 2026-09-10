import { config as loadDotenv } from 'dotenv';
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

const here = dirname(fileURLToPath(import.meta.url));
loadDotenv({ path: resolve(here, '../../.env') });
loadDotenv({ path: resolve(here, '../.env') });
const STORE_PATH = resolve(here, '../data/audit-store.json');
const port = Number(process.env.PORT ?? 3100);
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
app.get('/api/health', (_req, res) => res.json({ apiConfigured: Boolean(process.env.HG_TOKEN || process.env.HG_API_TOKEN), provider: 'hg-trpc', baseUrl: (process.env.HG_API_BASE_URL ?? 'https://api.hg.cash/trpc/').replace(/\/+$/, '') }));
app.get('/api/config', (_req, res) => res.json(readStore().config));
app.put('/api/config', (req, res) => { const store=readStore(), update=req.body as Partial<AuditConfig>; store.config={...store.config,...update,walletRate:update.walletRate ?? store.config.walletRate,capRates:{...store.config.capRates,...update.capRates},contractedRates:{...store.config.contractedRates,...update.contractedRates},accountRates:update.accountRates ?? store.config.accountRates}; saveStore(store); res.json(store.config); });
app.get('/api/audit', (req, res) => { const transfers=filterAudits(readStore(),req.query); res.json({transfers,summary:summary(transfers)}); });
app.post('/api/transfers/import', (req, res) => { const list=(req.body as {transfers?:unknown}).transfers; if(!Array.isArray(list))return res.status(400).json({error:'Esperaba un arreglo transfers.'}); const store=readStore(), merged=new Map(store.transfers.map((item)=>[item.id,item])); for(const raw of records(list)) { const item=normalize(raw); merged.set(item.id,item); } store.transfers=[...merged.values()]; saveStore(store); res.status(201).json({imported:list.length,total:store.transfers.length}); });
app.post('/api/sync', async (req, res, next) => { try { const body=req.body as {from?:string;to?:string}; const incoming=await providerSync(body.from,body.to), store=readStore(), existingIds=new Set(store.transfers.map((item)=>item.id)), merged=new Map(store.transfers.map((item)=>[item.id,item])); incoming.forEach((item)=>merged.set(item.id,item)); store.transfers=[...merged.values()]; saveStore(store); res.json({received:incoming.length,inserted:incoming.filter((item)=>!existingIds.has(item.id)).length,total:store.transfers.length}); } catch(error) { next(error); } });
app.use((error: Error, _req: Request, res: Response, _next: express.NextFunction) => { res.status(500).json({ error: error.message || 'Error inesperado.' }); });
app.listen(port, () => console.log(`API de auditoría en http://localhost:${port}`));
