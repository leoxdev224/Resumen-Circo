type JsonRecord = Record<string, unknown>;

export interface HgSyncRecord {
  id: string;
  invoiceId?: string;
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
  raw?: JsonRecord;
}

interface UserMapEntry {
  cliente?: string;
  sheetName?: string;
  accountNames?: string[];
}

interface HgSyncOptions {
  from?: string;
  to?: string;
  cursor?: string;
  startPage?: number;
  stopAtId?: string;
  useCreatedAtForRange?: boolean;
  token?: string;
  baseUrl?: string;
  userMap?: UserMapEntry[];
}

export interface HgSyncPageProgress {
  page: number;
  nextCursor?: string;
  complete: boolean;
  newestTransactionId?: string;
}

const DEFAULT_BASE_URL = 'https://api.hg.cash/trpc/';
// HG currently rejects larger page sizes; use its compatible maximum.
const PAGE_LIMIT = 100;
// Some HG accounts have hundreds of thousands of pages. Keep a finite guard
// against an unexpected provider loop, but never stop a valid long history at
// the former 10,000-page ceiling.
const MAX_TRANSACTION_PAGES = 1_000_000;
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

function direction(value: unknown): 'IN' | 'OUT' {
  return ['OUT', 'OUTBOUND', 'DEBIT', 'SALIDA', 'SALIENTE', 'OUTGOING'].includes(String(value ?? '').toUpperCase()) ? 'OUT' : 'IN';
}

function feeType(value: unknown, flow: 'IN' | 'OUT'): 'TRANSACTION' | 'OUTBOUND' | 'C2C_INTERCOMPANY' {
  const candidate = String(value ?? '').toUpperCase();
  if (candidate === 'C2C' || candidate === 'C2C_INTERCOMPANY') return 'C2C_INTERCOMPANY';
  return candidate === 'OUTBOUND' || flow === 'OUT' ? 'OUTBOUND' : 'TRANSACTION';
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

export function errorFrom(payload: unknown): string {
  const value = unwrap(payload);
  if (!isRecord(value)) return '';
  const message = (input: unknown, depth = 0): string => {
    if (typeof input === 'string') return input.trim();
    if (depth > 5) return '';
    if (Array.isArray(input)) return input.map((item) => message(item, depth + 1)).find(Boolean) ?? '';
    if (!isRecord(input)) return '';
    for (const key of ['message', 'json', 'error', 'errors', 'data']) {
      const found = message(input[key], depth + 1);
      if (found) return found;
    }
    return '';
  };
  return message(value.error ?? value.errors ?? value.message);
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
    raw: { summary, detail },
  };
}

