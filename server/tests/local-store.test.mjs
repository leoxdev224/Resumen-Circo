import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import test from 'node:test';
import { LocalAuditStore } from '../dist/local-store.js';

const defaultConfig = {
  walletRate: 1,
  capRates: { IN: 2, OUT: 3 },
  contractedRates: { TRANSACTION: 4, OUTBOUND: 5, C2C_INTERCOMPANY: 6 },
  accountRates: {},
  teams: [],
};

function transfer(id, extra = {}) {
  return {
    id,
    occurredAt: '2026-05-15T12:34:56.000Z',
    account: 'test-account',
    counterparty: 'test-counterparty',
    direction: 'IN',
    type: 'TRANSACTION',
    amount: 1234.56,
    platformFee: 1.23,
    networkFee: 0.12,
    globalFee: 1.35,
    reference: `reference-${id}`,
    status: 'COMPLETED',
    source: 'test',
    ...extra,
  };
}

function checkpoint(page) {
  return {
    from: '2026-05-01',
    to: '2026-12-31',
    cursor: `cursor-${page}`,
    page,
    updatedAt: '2026-09-12T12:00:00.000Z',
  };
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'circo-local-store-test-'));
  t.after(async () => {
    assert.equal(resolve(directory, '..'), resolve(tmpdir()));
    assert.ok(basename(directory).startsWith('circo-local-store-test-'));
    await rm(directory, { recursive: true, force: true });
  });
  const path = join(directory, 'audit-store.json');
  return {
    path,
    journalPath: `${path}.journal.ndjson`,
    open: () => new LocalAuditStore(path, structuredClone(defaultConfig)),
  };
}

async function records(path) {
  const journal = await readFile(path, 'utf8');
  assert.ok(journal.endsWith('\n'), 'Acknowledged journal writes must end in a newline');
  return journal.trimEnd().split('\n').map((line) => JSON.parse(line));
}

test('existing JSON data is retained byte-for-byte while incoming pages are appended', async (t) => {
  const f = await fixture(t);
  const initial = {
    config: { ...defaultConfig, walletRate: 9 },
    transfers: Array.from({ length: 250 }, (_, i) => transfer(`legacy-${i}`)),
    syncCheckpoint: checkpoint(10),
  };
  const baseline = `${JSON.stringify(initial, null, 2)}\r\n`;
  await writeFile(f.path, baseline);
  const store = f.open();
  const migrated = await store.read();
  assert.deepEqual(migrated.transfers, initial.transfers);
  assert.deepEqual(migrated.syncCheckpoint, initial.syncCheckpoint);
  assert.deepEqual(migrated.syncStates.martin.syncCheckpoint, initial.syncCheckpoint);
  assert.equal(migrated.syncStates.martin.status, 'pausado');
  assert.equal((await store.mutate({ transfers: [transfer('next-page')], syncCheckpoint: checkpoint(11) })).inserted, 1);
  assert.equal(await readFile(f.path, 'utf8'), baseline);
  const journal = await readFile(f.journalPath, 'utf8');
  assert.ok(Buffer.byteLength(journal) < Buffer.byteLength(baseline) / 10, 'One page should not rewrite the accumulated history');
  const pageRecords = (await records(f.journalPath)).filter((record) => record.mutation.transfers?.length);
  assert.equal(pageRecords.length, 1);
  assert.equal(pageRecords[0].version, 1);
  assert.deepEqual(pageRecords[0].mutation.transfers, [transfer('next-page')]);
  const reopened = await f.open().read();
  assert.equal(reopened.transfers.length, 251);
  assert.deepEqual(reopened.config, initial.config);
  assert.deepEqual(reopened.syncCheckpoint, checkpoint(11));
});

