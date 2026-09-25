import assert from 'node:assert/strict';
import test from 'node:test';
import { errorFrom, HgClient } from '../dist/hg.js';

test('nested HG errors keep their message instead of becoming [object Object]', () => {
  assert.equal(errorFrom([{ error: { json: { message: 'Falla interna de HG', data: { code: 'INTERNAL_SERVER_ERROR' } } } }]), 'Falla interna de HG');
  assert.equal(errorFrom([{ error: { json: { data: { code: 'INTERNAL_SERVER_ERROR' } } } }]), '');
});

test('non-retryable HG responses do not issue another request', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify([{ error: { json: { message: 'Acceso rechazado' } } }]), { status: 401 }));
  const client = new HgClient({ token: 'test-token' });
  await assert.rejects(client.call('transactions.getAll', { limit: 1 }), /Acceso rechazado/);
  assert.equal(fetchMock.mock.callCount(), 1);
});