function mapTransaction(item: JsonRecord, userMap: UserMapEntry[]): HgSyncRecord {
  const account = asRecord(item.account);
  const accountName = text(account.name) || 'Sin cuenta';
  const flow = direction(item.direction);
  const amount = Math.abs(number(item.amount));
  const walletFee = Math.abs(number(item.platformFeeAmount));
  const platformFee = Math.abs(number(item.feeAmountAtCreation));
  const globalFee = walletFee + platformFee;
  const client = findClient(accountName, userMap);
  const transactionId = text(item.id) || text(item.externalID);
  const occurredAt = text(item.externalDate) || text(item.createdAt) || new Date().toISOString();
  const type = feeType(text(asRecord(item.transactionType).name) || text(item.feeType), flow);

  return {
    id: `transaction:${transactionId}`,
    invoiceId: undefined,
    occurredAt,
    account: accountName,
    counterparty: flow === 'OUT' ? text(item.toName) : text(item.fromName),
    client,
    direction: flow,
    type,
    amount,
    platformFee,
    networkFee: walletFee,
    globalFee,
    reference: text(item.coelsaCode) || text(item.externalID) || transactionId,
    status: text(asRecord(item.transactionStatus).name) || 'unknown',
    source: 'api',
    transferredAmount: flow === 'IN' ? amount : 0,
    withdrawalAmount: flow === 'OUT' ? amount : 0,
    volume: amount,
    effectiveFeeRate: amount > 0 ? globalFee / amount : 0,
    raw: item,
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
      let retryable = true;
      try {
        const response = await fetch(url, { headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/json' }, signal: controller.signal });
        const body = await response.text();
        let payload: unknown = body;
        try { payload = JSON.parse(body) as unknown; } catch { /* HG may return plain text on errors. */ }
        if (response.ok) {
          const providerError = errorFrom(payload);
          if (providerError) { retryable = false; throw new Error(`HG Cash respondió un error: ${providerError}`); }
          return payload;
        }
        const providerError = errorFrom(payload);
        lastError = `HG Cash respondió ${response.status}${providerError ? `: ${providerError}` : '.'}`;
        retryable = RETRYABLE_STATUS.has(response.status);
        if (!retryable || attempt === RETRIES) throw new Error(lastError);
      } catch (error) {
        lastError = error instanceof Error && error.name === 'AbortError' ? 'HG Cash agotó el tiempo de espera.' : error instanceof Error ? error.message : lastError;
        if (!retryable || attempt === RETRIES) throw new Error(lastError);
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
      let retryable = true;
      try {
        const response = await fetch(url, { headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/json' }, signal: controller.signal });
        const body = await response.text();
        let payload: unknown = body;
        try { payload = JSON.parse(body) as unknown; } catch { /* HG may return plain text on errors. */ }
        if (response.ok) {
          const providerError = errorFrom(payload);
          if (providerError) { retryable = false; throw new Error(`HG Cash respondió un error: ${providerError}`); }
          return Array.isArray(payload) ? payload : [];
        }
        const providerError = errorFrom(payload);
        lastError = `HG Cash respondió ${response.status}${providerError ? `: ${providerError}` : '.'}`;
        retryable = RETRYABLE_STATUS.has(response.status);
        if (!retryable || attempt === RETRIES) throw new Error(lastError);
      } catch (error) {
        lastError = error instanceof Error && error.name === 'AbortError' ? 'HG Cash agotó el tiempo de espera.' : error instanceof Error ? error.message : lastError;
        if (!retryable || attempt === RETRIES) throw new Error(lastError);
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

  async forEachTransactionPage(options: Pick<HgSyncOptions, 'from' | 'to' | 'cursor' | 'startPage' | 'stopAtId' | 'useCreatedAtForRange'>, onPage: (transactions: JsonRecord[], progress: HgSyncPageProgress) => Promise<void>): Promise<number> {
    const { from, to } = options;
    const seenPages = new Set<string>();
    const recentPages: string[] = [];
    let received = 0;
    let cursor = options.cursor ?? '';
    for (let page = options.startPage ?? 1; page <= MAX_TRANSACTION_PAGES; page += 1) {
      const input: JsonRecord = { limit: PAGE_LIMIT };
      if (cursor) input.cursor = cursor;
      const payload = asRecord(unwrap(await this.call('transactions.getAll', input)));
      const batch = Array.isArray(payload.items) ? payload.items.filter(isRecord) : [];
      // A changing cursor is not sufficient proof of pagination: some providers
      // return the same first page with a new cursor. Stop instead of looping for
      // hours and make the integration issue visible to the operator.
      const pageKey = batch.map((transaction) => text(transaction.id) || text(transaction.externalID) || text(transaction.createdAt)).join('|');
      if (pageKey && seenPages.has(pageKey)) throw new Error('HG Cash repitió una página de transacciones. La sincronización se detuvo para evitar un bucle.');
      if (pageKey) {
        seenPages.add(pageKey);
        recentPages.push(pageKey);
        if (recentPages.length > 16) seenPages.delete(recentPages.shift()!);
      }
      const transactionDate = (transaction: JsonRecord): unknown => options.useCreatedAtForRange ? transaction.createdAt || transaction.externalDate : transaction.externalDate || transaction.createdAt;
      const pageDates = batch.map((transaction) => invoiceDate(transactionDate(transaction))).filter((date): date is number => date !== undefined);
      const oldest = pageDates.length ? new Date(Math.min(...pageDates)).toISOString().slice(0, 10) : 'sin fecha';
      const newest = pageDates.length ? new Date(Math.max(...pageDates)).toISOString().slice(0, 10) : 'sin fecha';
      console.info(`[HG sync] Página ${page}: ${batch.length} transacciones (${oldest} a ${newest}).`);
      const matching = batch.filter((transaction) => inRange(transactionDate(transaction), from, to));
      received += matching.length;
      const start = invoiceDate(from);
      // transactions.getAll is ordered from newest to oldest. Once an entire page
      // predates the requested range, later pages cannot contribute any records.
      const reachedStart = start !== undefined && pageDates.length === batch.length && Math.max(...pageDates) < start;
      const reachedFrontier = Boolean(options.stopAtId && batch.some((transaction) => `transaction:${text(transaction.id) || text(transaction.externalID)}` === options.stopAtId));
      const nextCursor = text(payload.nextCursor);
      const complete = reachedStart || reachedFrontier || !nextCursor || nextCursor === cursor || batch.length === 0;
      const first = matching[0];
      const newestTransactionId = page === 1 && first ? `transaction:${text(first.id) || text(first.externalID)}` : undefined;
      await onPage(matching, { page, nextCursor: complete ? undefined : nextCursor, complete, newestTransactionId });
      if (complete) return received;
      cursor = nextCursor;
    }
    throw new Error(`HG Cash superó el límite de ${MAX_TRANSACTION_PAGES.toLocaleString('es-AR')} páginas. Se detuvo para evitar un bucle; el cursor quedó guardado.`);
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

export async function syncHgTransactions(options: HgSyncOptions = {}): Promise<HgSyncRecord[]> {
  const records: HgSyncRecord[] = [];
  await syncHgTransactionPages(options, async (page) => { records.push(...page); });
  return records;
}

export async function syncHgTransactionPages(options: HgSyncOptions = {}, onPage: (records: HgSyncRecord[], progress: HgSyncPageProgress) => Promise<void>): Promise<number> {
  const client = new HgClient(options);
  const userMap = options.userMap ?? parseUserMap(process.env.USER_MAP_JSON);
  return client.forEachTransactionPage(options, async (transactions, progress) => {
    await onPage(transactions.map((transaction) => mapTransaction(transaction, userMap)), progress);
  });
}
