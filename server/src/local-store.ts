import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, truncate } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { DatabaseConfig, DatabaseMutation, DatabaseSyncCheckpoint, DatabaseSyncState, DatabaseTransfer } from './db.js';

export interface LocalStoreSnapshot {
  config: DatabaseConfig;
  transfers: DatabaseTransfer[];
  syncCheckpoint?: DatabaseSyncCheckpoint;
  syncStates: Record<string, DatabaseSyncState>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCheckpoint(value: unknown): value is DatabaseSyncCheckpoint {
  return isObject(value) && typeof value.from === 'string' && typeof value.to === 'string'
    && typeof value.cursor === 'string' && Number.isSafeInteger(value.page) && Number(value.page) >= 0
    && typeof value.updatedAt === 'string';
}

function validateMutation(value: unknown): asserts value is DatabaseMutation {
  if (!isObject(value)
    || (value.transfers !== undefined && (!Array.isArray(value.transfers) || value.transfers.some((item) => !isObject(item) || typeof item.id !== 'string' || !item.id)))
    || (value.config !== undefined && !isObject(value.config))
    || (value.syncCheckpoint !== undefined && value.syncCheckpoint !== null && !isCheckpoint(value.syncCheckpoint))) {
    throw new Error('El almacenamiento local contiene un registro inválido. Se detuvo la lectura para preservar los datos.');
  }
}

function missingFile(error: unknown): boolean {
  return isObject(error) && error.code === 'ENOENT';
}

/** Single-process local store. The legacy snapshot is never rewritten.
 * Each durable journal line commits its transfers and checkpoint together.
 * Use PostgreSQL when multiple server processes need to share the data.
 */
export class LocalAuditStore {
  readonly journalPath: string;
  private config: DatabaseConfig;
  private transfers = new Map<string, DatabaseTransfer>();
  private syncStates: Record<string, DatabaseSyncState> = {};
  private loaded = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly snapshotPath: string, private readonly defaultConfig: DatabaseConfig) {
    this.journalPath = `${snapshotPath}.journal.ndjson`;
    this.config = structuredClone(defaultConfig);
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private apply(mutation: DatabaseMutation): number {
    let inserted = 0;
    for (const transfer of mutation.transfers ?? []) {
      const key = `${transfer.sourceKey ?? 'martin'}:${transfer.id}`;
      if (!this.transfers.has(key)) inserted += 1;
      this.transfers.set(key, transfer);
    }
    if (mutation.config !== undefined) {
      const saved = mutation.config;
      this.config = {
        ...this.defaultConfig, ...saved,
        capRates: { ...this.defaultConfig.capRates, ...saved.capRates },
        contractedRates: { ...this.defaultConfig.contractedRates, ...saved.contractedRates },
        accountRates: saved.accountRates ?? {},
        teams: Array.isArray(saved.teams) ? saved.teams : [],
      };
    }
    const sourceKey = mutation.sourceKey ?? 'martin';
    if (mutation.syncCheckpoint !== undefined || mutation.syncStatus !== undefined || mutation.syncPage !== undefined || mutation.syncError !== undefined || mutation.autoFrontierId !== undefined) {
      const current = this.syncStates[sourceKey] ?? { hasTransfers: false, status: mutation.syncCheckpoint ? 'pausado' : 'sin_sincronizar', page: 0 };
      this.syncStates[sourceKey] = {
        ...current,
        syncCheckpoint: mutation.syncCheckpoint === undefined ? current.syncCheckpoint : mutation.syncCheckpoint ?? undefined,
        status: mutation.syncStatus ?? current.status,
        page: mutation.syncPage ?? current.page,
        error: mutation.syncError === undefined ? current.error : mutation.syncError ?? undefined,
        autoFrontierId: mutation.autoFrontierId ?? current.autoFrontierId,
      };
    }
    return inserted;
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.config = structuredClone(this.defaultConfig);
    this.transfers.clear();
    this.syncStates = {};
    let baseline: string | undefined;
    try { baseline = await readFile(this.snapshotPath, 'utf8'); }
    catch (error) { if (!missingFile(error)) throw error; }
    if (baseline !== undefined) {
      const value: unknown = JSON.parse(baseline);
      validateMutation(value);
      const saved = value.config;
      this.apply({ ...value, config: {
        ...this.config, ...saved,
        capRates: { ...this.config.capRates, ...saved?.capRates },
        contractedRates: { ...this.config.contractedRates, ...saved?.contractedRates },
        accountRates: saved?.accountRates ?? {},
        teams: Array.isArray(saved?.teams) ? saved.teams : [],
      } });
    }

    let pending = Buffer.alloc(0);
    let committedBytes = 0;
    try {
      // Stream the journal on startup; don't allocate another copy of the entire history.
      for await (const chunk of createReadStream(this.journalPath)) {
        const data = Buffer.concat([pending, chunk as Buffer]);
        let start = 0;
        let end: number;
        while ((end = data.indexOf(10, start)) !== -1) {
          const entry: unknown = JSON.parse(data.subarray(start, end).toString('utf8'));
          if (!isObject(entry) || entry.version !== 1) throw new Error('Versión inválida del registro local.');
          validateMutation(entry.mutation);
          this.apply(entry.mutation);
          committedBytes += end - start + 1;
          start = end + 1;
        }
        pending = Buffer.from(data.subarray(start));
      }
    } catch (error) { if (!missingFile(error)) throw error; }
    if (pending.length) {
      // Only the uncommitted final fragment can be removed. Invalid complete lines fail closed.
      await truncate(this.journalPath, committedBytes);
      console.warn('[Store] Se recuperó una escritura local incompleta; se conservan todas las páginas confirmadas.');
    }
    this.loaded = true;
  }

  read(): Promise<LocalStoreSnapshot> {
    return this.serial(async () => {
      await this.load();
      return { config: structuredClone(this.config), transfers: [...this.transfers.values()], syncCheckpoint: this.syncStates.martin?.syncCheckpoint, syncStates: structuredClone(this.syncStates) };
    });
  }

  mutate(mutation: DatabaseMutation): Promise<{ inserted: number }> {
    const changes = structuredClone(mutation);
    return this.serial(async () => {
      await this.load();
      validateMutation(changes);
      const line = `${JSON.stringify({ version: 1, mutation: changes })}\n`;
      await mkdir(dirname(this.journalPath), { recursive: true });
      const file = await open(this.journalPath, 'a');
      try {
        await file.writeFile(line, 'utf8');
        await file.sync();
      } catch (error) {
        // Reload before any retry, including recovery of a possible incomplete append.
        this.loaded = false;
        throw error;
      } finally { await file.close(); }
      return { inserted: this.apply(changes) };
    });
  }
}
