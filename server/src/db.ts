import { Pool, type QueryResultRow } from 'pg';

export interface DatabaseConfig {
  walletRate: number;
  capRates: { IN: number; OUT: number };
  contractedRates: { TRANSACTION: number; OUTBOUND: number; C2C_INTERCOMPANY: number };
  accountRates: Record<string, Partial<Record<'TRANSACTION' | 'OUTBOUND' | 'C2C_INTERCOMPANY', number>>>;
  teams: DatabaseTeam[];
}

export interface DatabaseTeam {
  id: string;
  sourceKey: string;
  name: string;
  accountNames: string[];
}

export interface DatabaseTransfer {
  id: string;
  sourceKey?: string;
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
  source: string;
  invoiceId?: string;
  periodStart?: string;
  periodEnd?: string;
  transferredAmount?: number;
  withdrawalAmount?: number;
  volume?: number;
  effectiveFeeRate?: number;
  raw?: Record<string, unknown>;
}

export interface DatabaseSyncCheckpoint {
  from: string;
  to: string;
  cursor: string;
  page: number;
  updatedAt: string;
  mode?: 'auto' | 'manual';
}

export interface DatabaseSyncState {
  hasTransfers: boolean;
  latestRecordDate?: string;
  syncCheckpoint?: DatabaseSyncCheckpoint;
  status: 'sin_sincronizar' | 'sincronizando' | 'pausado' | 'completo' | 'error';
  page: number;
  error?: string;
  autoFrontierId?: string;
}

export interface DatabaseMutation {
  sourceKey?: string;
  transfers?: DatabaseTransfer[];
  config?: DatabaseConfig;
  // Undefined preserves the checkpoint; null explicitly clears it.
  syncCheckpoint?: DatabaseSyncCheckpoint | null;
  syncStatus?: DatabaseSyncState['status'];
  syncError?: string | null;
  syncPage?: number;
  autoFrontierId?: string;
}

let pool: Pool | null = null;
let schemaPromise: Promise<void> | undefined;

export function isDatabaseConfigured(): boolean {
  return Boolean(process.env.DATABASE_URL?.trim());
}

function getPool(): Pool {
  if (!isDatabaseConfigured()) throw new Error('La base de datos no está configurada.');
  if (!pool) {
    pool = new Pool({ connectionString: process.env.DATABASE_URL!.trim(), max: 5, connectionTimeoutMillis: 60_000 });
  }
  return pool;
}

