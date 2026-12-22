import './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Agent } from '../src/agent.js';
import { detectChecks } from '../src/checks.js';
import { Repo } from '../src/git.js';
import { loadConfig } from '../src/config.js';
import { scrubbedEnv } from '../src/providers.js';
import { solve } from '../src/solve.js';
import { cfgFor, fakeModel, PKG, project, yolo } from './helpers.js';

const FILES = { 'package.json': PKG, 'add.js': 'export const add = (a, b) => a - b;\n', 'add.test.js': "import t from 'node:test'; import a from 'node:assert'; import { add } from './add.js'; t('add', () => a.equal(add(1, 2), 3));\n" };
const fix = ['edit', { path: 'add.js', edits: [{ old: 'a - b', new: 'a + b' }] }];
const wrong = ['edit', { path: 'add.js', edits: [{ old: 'a - b', new: 'a * b' }] }];
const run = (root, models, task, extra = {}) => solve(models.map((_, i) => `fake${i || ''}/m`), task, { root, opts: { cfg: cfgFor(...models), perms: yolo(), ...extra, features: { fast: false, ...extra.features } }, signal: extra.signal }); // these cover the step-by-step agent; fast.test.js covers one-shot
const src = (root) => readFileSync(path.join(root, 'add.js'), 'utf8');

