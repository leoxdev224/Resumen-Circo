type JsonRecord = Record<string, unknown>;

export interface HgSyncRecord {
  id: string;
  invoiceId: string;
  occurredAt: string;
  account: string;
  counterparty: string;
  client?: string;
  direction: 'IN' | 'OUT';
  type: 'TRANSACTION' | 'OUTBOUND' | 'C2C_INTERCOMPANY';
  amount: number;
  platformFee: number;
  networkFee: number;
  globalFee: number;
  reference: string;
  status: string;
  source: 'api';
  periodStart?: string;
  periodEnd?: string;
  transferredAmount: number;
  withdrawalAmount: number;
  volume: number;
  effectiveFeeRate: number;
}

interface UserMapEntry {
  cliente?: string;
  sheetName?: string;
  accountNames?: string[];
}

interface HgSyncOptions {
  from?: string;
  to?: string;
  token?: string;
  baseUrl?: string;
  userMap?: UserMapEntry[];
}

const DEFAULT_BASE_URL = 'https://api.hg.cash/trpc/';
const PAGE_LIMIT = 100;
const REQUEST_TIMEOUT_MS = 60_000;
const RETRIES = 4;
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const DETAIL_BATCH_SIZE = 25;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return value === undefined || value === null ? '' : String(value).trim();
}