test('same transaction ID and independent checkpoints survive restart for different viewers', async (t) => {
  const f = await fixture(t);
  const store = f.open();
  assert.equal((await store.mutate({ sourceKey: 'martin', transfers: [transfer('shared', { sourceKey: 'martin' })], syncCheckpoint: checkpoint(4) })).inserted, 1);
  assert.equal((await store.mutate({ sourceKey: 'recash', transfers: [transfer('shared', { sourceKey: 'recash' })], syncCheckpoint: checkpoint(9) })).inserted, 1);
  const reopened = await f.open().read();
  assert.equal(reopened.transfers.length, 2);
  assert.equal(reopened.syncStates.martin.syncCheckpoint.page, 4);
  assert.equal(reopened.syncStates.recash.syncCheckpoint.page, 9);
});

test('a fresh store persists pages, checkpoint, and complete raw transaction fields across restart', async (t) => {
  const f = await fixture(t);
  const row = transfer('rich', {
    invoiceId: 'invoice-123',
    periodStart: '2026-05-15',
    periodEnd: '2026-05-21',
    transferredAmount: 1100,
    withdrawalAmount: 50,
    volume: 1300,
    effectiveFeeRate: 0.001,
    raw: { accountId: 'acct-test', metadata: { labels: ['á', 'β'], nullable: null }, fee: '1.35' },
  });
  const store = f.open();
  const empty = await store.read();
  assert.deepEqual(empty.config, defaultConfig);
  assert.deepEqual(empty.transfers, []);
  await store.mutate({ transfers: [row], syncCheckpoint: checkpoint(1) });
  const reopened = await f.open().read();
  assert.deepEqual(reopened.transfers, [row]);
  assert.deepEqual(reopened.syncCheckpoint, checkpoint(1));
  assert.deepEqual(reopened.config, defaultConfig);
});

test('each journal page contains only that page, even after previous pages accumulate', async (t) => {
  const f = await fixture(t);
  const store = f.open();
  const page1 = [transfer('first'), transfer('second')];
  const page2 = [transfer('third')];
  await store.mutate({ transfers: page1, syncCheckpoint: checkpoint(1) });
  await store.mutate({ transfers: page2, syncCheckpoint: checkpoint(2) });
  const pageRecords = (await records(f.journalPath)).filter((record) => record.mutation.transfers?.length);
  assert.deepEqual(pageRecords.map((record) => record.mutation.transfers), [page1, page2]);
  assert.deepEqual(pageRecords.map((record) => record.mutation.syncCheckpoint), [checkpoint(1), checkpoint(2)]);
});

test('duplicate transaction IDs update data without inflating insertion counts or replayed records', async (t) => {
  const f = await fixture(t);
  const store = f.open();
  assert.equal((await store.mutate({ transfers: [transfer('same'), transfer('same', { amount: 2 })] })).inserted, 1);
  const changed = transfer('same', { amount: 55, status: 'SETTLED', raw: { latest: true } });
  assert.equal((await store.mutate({ transfers: [changed, transfer('new')] })).inserted, 1);
  assert.equal((await store.mutate({ transfers: [changed] })).inserted, 0);
  const result = await f.open().read();
  assert.equal(result.transfers.length, 2);
  assert.deepEqual(result.transfers.find((row) => row.id === 'same'), changed);
});

test('config changes and unrelated imports retain the resumable sync checkpoint', async (t) => {
  const f = await fixture(t);
  const store = f.open();
  await store.mutate({ transfers: [transfer('page')], syncCheckpoint: checkpoint(5) });
  const config = { ...defaultConfig, walletRate: 7, accountRates: { imported: { TRANSACTION: 0.6 } } };
  await store.mutate({ config });
  await store.mutate({ transfers: [transfer('import', { source: 'import' })] });
  const state = await f.open().read();
  assert.deepEqual(state.config, config);
  assert.deepEqual(state.syncCheckpoint, checkpoint(5));
  assert.equal(state.transfers.length, 2);
});

test('team and account assignments survive a local-store restart', async (t) => {
  const f = await fixture(t);
  const team = { id: 'team-pedro', sourceKey: 'martin', name: 'Pedro', accountNames: ['CAJA 1', 'CAJA 2'] };
  const store = f.open();
  await store.mutate({ config: { ...defaultConfig, teams: [team] } });
  const reopened = await f.open().read();
  assert.deepEqual(reopened.config.teams, [team]);
});