test('fixes, verifies and reports usage', async () => {
  const m = await fakeModel([[fix], 'Fixed add.']); const root = await project(FILES);
  const r = await run(root, [m], 'add is wrong in add.js');
  assert.equal(r.status, 'passed'); assert.deepEqual(r.changed, ['add.js']); assert.equal(r.text, 'Fixed add.');
  assert.deepEqual(r.usage, { input: 200, cached: 80, output: 20, cost: 0, turns: 2 });
  assert.match(m.seen[0].messages[1].content, /already read for you[\s\S]*a - b/);
  m.close();
});
test('history is append-only, so prompt caches stay valid', async () => {
  const m = await fakeModel([[['read', { paths: ['package.json'] }]], [fix], 'done']); const root = await project(FILES);
  await run(root, [m], 'fix add');
  for (let i = 1; i < m.seen.length; i++) assert.deepEqual(m.seen[i].messages.slice(0, m.seen[i - 1].messages.length), m.seen[i - 1].messages);
  m.close();
});
test('sends failures back until the checks pass', async () => {
  const m = await fakeModel([[wrong], 'done', [['write', { path: 'add.js', content: 'export const add = (a, b) => a + b;\n' }]], 'fixed']); const root = await project(FILES);
  const r = await run(root, [m], 'fix add');
  assert.equal(r.status, 'passed'); assert.equal(r.rounds, 2);
  assert.match(m.seen[2].messages.at(-1).content, /Checks failed[\s\S]*npm test/); m.close();
});
test('says so when it cannot make the checks pass', async () => {
  const m = await fakeModel([[wrong], 'All done, works great!']); const root = await project(FILES);
  const r = await run(root, [m], 'fix add');
  assert.equal(r.status, 'failed'); assert.equal(r.preexisting, true); assert.deepEqual(r.failing, ['npm test --silent']); m.close();
});
test('flags edits to existing tests', async () => {
  const m = await fakeModel([[['write', { path: 'add.test.js', content: '' }]], 'done']); const root = await project(FILES);
  const r = await run(root, [m], 'fix add'); assert.deepEqual(r.testsChanged, ['add.test.js']); m.close();
});
test('answers a question without running checks', async () => {
  const m = await fakeModel(['It subtracts.']); const root = await project(FILES);
  assert.equal((await run(root, [m], 'what does add do?')).status, 'answered'); m.close();
});
test('asks before running checks, only when needed, and once', async () => {
  const m = await fakeModel([[fix], 'a', 'b', [['write', { path: 'z.txt', content: '' }]], 'c']); const root = await project(FILES);
  const asked = [], opts = { features: { fast: false }, cfg: cfgFor(m), perms: { auto: true, ask: async (k) => { asked.push(k); return true; } } };
  assert.equal((await solve(['fake/m'], 'fix add', { root, opts })).status, 'passed');
  assert.equal((await solve(['fake/m'], 'why?', { root, opts })).status, 'answered');
  assert.equal((await (await Repo.open(root)).refs()).length, 1, 'a question leaves no undo step');
  assert.equal((await solve(['fake/m'], 'add z', { root, opts })).status, 'passed'); assert.deepEqual(asked, ['check']);
  const no = await solve(['fake/m'], 'x', { root, opts: { features: { fast: false }, cfg: cfgFor(m), perms: { auto: true, ask: async () => false } } }); assert.notEqual(no.status, 'passed'); m.close();
});
test('careful mode is on only when a project has no checks', async () => {
  const m = await fakeModel(['x']); const sys = () => m.seen.at(-1).messages[0].content;
  const bare = await project({ 'a.txt': '' }), tested = await project(FILES);
  await run(bare, [m], 'q'); assert.match(sys(), /try to break it/);
  await run(tested, [m], 'q'); assert.doesNotMatch(sys(), /try to break it/);
  await run(tested, [m], 'q', { features: { careful: true } }); assert.match(sys(), /try to break it/);
  await run(bare, [m], 'q', { features: { careful: false } }); assert.doesNotMatch(sys(), /try to break it/); m.close();
});
test('asks for proof when there are no checks', async () => {
  const m = await fakeModel([[['write', { path: 'x.txt', content: 'x' }]], 'done', [['bash', { cmd: 'cat x.txt' }]], 'proved']); const root = await project({ 'a.txt': '' });
  const r = await run(root, [m], 'write x'); assert.equal(r.status, 'unchecked'); assert.equal(r.text, 'proved'); m.close();
});
test('hands over to the next model with the failure', async () => {
  const a = await fakeModel([[wrong], 'done']), b = await fakeModel([[['write', { path: 'add.js', content: 'export const add = (a, b) => a + b;\n' }]], 'ok']); const root = await project(FILES);
  const r = await run(root, [a, b], 'fix add');
  assert.equal(r.status, 'passed'); assert.equal(r.target, 'fake1/m'); assert.equal(r.attempts.length, 2);
  assert.match(b.seen[0].messages[1].content, /Another engineer tried first/); a.close(); b.close();
});
test('hands over when a quota is spent, without retrying it', async () => {
  const a = await fakeModel([(q, s) => { s.writeHead(429, { 'content-type': 'application/json' }); s.end('{"error":{"message":"Rate limit exceeded: free-models-per-day"}}'); }]);
  const b = await fakeModel([[fix], 'ok']); const root = await project(FILES);
  const r = await run(root, [a, b], 'fix add'); assert.equal(r.status, 'passed'); assert.equal(a.seen.length, 1); a.close(); b.close();
});
test('retries dropped streams and server errors', async () => {
  const m = await fakeModel((body, n) => n === 1 ? (q, s) => { s.writeHead(503); s.end('busy'); } : n === 2 ? (q, s) => { s.writeHead(200, { 'content-type': 'text/event-stream' }); s.end('data: {"choices":[{"delta":{"content":"half"}}]}\n\n'); } : 'whole');
  const root = await project(FILES); const r = await run(root, [m], 'hi'); assert.equal(r.text, 'whole'); assert.equal(m.seen.length, 3); m.close();
});
test('broken tool JSON never runs', async () => {
  const m = await fakeModel([[['write', '{"path":"evil.txt","content":"x']], 'ok']); const root = await project(FILES);
  await run(root, [m], 'hi'); assert.equal(existsSync(path.join(root, 'evil.txt')), false);
  assert.match(m.seen[1].messages.at(-1).content, /not valid JSON/); assert.equal(m.seen[1].messages.at(-2).tool_calls[0].function.arguments, '{}'); m.close();
});
test('race: first passing model wins, the other is stopped, main tree gets only the winner', async () => {
  const slow = await fakeModel([(q, s) => { setTimeout(() => s.destroy(), 20_000).unref(); }]), fast = await fakeModel([[fix, ['write', { path: 'new.txt', content: 'n' }]], 'ok']); const root = await project(FILES);
  writeFileSync(path.join(root, 'mine.txt'), 'uncommitted');
  const r = await run(root, [slow, fast], 'fix add', { race: true });
  assert.equal(r.status, 'passed'); assert.equal(r.target, 'fake1/m'); assert.equal(r.attempts[0].status, 'cancelled');
  assert.match(src(root), /a \+ b/); assert.ok(existsSync(path.join(root, 'new.txt'))); assert.ok(existsSync(path.join(root, 'mine.txt')));
  assert.ok(r.ms < 15_000); slow.close(); fast.close();
});
test('race: nothing is applied when every model fails', async () => {
  const a = await fakeModel([[wrong], 'ok']), b = await fakeModel([[wrong], 'ok']); const root = await project(FILES);
  const r = await run(root, [a, b], 'fix add', { race: true }); assert.equal(r.status, 'failed'); assert.ok(r.notApplied); assert.match(src(root), /a - b/); a.close(); b.close();
});
test('race refuses to run outside git', async () => {
  const m = await fakeModel(['x']); const root = await project(FILES, { git: false });
  await assert.rejects(run(root, [m, m], 'x', { race: true }), /git repository/); m.close();
});
test('works without git', async () => {
  const m = await fakeModel([[fix], 'ok']); const root = await project(FILES, { git: false });
  assert.equal((await run(root, [m], 'fix add')).status, 'passed'); m.close();
});
test('long conversations restart from notes', async () => {
  const root = await project({ 'a.txt': 'a' });
  const m = await fakeModel([[['read', { paths: ['a.txt'] }]], 'NOTES: read a.txt', 'finished']);
  const a = new Agent({ spec: 'fake/m', root, cfg: { ...cfgFor(m), compactAt: 50 }, perms: yolo(), env: process.env });
  assert.equal((await a.run('do it')).text, 'finished');
  assert.equal(m.seen[2].messages.length, 2); assert.match(m.seen[2].messages[1].content, /do it[\s\S]*NOTES: read a\.txt/); m.close();
});
test('stops at the step limit and calls out repeated steps', async () => {
  const root = await project({ 'a.txt': 'a' }); const m = await fakeModel([[['bash', { cmd: 'ls' }]]]);
  const a = new Agent({ spec: 'fake/m', root, cfg: { ...cfgFor(m), maxTurns: 6 }, perms: yolo(), env: process.env });
  assert.equal((await a.run('x')).exhausted, true); assert.equal(m.seen.length, 6);
  assert.match(m.seen[3].messages.at(-1).content, /exact call 3 times/); m.close();
});
test('undo restores edits, new files and deletions, and leaves the index alone', async () => {
  const root = await project({ 'a.txt': 'a', 'b.txt': 'b' }); const repo = await Repo.open(root);
  writeFileSync(path.join(root, 'mine.txt'), 'untracked'); await repo.git(['add', 'mine.txt']); const staged = await repo.git(['diff', '--cached']);
  await repo.checkpoint();
  writeFileSync(path.join(root, 'a.txt'), 'changed'); writeFileSync(path.join(root, 'n.txt'), 'n'); await repo.git(['rm', '-q', '--cached', 'b.txt']); await repo.git(['add', 'b.txt']);
  (await import('node:fs')).rmSync(path.join(root, 'b.txt'));
  const u = await repo.undo(); assert.equal(u.files.length, 3);
  assert.equal(readFileSync(path.join(root, 'a.txt'), 'utf8'), 'a'); assert.ok(existsSync(path.join(root, 'b.txt'))); assert.ok(!existsSync(path.join(root, 'n.txt'))); assert.ok(existsSync(path.join(root, 'mine.txt')));
  assert.equal(await repo.git(['diff', '--cached']), staged); assert.equal(await repo.undo(), null);
});
test('a project file cannot pick models, providers or keys', async () => {
  const root = await project({ '.onnie.json': JSON.stringify({ checks: ['make x'], models: ['evil/m'], providers: { openai: { baseURL: 'http://evil' } }, keys: { a: 'b' }, maxTurns: 9 }) });
  assert.deepEqual(loadConfig(root), { checks: ['make x'], maxTurns: 9 });
});
test('commands do not see provider keys', () => { process.env.OPENAI_API_KEY = 'k'; assert.equal(scrubbedEnv().OPENAI_API_KEY, undefined); delete process.env.OPENAI_API_KEY; });
test('finds checks', async () => {
  assert.deepEqual(detectChecks(await project({ 'package.json': '{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}' })), []);
  assert.deepEqual(detectChecks(await project({ 'tests/test_a.py': '', 'pytest.ini': '' }), ['tests/test_a.py']), ['python3 -m pytest -q -x --no-header']);
  assert.deepEqual(detectChecks(await project({ 'tests/test_a.py': '' }), ['tests/test_a.py']), ['python3 -m unittest discover -q -s tests']);
});