function number(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  let raw = String(value ?? '').replace(/[^0-9,.-]/g, '');
  const comma = raw.lastIndexOf(',');
  const dot = raw.lastIndexOf('.');
  if (comma !== -1 && dot !== -1) raw = comma > dot ? raw.replace(/\./g, '').replace(',', '.') : raw.replace(/,/g, '');
  else if (comma !== -1) raw = raw.length - comma - 1 <= 2 ? raw.replace(',', '.') : raw.replace(/,/g, '');
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function firstNumber(...values: unknown[]): number {
  for (const value of values) {
    const parsed = number(value);
    if (parsed !== 0) return parsed;
  }
  return 0;
}

function unwrap(payload: unknown): unknown {
  if (Array.isArray(payload)) return unwrap(payload[0]);
  if (!isRecord(payload)) return payload;
  if ('result' in payload) return unwrap(payload.result);
  if ('data' in payload) return unwrap(payload.data);
  if ('json' in payload) return unwrap(payload.json);
  return payload;
}

function listFrom(payload: unknown): JsonRecord[] {
  const value = unwrap(payload);
  if (Array.isArray(value)) return value.filter(isRecord);
  if (!isRecord(value)) return [];
  for (const key of ['items', 'invoices', 'results']) {
    if (Array.isArray(value[key])) return value[key].filter(isRecord);
  }
  return [];
}

function errorFrom(payload: unknown): string {
  const value = unwrap(payload);
  if (!isRecord(value)) return '';
  if (Array.isArray(value.errors) && value.errors[0]) return text(isRecord(value.errors[0]) ? value.errors[0].message : value.errors[0]);
  return text(value.error ?? value.message);
}

function invoiceDate(value: unknown, endOfDay = false): number | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z` : raw;
  const timestamp = Date.parse(iso);
  return Number.isNaN(timestamp) ? undefined : timestamp;
}

function inRange(value: unknown, from?: string, to?: string): boolean {
  const timestamp = invoiceDate(value);
  if (timestamp === undefined) return false;
  const start = invoiceDate(from);
  const end = invoiceDate(to, true);
  return (start === undefined || timestamp >= start) && (end === undefined || timestamp <= end);
}

function parseUserMap(value: string | undefined): UserMapEntry[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter(isRecord).map((item) => ({ cliente: text(item.cliente), sheetName: text(item.sheetName), accountNames: Array.isArray(item.accountNames) ? item.accountNames.map(text) : [] })) : [];
  } catch {
    throw new Error('USER_MAP_JSON no contiene JSON válido.');
  }
}

function findClient(accountName: string, userMap: UserMapEntry[]): string | undefined {
  const normalized = accountName.replace(/\s+/g, ' ').trim().toUpperCase();
  return userMap.find((entry) => (entry.accountNames ?? []).some((candidate) => candidate.replace(/\s+/g, ' ').trim().toUpperCase() === normalized))?.cliente || undefined;
}

function rowAmount(row: unknown): number {
  if (!isRecord(row)) return number(row);
  return firstNumber(row.totalAmount, row.amount, row.feeAmount, row.value, row.total);
}

function sumRows(value: unknown): number {
  return Array.isArray(value) ? value.reduce((sum, row) => sum + rowAmount(row), 0) : 0;
}

function asRecord(value: unknown): JsonRecord {
  return isRecord(value) ? value : {};
}

function mapInvoice(summary: JsonRecord, detail: JsonRecord, userMap: UserMapEntry[]): HgSyncRecord {
  const account = asRecord(detail.account);
  const accountName = text(account.name) || text(summary.accountName) || 'Sin cuenta';
  const invoiceId = text(detail.id) || text(summary.id);
  const periodStart = text(detail.periodStart) || text(summary.periodStart);
  const periodEnd = text(detail.periodEnd) || text(summary.periodEnd);
  const transferredAmount = number(detail.platformTxAmountTotal);
  const volume = firstNumber(detail.accountTxAmountTotal, detail.totalTransactionsAmount);
  const withdrawalAmount = Math.max(0, volume - transferredAmount);
  const walletFee = sumRows(detail.platformFeeRows);
  const platformFee = sumRows(detail.accountFeeRows);
  const globalFee = walletFee + platformFee;
  const client = findClient(accountName, userMap);

  return {
    id: `invoice:${invoiceId}`,
    invoiceId,
    occurredAt: text(detail.issuedAt) || text(summary.issuedAt) || periodEnd || periodStart,
    account: accountName,
    counterparty: client || '',
    client,
    direction: 'IN',
    type: 'TRANSACTION',
    amount: volume,
    platformFee,
    networkFee: walletFee,
    globalFee,
    reference: invoiceId,
    status: text(detail.status) || text(summary.status) || 'issued',
    source: 'api',
    periodStart,
    periodEnd,
    transferredAmount,
    withdrawalAmount,
    volume,
    effectiveFeeRate: volume > 0 ? globalFee / volume : 0,
  };
}

export class HgClient {
  private readonly baseUrl: string;
  private readonly token: string;

  constructor(options: Pick<HgSyncOptions, 'baseUrl' | 'token'> = {}) {
    this.baseUrl = (options.baseUrl || process.env.HG_API_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.token = options.token || process.env.HG_TOKEN || process.env.HG_API_TOKEN || '';
  }

  get configured(): boolean {
    return Boolean(this.token);
  }

  async call(endpoint: string, input: JsonRecord): Promise<unknown> {
    if (!this.token) throw new Error('Falta configurar HG_TOKEN en el servidor.');
    const batchInput = JSON.stringify({ 0: { json: input } });
    const url = `${this.baseUrl}/${endpoint}?batch=1&input=${encodeURIComponent(batchInput)}`;
    let lastError = 'No se pudo consultar HG Cash.';

    for (let attempt = 0; attempt <= RETRIES; attempt += 1) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      try {
        const response = await fetch(url, { headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/json' }, signal: controller.signal });
        const body = await response.text();
        let payload: unknown = body;
        try { payload = JSON.parse(body) as unknown; } catch { /* HG may return plain text on errors. */ }
        if (response.ok) {
          const providerError = errorFrom(payload);
          if (providerError) throw new Error(`HG Cash respondió un error: ${providerError}`);
          return payload;
        }
        const providerError = errorFrom(payload);
        lastError = `HG Cash respondió ${response.status}${providerError ? `: ${providerError}` : '.'}`;
        if (!RETRYABLE_STATUS.has(response.status) || attempt === RETRIES) throw new Error(lastError);
      } catch (error) {
        lastError = error instanceof Error && error.name === 'AbortError' ? 'HG Cash agotó el tiempo de espera.' : error instanceof Error ? error.message : lastError;
        if (attempt === RETRIES) throw new Error(lastError);
      } finally {
        clearTimeout(timeout);
      }
      await new Promise((resolve) => setTimeout(resolve, (attempt + 1) * 1500));
    }
    throw new Error(lastError);
  }

  async callBatch(endpoint: string, inputs: JsonRecord[]): Promise<unknown[]> {
    if (!this.token) throw new Error('Falta configurar HG_TOKEN en el servidor.');
    const batchInput = JSON.stringify(Object.fromEntries(inputs.map((input, index) => [String(index), { json: input }])));
    const url = `${this.baseUrl}/${endpoint}?batch=1&input=${encodeURIComponent(batchInput)}`;
    let lastError = 'No se pudo consultar HG Cash.';
    for (let attempt = 0; attempt <= RETRIES; attempt += 1) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      try {
        const response = await fetch(url, { headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/json' }, signal: controller.signal });
        const body = await response.text();
        let payload: unknown = body;
        try { payload = JSON.parse(body) as unknown; } catch { /* HG may return plain text on errors. */ }
        if (response.ok) {
          const providerError = errorFrom(payload);
          if (providerError) throw new Error(`HG Cash respondió un error: ${providerError}`);
          return Array.isArray(payload) ? payload : [];
        }
        const providerError = errorFrom(payload);
        lastError = `HG Cash respondió ${response.status}${providerError ? `: ${providerError}` : '.'}`;
        if (!RETRYABLE_STATUS.has(response.status) || attempt === RETRIES) throw new Error(lastError);
      } catch (error) {
        lastError = error instanceof Error && error.name === 'AbortError' ? 'HG Cash agotó el tiempo de espera.' : error instanceof Error ? error.message : lastError;
        if (attempt === RETRIES) throw new Error(lastError);
      } finally {
        clearTimeout(timeout);
      }
      await new Promise((resolve) => setTimeout(resolve, (attempt + 1) * 1500));
    }
    throw new Error(lastError);
  }

  async listInvoices(from?: string, to?: string): Promise<JsonRecord[]> {
    const invoices: JsonRecord[] = [];
    for (let page = 1; page <= 10_000; page += 1) {
      const batch = listFrom(await this.call('invoices.listMyInvoices', { page, limit: PAGE_LIMIT }));
      invoices.push(...batch.filter((invoice) => inRange(invoice.periodStart, from, to)));
      if (batch.length < PAGE_LIMIT) break;
    }
    return invoices;
  }

  async getInvoiceDetail(id: string): Promise<JsonRecord> {
    return asRecord(unwrap(await this.call('invoices.getInvoiceDetail', { id })));
  }

  async getInvoiceDetails(ids: string[]): Promise<JsonRecord[]> {
    const payloads = await this.callBatch('invoices.getInvoiceDetail', ids.map((id) => ({ id })));
    return payloads.map((payload) => asRecord(unwrap(payload)));
  }
}

export async function syncHgInvoices(options: HgSyncOptions = {}): Promise<HgSyncRecord[]> {
  const client = new HgClient(options);
  const userMap = options.userMap ?? parseUserMap(process.env.USER_MAP_JSON);
  const summaries = await client.listInvoices(options.from, options.to);
  const records: HgSyncRecord[] = [];
  for (let start = 0; start < summaries.length; start += DETAIL_BATCH_SIZE) {
    const batch = summaries.slice(start, start + DETAIL_BATCH_SIZE);
    const ids = batch.map((summary) => text(summary.id)).filter(Boolean);
    const details = await client.getInvoiceDetails(ids);
    batch.forEach((summary, index) => {
      const id = text(summary.id);
      if (id && details[index]) records.push(mapInvoice(summary, details[index], userMap));
    });
  }
  return records;
}
