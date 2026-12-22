import test from 'node:test';
import assert from 'node:assert/strict';
import { pool } from './src/index.js';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const opt = { timeout: 2000 };
test('keeps order', opt, async () => assert.deepEqual(await pool([30, 10, 1].map((ms) => async () => { await wait(ms); return ms; })), [30, 10, 1]));
test('respects limit', opt, async () => {
  let now = 0, max = 0;
  await pool(Array.from({ length: 9 }, () => async () => { max = Math.max(max, ++now); await wait(3); now--; }), { limit: 2 });
  assert.equal(max, 2);
});
test('empty list resolves', opt, async () => assert.deepEqual(await pool([]), []));
test('rejects and stops', opt, async () => {
  let started = 0; const boom = new Error('boom');
  const tasks = Array.from({ length: 6 }, (_, i) => async () => { started++; await wait(2); if (i === 1) throw boom; });
  await assert.rejects(pool(tasks, { limit: 2 }), boom);
  await wait(20); assert.ok(started <= 3, `started ${started}`);
});
test('synchronous throw rejects', opt, async () => { await assert.rejects(pool([() => { throw new Error('sync'); }]), /sync/); });
test('plain return values work', opt, async () => assert.deepEqual(await pool([() => 7]), [7]));
test('abort rejects with the reason', opt, async () => {
  let started = 0; const ac = new AbortController();
  const p = pool(Array.from({ length: 5 }, () => async () => { started++; await wait(15); }), { limit: 1, signal: ac.signal });
  setTimeout(() => ac.abort(new Error('stop')), 3);
  await assert.rejects(p, /stop/); await wait(40); assert.equal(started, 1);
});
test('already aborted starts nothing', opt, async () => {
  let started = 0;
  await assert.rejects(pool([async () => { started++; }], { signal: AbortSignal.abort(new Error('early')) }), /early/);
  assert.equal(started, 0);
});
test('removes its abort listener', opt, async () => {
  let n = 0; const s = new AbortController().signal;
  const add = s.addEventListener.bind(s), del = s.removeEventListener.bind(s);
  s.addEventListener = (...a) => { n++; add(...a); }; s.removeEventListener = (...a) => { n--; del(...a); };
  await pool([async () => 1], { signal: s }); assert.ok(n <= 0, 'listener left behind');
});