test('a completed synchronization clears only its checkpoint and stays cleared after restart', async (t) => {
  const f = await fixture(t);
  const store = f.open();
  await store.mutate({ transfers: [transfer('prior')], syncCheckpoint: checkpoint(9) });
  await store.mutate({ transfers: [transfer('last')], syncCheckpoint: null });
  const state = await f.open().read();
  assert.equal(state.syncCheckpoint, undefined);
  assert.deepEqual(new Set(state.transfers.map((row) => row.id)), new Set(['prior', 'last']));
  assert.equal((await records(f.journalPath)).at(-1).mutation.syncCheckpoint, null);
});

test('an unfinished trailing record is discarded, then appending and subsequent recovery stay valid', async (t) => {
  const f = await fixture(t);
  const store = f.open();
  await store.mutate({ transfers: [transfer('committed')], syncCheckpoint: checkpoint(1) });
  const committed = await readFile(f.journalPath, 'utf8');
  await appendFile(f.journalPath, '{"version":1,"mutation":{"transfers":[{"id":"unfinished"');
  const recovered = f.open();
  const afterRecovery = await recovered.read();
  assert.deepEqual(afterRecovery.transfers.map((row) => row.id), ['committed']);
  assert.deepEqual(afterRecovery.syncCheckpoint, checkpoint(1));
  assert.equal(await readFile(f.journalPath, 'utf8'), committed);
  await recovered.mutate({ transfers: [transfer('continued')], syncCheckpoint: checkpoint(2) });
  const reopened = await f.open().read();
  assert.deepEqual(new Set(reopened.transfers.map((row) => row.id)), new Set(['committed', 'continued']));
  assert.deepEqual(reopened.syncCheckpoint, checkpoint(2));
  await records(f.journalPath);
});

test('a syntactically valid record without its final newline is still uncommitted', async (t) => {
  const f = await fixture(t);
  const store = f.open();
  await store.mutate({ transfers: [transfer('durable')], syncCheckpoint: checkpoint(1) });
  await appendFile(f.journalPath, JSON.stringify({ version: 1, mutation: { transfers: [transfer('not-committed')], syncCheckpoint: checkpoint(2) } }));
  const state = await f.open().read();
  assert.deepEqual(state.transfers.map((row) => row.id), ['durable']);
  assert.deepEqual(state.syncCheckpoint, checkpoint(1));
});

test('malformed committed lines fail explicitly without silently discarding history', async (t) => {
  const f = await fixture(t);
  const store = f.open();
  await store.mutate({ transfers: [transfer('good')], syncCheckpoint: checkpoint(1) });
  await appendFile(f.journalPath, '{"broken":\n');
  const corrupted = await readFile(f.journalPath, 'utf8');
  const reopened = f.open();
  await assert.rejects(() => reopened.read());
  await assert.rejects(() => reopened.mutate({ transfers: [transfer('must-not-append')] }));
  assert.equal(await readFile(f.journalPath, 'utf8'), corrupted);
});

test('concurrent mutations are serialized without losing pages, configuration, or checkpoint', async (t) => {
  const f = await fixture(t);
  const store = f.open();
  const pending = Array.from({ length: 20 }, (_, index) => store.mutate({
    transfers: [transfer(`concurrent-${index}`)],
    syncCheckpoint: checkpoint(index + 1),
  }));
  const config = { ...defaultConfig, walletRate: 8 };
  pending.push(store.mutate({ config }));
  const readDuringWrites = store.read();
  const results = await Promise.all(pending);
  assert.equal(results.reduce((count, result) => count + result.inserted, 0), 20);
  const state = await readDuringWrites;
  assert.equal(state.transfers.length, 20);
  assert.deepEqual(state.syncCheckpoint, checkpoint(20));
  assert.deepEqual(state.config, config);
  const reopened = await f.open().read();
  assert.deepEqual(new Set(reopened.transfers.map((row) => row.id)), new Set(Array.from({ length: 20 }, (_, index) => `concurrent-${index}`)));
  assert.deepEqual(reopened.syncCheckpoint, checkpoint(20));
  assert.deepEqual(reopened.config, config);
});
