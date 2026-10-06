import assert from 'node:assert/strict';
import test from 'node:test';
import { buildWeeklyClosures, sourceRowsFromTransfers, weeklyRange } from '../dist/weekly-closures.js';

test('weekly ranges always run from Friday through Thursday', () => {
  assert.deepEqual(weeklyRange('2026-09-10'), { from: '2026-09-04', to: '2026-09-10' });
  assert.throws(() => weeklyRange('2026-09-11'), /jueves/);
});

test('the reference amount produces USD 7.97 at BI 1600 and 1.11 percent', () => {
  const [closure] = buildWeeklyClosures([{ client: 'Pedro', account: 'BOCAYA SUC 11', transferAmount: 1_148_806.02 }], { from: '2026-09-04', to: '2026-09-10', biPrice: 1600, ratePercent: 1.11 });
  assert.equal(closure.client, 'Pedro');
  assert.equal(closure.rows[0].totalUsd, 7.97);
  assert.match(closure.message, /BOCAYA SUC 11/);
  assert.match(closure.message, /7,97/);
});

test('invoice summaries are omitted when detail exists for the same account and day', () => {
  const common = { occurredAt: '2026-09-04T12:00:00.000Z', account: 'Titular', client: 'Pedro', direction: 'IN', amount: 100 };
  const rows = sourceRowsFromTransfers([
    { ...common, id: 'invoice:one', transferredAmount: 100 },
    { ...common, id: 'detail-one', transferredAmount: 75 },
  ], '2026-09-04', '2026-09-10');
  assert.deepEqual(rows, [{ client: 'Pedro', account: 'Titular', transferAmount: 75 }]);
});