function asNumber(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

async function ensureConcurrentIndex(database: Pool, name: string, definition: string): Promise<void> {
  const state = await database.query<{ indisvalid: boolean }>('SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass($1)', [name]);
  // An interrupted concurrent build leaves an invalid index; retry it safely.
  if (state.rows[0] && !state.rows[0].indisvalid) await database.query(`DROP INDEX CONCURRENTLY ${name}`);
  await database.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ON transfers ${definition}`);
}

async function ensureSchema(): Promise<void> {
  const database = getPool();
  if (!schemaPromise) {
    schemaPromise = (async () => {
    await database.query(`
      CREATE TABLE IF NOT EXISTS audit_config (
        id TEXT PRIMARY KEY,
        wallet_rate NUMERIC NOT NULL,
        cap_in NUMERIC NOT NULL,
        cap_out NUMERIC NOT NULL,
        contracted_transaction NUMERIC NOT NULL,
        contracted_outbound NUMERIC NOT NULL,
        contracted_c2c NUMERIC NOT NULL,
        account_rates JSONB NOT NULL DEFAULT '{}'::jsonb,
        teams JSONB NOT NULL DEFAULT '[]'::jsonb,
        sync_state JSONB NOT NULL DEFAULT '{}'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE audit_config ADD COLUMN IF NOT EXISTS sync_state JSONB NOT NULL DEFAULT '{}'::jsonb;
      ALTER TABLE audit_config ADD COLUMN IF NOT EXISTS teams JSONB NOT NULL DEFAULT '[]'::jsonb;
      CREATE TABLE IF NOT EXISTS transfers (
        id TEXT PRIMARY KEY,
        occurred_at TIMESTAMPTZ NOT NULL,
        account TEXT NOT NULL,
        counterparty TEXT NOT NULL DEFAULT '',
        client TEXT,
        direction TEXT NOT NULL CHECK (direction IN ('IN', 'OUT')),
        type TEXT NOT NULL CHECK (type IN ('TRANSACTION', 'OUTBOUND', 'C2C_INTERCOMPANY')),
        amount NUMERIC NOT NULL,
        platform_fee NUMERIC NOT NULL,
        network_fee NUMERIC NOT NULL,
        global_fee NUMERIC NOT NULL,
        reference TEXT NOT NULL,
        status TEXT NOT NULL,
        source TEXT NOT NULL,
        invoice_id TEXT,
        period_start TEXT,
        period_end TEXT,
        transferred_amount NUMERIC,
        withdrawal_amount NUMERIC,
        volume NUMERIC,
        effective_fee_rate NUMERIC,
        raw JSONB,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS transfers_occurred_at_idx ON transfers (occurred_at DESC);
      CREATE INDEX IF NOT EXISTS transfers_account_idx ON transfers (account);
      CREATE INDEX IF NOT EXISTS transfers_reference_idx ON transfers (reference);
    `);
    const primaryKey = await database.query<{ columns: string[] }>(`SELECT array_agg(a.attname ORDER BY u.ordinality)::text[] AS columns
      FROM pg_constraint c
      JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS u(attnum, ordinality) ON TRUE
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum
      WHERE c.conrelid = 'transfers'::regclass AND c.contype = 'p'`);
    const columns = primaryKey.rows[0]?.columns;
    const oldKey = JSON.stringify(columns) === JSON.stringify(['id']);
    if (!oldKey && JSON.stringify(columns) !== JSON.stringify(['source_key', 'id'])) throw new Error(`Clave primaria de transfers inesperada: ${JSON.stringify(columns)}`);
    if (oldKey) {
      const references = await database.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM pg_constraint WHERE contype = 'f' AND confrelid = 'transfers'::regclass");
      if (Number(references.rows[0]?.count) > 0) throw new Error('La clave primaria de transfers tiene referencias externas; revisá esas restricciones antes de migrar.');
    }
    // Existing rows belong to Martín. PostgreSQL adds a constant default without
    // rewriting the millions of existing rows.
    await database.query("ALTER TABLE transfers ADD COLUMN IF NOT EXISTS source_key TEXT NOT NULL DEFAULT 'martin'");
    await database.query(`CREATE TABLE IF NOT EXISTS viewer_sync_state (
      source_key TEXT PRIMARY KEY,
      checkpoint JSONB NOT NULL DEFAULT '{}'::jsonb,
      status TEXT NOT NULL DEFAULT 'sin_sincronizar',
      page INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      auto_frontier_id TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await database.query('ALTER TABLE viewer_sync_state ADD COLUMN IF NOT EXISTS auto_frontier_id TEXT');
    await database.query(`INSERT INTO viewer_sync_state (source_key, checkpoint, status, page)
      SELECT 'martin', sync_state,
        CASE WHEN sync_state ? 'cursor' THEN 'pausado' ELSE 'completo' END,
        CASE WHEN (sync_state->>'page') ~ '^[0-9]+$' THEN (sync_state->>'page')::integer ELSE 0 END
      FROM audit_config WHERE id = 'default'
      ON CONFLICT (source_key) DO NOTHING`);
    if (oldKey) {
      // Build the replacement key without holding a table lock for the index scan.
      const state = await database.query<{ indisvalid: boolean }>('SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass($1)', ['transfers_source_id_uidx']);
      if (state.rows[0] && !state.rows[0].indisvalid) await database.query('DROP INDEX CONCURRENTLY transfers_source_id_uidx');
      await database.query('CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS transfers_source_id_uidx ON transfers (source_key, id)');
    }
    await database.query(`DO $$ DECLARE old_key TEXT; key_columns TEXT[]; BEGIN
      SELECT c.conname, array_agg(a.attname ORDER BY u.ordinality)
        INTO old_key, key_columns
      FROM pg_constraint c
      JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS u(attnum, ordinality) ON TRUE
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum
      WHERE c.conrelid = 'transfers'::regclass AND c.contype = 'p'
      GROUP BY c.conname;
      IF key_columns = ARRAY['id']::TEXT[] THEN
        EXECUTE format('ALTER TABLE transfers DROP CONSTRAINT %I', old_key);
        ALTER TABLE transfers ADD CONSTRAINT transfers_pkey PRIMARY KEY USING INDEX transfers_source_id_uidx;
      ELSIF key_columns IS DISTINCT FROM ARRAY['source_key', 'id']::TEXT[] THEN
        RAISE EXCEPTION 'Unexpected transfers primary key: %', key_columns;
      END IF;
    END $$`);
    await ensureConcurrentIndex(database, 'transfers_source_occurred_idx', '(source_key, occurred_at DESC)');
    await ensureConcurrentIndex(database, 'transfers_source_account_idx', '(source_key, account)');
    await ensureConcurrentIndex(database, 'transfers_source_period_start_idx', '(source_key, period_start) WHERE period_start IS NOT NULL');
    })().catch((error) => { schemaPromise = undefined; throw error; });
  }
  await schemaPromise;
}

function rowToTransfer(row: QueryResultRow): DatabaseTransfer {
  return {
    id: String(row.id),
    sourceKey: String(row.source_key ?? 'martin'),
    occurredAt: new Date(row.occurred_at).toISOString(),
    account: String(row.account),
    counterparty: String(row.counterparty ?? ''),
    client: row.client ?? undefined,
    direction: row.direction,
    type: row.type,
    amount: asNumber(row.amount),
    platformFee: asNumber(row.platform_fee),
    networkFee: asNumber(row.network_fee),
    globalFee: asNumber(row.global_fee),
    reference: String(row.reference),
    status: String(row.status),
    source: String(row.source),
    invoiceId: row.invoice_id ?? undefined,
    periodStart: row.period_start ?? undefined,
    periodEnd: row.period_end ?? undefined,
    transferredAmount: row.transferred_amount === null ? undefined : asNumber(row.transferred_amount),
    withdrawalAmount: row.withdrawal_amount === null ? undefined : asNumber(row.withdrawal_amount),
    volume: row.volume === null ? undefined : asNumber(row.volume),
    effectiveFeeRate: row.effective_fee_rate === null ? undefined : asNumber(row.effective_fee_rate),
    raw: row.raw ?? undefined,
  };
}

export async function readDatabaseStore(defaultConfig: DatabaseConfig): Promise<{ config: DatabaseConfig; transfers: DatabaseTransfer[]; syncCheckpoint?: DatabaseSyncCheckpoint }> {
  const database = getPool();
  await ensureSchema();
  const [configResult, transferResult] = await Promise.all([
    database.query('SELECT * FROM audit_config WHERE id = $1', ['default']),
    database.query('SELECT * FROM transfers ORDER BY occurred_at DESC'),
  ]);
  const row = configResult.rows[0];
  const config = row ? {
    walletRate: asNumber(row.wallet_rate),
    capRates: { IN: asNumber(row.cap_in), OUT: asNumber(row.cap_out) },
    contractedRates: { TRANSACTION: asNumber(row.contracted_transaction), OUTBOUND: asNumber(row.contracted_outbound), C2C_INTERCOMPANY: asNumber(row.contracted_c2c) },
    accountRates: row.account_rates ?? {},
    teams: Array.isArray(row.teams) ? row.teams : [],
  } : defaultConfig;
  const checkpoint = row?.sync_state;
  const syncCheckpoint = checkpoint && typeof checkpoint === 'object' && typeof checkpoint.cursor === 'string' && typeof checkpoint.from === 'string' && typeof checkpoint.to === 'string' && typeof checkpoint.page === 'number' && typeof checkpoint.updatedAt === 'string' ? checkpoint as DatabaseSyncCheckpoint : undefined;
  return { config, transfers: transferResult.rows.map(rowToTransfer), syncCheckpoint };
}

export async function readDatabaseConfig(defaultConfig: DatabaseConfig): Promise<DatabaseConfig> {
  const database = getPool();
  await ensureSchema();
  const result = await database.query('SELECT * FROM audit_config WHERE id = $1', ['default']);
  const row = result.rows[0];
  return row ? {
    walletRate: asNumber(row.wallet_rate),
    capRates: { IN: asNumber(row.cap_in), OUT: asNumber(row.cap_out) },
    contractedRates: { TRANSACTION: asNumber(row.contracted_transaction), OUTBOUND: asNumber(row.contracted_outbound), C2C_INTERCOMPANY: asNumber(row.contracted_c2c) },
    accountRates: row.account_rates ?? {},
    teams: Array.isArray(row.teams) ? row.teams : [],
  } : defaultConfig;
}

export interface DatabaseTransferQuery {
  sourceKey: string;
  from?: string;
  to?: string;
  query?: string;
  onlyDeviation?: boolean;
  capRates: { IN: number; OUT: number };
}

export interface DatabaseAuditAccountSummary {
  account: string;
  count: number;
  inbound: number;
  outbound: number;
  charged: number;
  expected: number;
  deviation: number;
}

export interface DatabaseAuditSummary {
  count: number;
  inbound: number;
  outbound: number;
  net: number;
  charged: number;
  expected: number;
  deviation: number;
  accountCount: number;
  clientCount: number;
  accounts: DatabaseAuditAccountSummary[];
}

export interface DatabaseBillingDay {
  date: string;
  amount: number;
  walletFee: number;
  platformFee: number;
  globalFee: number;
  count: number;
}

export interface DatabaseWeeklyClosureRow {
  client?: string;
  account: string;
  transferAmount: number;
}

function buildTransferWhere(query: DatabaseTransferQuery): { where: string; values: unknown[]; parameter: (value: unknown) => string } {
  const clauses: string[] = [];
  const values: unknown[] = [];
  const parameter = (value: unknown): string => { values.push(value); return `$${values.length}`; };
  clauses.push(`t.source_key = ${parameter(query.sourceKey)}`);
  // The live ledger is filtered by transaction time. These range predicates can
  // use transfers_occurred_at_idx, unlike casting every row to date/text.
  if (query.from) clauses.push(`t.occurred_at >= (${parameter(query.from)}::text || 'T00:00:00Z')::timestamptz`);
  if (query.to) clauses.push(`t.occurred_at < (((${parameter(query.to)}::text)::date + 1)::text || 'T00:00:00Z')::timestamptz`);
  if (query.query) clauses.push(`concat_ws(' ', t.account, t.counterparty, COALESCE(t.client, ''), t.id, t.reference) ILIKE ${parameter(`%${query.query}%`)}`);
  if (query.onlyDeviation) {
    const capIn = parameter(query.capRates.IN);
    const capOut = parameter(query.capRates.OUT);
    clauses.push(`ABS((t.amount * CASE t.direction WHEN 'IN' THEN ${capIn}::numeric ELSE ${capOut}::numeric END) - t.global_fee) > 0.01`);
  }
  return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', values, parameter };
}

/** Bounded audit reads: the UI must never deserialize the complete ledger. */
export async function readDatabaseTransfers(query: DatabaseTransferQuery, limit = 5_000): Promise<DatabaseTransfer[]> {
  const database = getPool();
  await ensureSchema();
  const { where, values } = buildTransferWhere(query);
  values.push(limit);
  const result = await database.query(`
    SELECT source_key, id, occurred_at, account, counterparty, client, direction, type, amount,
      platform_fee, network_fee, global_fee, reference, status, source, invoice_id,
      period_start, period_end, transferred_amount, withdrawal_amount, volume, effective_fee_rate
    FROM transfers t ${where} ORDER BY t.occurred_at DESC LIMIT $${values.length}
  `, values);
  return result.rows.map(rowToTransfer);
}

/** SQL aggregation covers every matching movement while the detail table stays paginated. */
export async function readDatabaseAuditSummary(query: DatabaseTransferQuery): Promise<DatabaseAuditSummary> {
  const database = getPool();
  await ensureSchema();
  const filter = buildTransferWhere(query);
  const capIn = filter.parameter(query.capRates.IN);
  const capOut = filter.parameter(query.capRates.OUT);
  const inbound = "COALESCE(t.transferred_amount, CASE WHEN t.direction = 'IN' THEN t.amount ELSE 0 END)";
  const outbound = "COALESCE(t.withdrawal_amount, CASE WHEN t.direction = 'OUT' THEN t.amount ELSE 0 END)";
  const expected = `t.amount * CASE t.direction WHEN 'IN' THEN ${capIn}::numeric ELSE ${capOut}::numeric END`;
  const result = await database.query(`
    SELECT t.account, GROUPING(t.account) AS total_row, COUNT(*)::text AS count,
      COALESCE(SUM(${inbound}), 0)::text AS inbound,
      COALESCE(SUM(${outbound}), 0)::text AS outbound,
      COALESCE(SUM(t.global_fee), 0)::text AS charged,
      COALESCE(SUM(${expected}), 0)::text AS expected,
      COUNT(DISTINCT t.account)::text AS account_count,
      COUNT(DISTINCT COALESCE(NULLIF(t.client, ''), NULLIF(t.counterparty, ''), t.account))::text AS client_count
    FROM transfers t ${filter.where}
    GROUP BY GROUPING SETS ((t.account), ())
    ORDER BY GROUPING(t.account) DESC, (SUM(${expected}) - SUM(t.global_fee)) ASC
  `, filter.values);
  const row = result.rows.find((item) => Number(item.total_row) === 1) ?? {};
  const inboundTotal = asNumber(row.inbound);
  const outboundTotal = asNumber(row.outbound);
  const expectedTotal = asNumber(row.expected);
  const chargedTotal = asNumber(row.charged);
  return {
    count: asNumber(row.count), inbound: inboundTotal, outbound: outboundTotal, net: inboundTotal - outboundTotal,
    charged: chargedTotal, expected: expectedTotal, deviation: expectedTotal - chargedTotal,
    accountCount: asNumber(row.account_count), clientCount: asNumber(row.client_count),
    accounts: result.rows.filter((item) => Number(item.total_row) === 0).map((account) => {
      const expected = asNumber(account.expected);
      const charged = asNumber(account.charged);
      return { account: String(account.account), count: asNumber(account.count), inbound: asNumber(account.inbound), outbound: asNumber(account.outbound), charged, expected, deviation: expected - charged };
    }),
  };
}

/** Daily inbound volume and fees for one HG viewer. */
export async function readDatabaseViewerBilling(sourceKey: string, from: string, to: string): Promise<DatabaseBillingDay[]> {
  const database = getPool();
  await ensureSchema();
  const result = await database.query(`
    SELECT (t.occurred_at AT TIME ZONE 'UTC')::date::text AS date,
      COALESCE(SUM(COALESCE(t.transferred_amount, t.amount)), 0)::text AS amount,
      COALESCE(SUM(t.network_fee), 0)::text AS wallet_fee,
      COALESCE(SUM(t.platform_fee), 0)::text AS platform_fee,
      COALESCE(SUM(t.global_fee), 0)::text AS global_fee,
      COUNT(*)::text AS count
    FROM transfers t
    WHERE t.source_key = $1 AND t.direction = 'IN'
      AND t.occurred_at >= ($2 || 'T00:00:00Z')::timestamptz
      AND t.occurred_at < (($3::date + 1)::text || 'T00:00:00Z')::timestamptz
    GROUP BY (t.occurred_at AT TIME ZONE 'UTC')::date
    ORDER BY (t.occurred_at AT TIME ZONE 'UTC')::date
  `, [sourceKey, from, to]);
  return result.rows.map((row) => ({
    date: String(row.date), amount: asNumber(row.amount), walletFee: asNumber(row.wallet_fee),
    platformFee: asNumber(row.platform_fee), globalFee: asNumber(row.global_fee), count: asNumber(row.count),
  }));
}

/** Weekly Friday-through-Thursday inbound totals, grouped before leaving PostgreSQL. */
export async function readDatabaseWeeklyClosureRows(sourceKey: string, from: string, to: string): Promise<DatabaseWeeklyClosureRow[]> {
  const database = getPool();
  await ensureSchema();
  const result = await database.query(`
    WITH weekly AS MATERIALIZED (
      SELECT t.id, t.client, t.account, t.transferred_amount, t.direction, t.amount,
        SUBSTRING(t.period_start FROM 1 FOR 10)::date AS closing_date
      FROM transfers t
      WHERE t.source_key = $1
        AND t.period_start ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'
        AND t.period_start >= $2
        AND t.period_start < (($3::date + 1)::text)
      UNION ALL
      SELECT t.id, t.client, t.account, t.transferred_amount, t.direction, t.amount,
        (t.occurred_at AT TIME ZONE 'America/Argentina/Buenos_Aires')::date AS closing_date
      FROM transfers t
      WHERE t.source_key = $1
        AND COALESCE(t.period_start, '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'
        AND t.occurred_at >= ($2::date::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires')
        AND t.occurred_at < ((($3::date + 1)::timestamp) AT TIME ZONE 'America/Argentina/Buenos_Aires')
    ), detailed_days AS MATERIALIZED (
      SELECT DISTINCT account, closing_date
      FROM weekly
      WHERE id NOT LIKE 'invoice:%'
    )
    SELECT NULLIF(w.client, '') AS client, w.account,
      COALESCE(SUM(COALESCE(w.transferred_amount, CASE WHEN w.direction = 'IN' THEN w.amount ELSE 0 END)), 0)::text AS transfer_amount
    FROM weekly w
    LEFT JOIN detailed_days detail ON detail.account = w.account AND detail.closing_date = w.closing_date
    WHERE w.id NOT LIKE 'invoice:%' OR detail.account IS NULL
    GROUP BY NULLIF(w.client, ''), w.account
    HAVING SUM(COALESCE(w.transferred_amount, CASE WHEN w.direction = 'IN' THEN w.amount ELSE 0 END)) > 0
    ORDER BY NULLIF(w.client, ''), w.account
  `, [sourceKey, from, to]);
  return result.rows.map((row) => ({ client: row.client ? String(row.client) : undefined, account: String(row.account), transferAmount: asNumber(row.transfer_amount) }));
}

export async function readDatabaseAccounts(sourceKey: string): Promise<string[]> {
  const database = getPool();
  await ensureSchema();
  const result = await database.query<{ account: string }>('SELECT DISTINCT account FROM transfers WHERE source_key = $1 AND account <> \'\' ORDER BY account', [sourceKey]);
  return result.rows.map((row) => String(row.account));
}

function parseSyncCheckpoint(value: unknown): DatabaseSyncCheckpoint | undefined {
  return value && typeof value === 'object' && typeof (value as Record<string, unknown>).cursor === 'string'
    && typeof (value as Record<string, unknown>).from === 'string' && typeof (value as Record<string, unknown>).to === 'string'
    && typeof (value as Record<string, unknown>).page === 'number' && typeof (value as Record<string, unknown>).updatedAt === 'string'
    ? value as DatabaseSyncCheckpoint
    : undefined;
}

/** Minimal bootstrap state. This deliberately avoids scanning the transfer ledger. */
export async function readDatabaseBootstrapState(): Promise<Pick<DatabaseSyncState, 'hasTransfers' | 'syncCheckpoint'>> {
  const database = getPool();
  await ensureSchema();
  const [configResult, presenceResult] = await Promise.all([
    database.query('SELECT sync_state FROM audit_config WHERE id = $1', ['default']),
    database.query<{ has_transfers: boolean }>('SELECT EXISTS (SELECT 1 FROM transfers LIMIT 1) AS has_transfers'),
  ]);
  return {
    hasTransfers: Boolean(presenceResult.rows[0]?.has_transfers),
    syncCheckpoint: parseSyncCheckpoint(configResult.rows[0]?.sync_state),
  };
}

/** Sync metadata uses the occurred_at index and never aggregates the complete ledger. */
export async function readDatabaseSyncState(sourceKey: string): Promise<DatabaseSyncState> {
  const database = getPool();
  await ensureSchema();
  const [syncResult, latestResult] = await Promise.all([
    database.query('SELECT checkpoint, status, page, error, auto_frontier_id FROM viewer_sync_state WHERE source_key = $1', [sourceKey]),
    database.query<{ latest_record_date: string | null }>(`
      SELECT ((occurred_at AT TIME ZONE 'America/Argentina/Buenos_Aires')::date)::text AS latest_record_date
      FROM transfers WHERE source_key = $1
      ORDER BY occurred_at DESC
      LIMIT 1
    `, [sourceKey]),
  ]);
  const state = syncResult.rows[0];
  return {
    hasTransfers: Boolean(latestResult.rows[0]),
    latestRecordDate: latestResult.rows[0]?.latest_record_date ?? undefined,
    syncCheckpoint: parseSyncCheckpoint(state?.checkpoint),
    status: state?.status ?? 'sin_sincronizar',
    page: Number(state?.page ?? 0),
    error: state?.error ?? undefined,
    autoFrontierId: state?.auto_frontier_id ?? undefined,
  };
}

export async function writeDatabaseMutation(mutation: DatabaseMutation, defaultConfig: DatabaseConfig): Promise<{ inserted: number }> {
  const database = getPool();
  await ensureSchema();
  const client = await database.connect();
  const sourceKey = mutation.sourceKey ?? 'martin';
  const transfers = [...new Map((mutation.transfers ?? []).map(transfer => [`${transfer.sourceKey ?? 'martin'}:${transfer.id}`, transfer])).values()];
  let inserted = 0;
  try {
    await client.query('BEGIN');
    // This row is also the writer lock, including when there is no configuration change.
    // Initializing it must never overwrite a previously saved configuration.
    await client.query(`
      INSERT INTO audit_config (id, wallet_rate, cap_in, cap_out, contracted_transaction, contracted_outbound, contracted_c2c, account_rates, teams)
      VALUES ('default', $1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (id) DO NOTHING
    `, [defaultConfig.walletRate, defaultConfig.capRates.IN, defaultConfig.capRates.OUT, defaultConfig.contractedRates.TRANSACTION, defaultConfig.contractedRates.OUTBOUND, defaultConfig.contractedRates.C2C_INTERCOMPANY, defaultConfig.accountRates, JSON.stringify(defaultConfig.teams)]);
    await client.query("SELECT id FROM audit_config WHERE id = 'default' FOR UPDATE");

    for (let offset = 0; offset < transfers.length; offset += 500) {
      const batch = transfers.slice(offset, offset + 500).map(transfer => ({
        source_key: transfer.sourceKey ?? 'martin',
        id: transfer.id,
        occurred_at: transfer.occurredAt,
        account: transfer.account,
        counterparty: transfer.counterparty,
        client: transfer.client ?? null,
        direction: transfer.direction,
        type: transfer.type,
        amount: transfer.amount,
        platform_fee: transfer.platformFee,
        network_fee: transfer.networkFee,
        global_fee: transfer.globalFee,
        reference: transfer.reference,
        status: transfer.status,
        source: transfer.source,
        invoice_id: transfer.invoiceId ?? null,
        period_start: transfer.periodStart ?? null,
        period_end: transfer.periodEnd ?? null,
        transferred_amount: transfer.transferredAmount ?? null,
        withdrawal_amount: transfer.withdrawalAmount ?? null,
        volume: transfer.volume ?? null,
        effective_fee_rate: transfer.effectiveFeeRate ?? null,
        raw: transfer.raw ?? null,
      }));
      // The count and upsert share one statement snapshot. The writer lock keeps
      // another application write from inserting these IDs between the two.
      const result = await client.query<{ inserted: string }>(`
        WITH incoming AS (
          SELECT * FROM jsonb_to_recordset($1::jsonb) AS input(
            source_key TEXT, id TEXT, occurred_at TIMESTAMPTZ, account TEXT, counterparty TEXT, client TEXT,
            direction TEXT, type TEXT, amount NUMERIC, platform_fee NUMERIC, network_fee NUMERIC,
            global_fee NUMERIC, reference TEXT, status TEXT, source TEXT, invoice_id TEXT,
            period_start TEXT, period_end TEXT, transferred_amount NUMERIC, withdrawal_amount NUMERIC,
            volume NUMERIC, effective_fee_rate NUMERIC, raw JSONB
          )
        ), existing AS (
          SELECT COUNT(*) AS count FROM transfers JOIN incoming USING (source_key, id)
        ), upserted AS (
          INSERT INTO transfers (source_key, id, occurred_at, account, counterparty, client, direction, type, amount, platform_fee, network_fee, global_fee, reference, status, source, invoice_id, period_start, period_end, transferred_amount, withdrawal_amount, volume, effective_fee_rate, raw)
          SELECT source_key, id, occurred_at, account, counterparty, client, direction, type, amount, platform_fee, network_fee, global_fee, reference, status, source, invoice_id, period_start, period_end, transferred_amount, withdrawal_amount, volume, effective_fee_rate, raw FROM incoming
          ON CONFLICT (source_key, id) DO UPDATE SET occurred_at = EXCLUDED.occurred_at, account = EXCLUDED.account, counterparty = EXCLUDED.counterparty,
            client = EXCLUDED.client, direction = EXCLUDED.direction, type = EXCLUDED.type, amount = EXCLUDED.amount,
            platform_fee = EXCLUDED.platform_fee, network_fee = EXCLUDED.network_fee, global_fee = EXCLUDED.global_fee,
            reference = EXCLUDED.reference, status = EXCLUDED.status, source = EXCLUDED.source, invoice_id = EXCLUDED.invoice_id,
            period_start = EXCLUDED.period_start, period_end = EXCLUDED.period_end, transferred_amount = EXCLUDED.transferred_amount,
            withdrawal_amount = EXCLUDED.withdrawal_amount, volume = EXCLUDED.volume, effective_fee_rate = EXCLUDED.effective_fee_rate,
            raw = EXCLUDED.raw, updated_at = NOW()
          RETURNING id
        )
        SELECT COUNT(*) - (SELECT count FROM existing) AS inserted FROM upserted
      `, [JSON.stringify(batch)]);
      inserted += Number(result.rows[0].inserted);
    }

    if (mutation.config !== undefined) {
      const config = mutation.config;
      await client.query(`
        UPDATE audit_config SET wallet_rate = $1, cap_in = $2, cap_out = $3,
          contracted_transaction = $4, contracted_outbound = $5, contracted_c2c = $6,
          account_rates = $7, teams = $8, updated_at = NOW()
        WHERE id = 'default'
      `, [config.walletRate, config.capRates.IN, config.capRates.OUT, config.contractedRates.TRANSACTION, config.contractedRates.OUTBOUND, config.contractedRates.C2C_INTERCOMPANY, config.accountRates, JSON.stringify(config.teams)]);
    }
    if (mutation.syncCheckpoint !== undefined || mutation.syncStatus !== undefined || mutation.syncPage !== undefined || mutation.syncError !== undefined || mutation.autoFrontierId !== undefined) {
      await client.query('INSERT INTO viewer_sync_state (source_key) VALUES ($1) ON CONFLICT (source_key) DO NOTHING', [sourceKey]);
      await client.query(`UPDATE viewer_sync_state SET
        checkpoint = CASE WHEN $2::boolean THEN $3::jsonb ELSE checkpoint END,
        status = COALESCE($4, status), page = COALESCE($5, page),
        error = CASE WHEN $6::boolean THEN $7 ELSE error END,
        auto_frontier_id = COALESCE($8, auto_frontier_id),
        updated_at = NOW() WHERE source_key = $1`,
        [sourceKey, mutation.syncCheckpoint !== undefined, JSON.stringify(mutation.syncCheckpoint ?? {}), mutation.syncStatus ?? null, mutation.syncPage ?? null, mutation.syncError !== undefined, mutation.syncError ?? null, mutation.autoFrontierId ?? null]);
    }
    await client.query('COMMIT');
    return { inserted };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function writeDatabaseStore(store: { config: DatabaseConfig; transfers: DatabaseTransfer[]; syncCheckpoint?: DatabaseSyncCheckpoint }): Promise<void> {
  await writeDatabaseMutation({
    config: store.config,
    transfers: store.transfers,
    syncCheckpoint: store.syncCheckpoint ?? null,
  }, store.config);
}
