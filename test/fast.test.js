import './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseReply, quotesFailure } from '../src/fast.js';
import { solve } from '../src/solve.js';
import { cfgFor, fakeModel, PKG, project, yolo } from './helpers.js';

const FILES = { 'package.json': PKG, 'add.js': 'export const add = (a, b) => a - b;\n', 'add.test.js': "import t from 'node:test'; import a from 'node:assert'; import { add } from './add.js'; t('add', () => a.equal(add(1, 2), 3));\n" };
const edit = (o, n) => `<edit path="add.js">\n<old>\n${o}\n</old>\n<new>\n${n}\n</new>\n</edit>`;
const run = (root, m, task, extra = {}) => solve(['fake/m'], task, { root, opts: { cfg: cfgFor(m), perms: yolo(), ...extra } });
const last = (m, i) => m.seen[i].messages.at(-1).content;

test('reply format: writes, edits, summary, and nothing from a cut-off reply', () => {
  const r = parseReply(`Plan first.\n<write path="./a.js">\nx\n</write>\n${edit('  a', '  b')}\nChanged both files here.`);
  assert.deepEqual(r.changes, [{ path: 'a.js', content: 'x\n' }, { path: 'add.js', edits: [{ old: '  a', new: '  b' }] }]);
  assert.equal(r.text, 'Changed both files here.'); assert.equal(r.open, false);
  const cut = parseReply('<write path="a.js">\nhalf'); assert.equal(cut.open, true); assert.deepEqual(cut.changes, []);
  assert.deepEqual(parseReply('<need>a.js, b.js</need>').need, ['a.js', 'b.js']); assert.equal(parseReply('<agent>must run it</agent>').agent, 'must run it');
  assert.equal(parseReply('<write path="a.md">\n```js\ncode\n```\n</write>').changes[0].content, 'code\n');
});
test('solves in one request, with no tools sent', async () => {
  const m = await fakeModel([`${edit('a - b', 'a + b')}\nFixed the sign.`]), root = await project(FILES);
  const r = await run(root, m, 'add is wrong');
  assert.equal(r.status, 'passed'); assert.equal(r.route, 'fast'); assert.equal(r.usage.turns, 1); assert.equal(r.text, 'Fixed the sign.');
  assert.equal(m.seen[0].tools, undefined); assert.match(last(m, 0), /a - b[\s\S]*Task:\nadd is wrong/); m.close();
});
test('a miss is retried with more thought, then handed to the agent', async () => {
  const good = [['write', { path: 'add.js', content: 'export const add = (a, b) => a + b; // sum\n' }]];
  const m = await fakeModel([edit('a + b', 'a * b'), edit('a * b', 'a / b'), good, 'done']), root = await project({ ...FILES, 'add.js': 'export const add = (a, b) => a + b;\n' });
  const r = await run(root, m, 'tidy add');
  assert.equal(r.status, 'passed'); assert.equal(r.route, 'agent'); assert.match(last(m, 1), /a \* b[\s\S]*first attempt is already in the files[\s\S]*Checks failed/); assert.ok(m.seen[2].tools.length); m.close();
});
test('a test that failed before the task: keeps going while it edits, stops when it says unrelated', async () => {
  const m = await fakeModel([edit('a - b', 'a * b'), edit('a * b', 'a / b'), edit('a / b', 'a + b')]); const r = await run(await project(FILES), m, 'add is wrong');
  assert.equal(r.status, 'passed'); assert.match(last(m, 1), /also failed before you started/); assert.equal(m.seen.length, 3); m.close();
  const n = await fakeModel(['<write path="b.js">\nexport const b = 1;\n</write>', 'That failure is unrelated.']), q = await run(await project(FILES), n, 'make b');
  assert.equal(q.status, 'failed'); assert.equal(q.preexisting, true); assert.equal(n.seen.length, 2); n.close();
});
test('asks for a missing file, and moves to the agent when commands are needed', async () => {
  const m = await fakeModel(['<need>add.js nope.js</need>', edit('a - b', 'a + b')]), root = await project(FILES);
  assert.equal((await run(root, m, 'x')).status, 'passed'); assert.match(last(m, 1), /<file path="add.js">[\s\S]*Not found: nope.js/); m.close();
  const n = await fakeModel(['<agent>has to run the server</agent>', 'It is fine.']), r = await run(await project(FILES), n, 'x'); assert.equal(r.route, 'agent'); assert.equal(r.text, 'It is fine.'); n.close();
});
test('an edit that does not match is reported with the current file', async () => {
  const m = await fakeModel([edit('nothing like this', 'y'), edit('a - b', 'a + b')]), root = await project(FILES);
  assert.equal((await run(root, m, 'x')).status, 'passed'); assert.match(last(m, 1), /did not work[\s\S]*The file is now[\s\S]*a - b/); m.close();
});
test('cannot write outside the project', async () => {
  const m = await fakeModel(['<write path="../evil.txt">\nx\n</write>', 'Sorry.']), root = await project(FILES);
  await solve(['fake/m'], 'x', { root, opts: { cfg: cfgFor(m), perms: { auto: false, ask: async () => false } } }); assert.ok(!existsSync(path.join(root, '..', 'evil.txt'))); m.close();
});
test('new tests written by the change itself are run', async () => {
  const m = await fakeModel([Object.entries({ ...FILES, 'add.js': 'export const add = (a, b) => a + b;\n' }).map(([p, c]) => `<write path="${p}">\n${c}</write>`).join('\n')]), root = await project({ 'README.md': 'x' });
  const r = await run(root, m, 'make add'); assert.equal(r.status, 'passed'); assert.deepEqual(r.checks, ['npm test --silent']); m.close();
});
test('careful mode runs independent tests, removes them, and lets the code win an argument', async () => {
  const bad = '<test path="onnie_check.mjs">\nconsole.log("wrong"); process.exit(1);\n</test>';
  const m = await fakeModel((b) => (/acceptance tests/.test(b.messages[0].content) ? bad : b.messages.length > 2 ? 'The tests are mistaken.' : '<write path="a.js">\nexport const a = 1;\n</write>')), root = await project({ 'b.txt': '' });
  const r = await run(root, m, 'make a', { features: { careful: true } });
  assert.equal(r.status, 'unchecked'); assert.equal(r.selfTests, 'overruled'); assert.ok(!existsSync(path.join(root, 'onnie_check.mjs'))); assert.match(readFileSync(path.join(root, 'a.js'), 'utf8'), /a = 1/); m.close();
  const n = await fakeModel(['<write path="a.js">\nexport const a = 1;\n</write>']); await run(await project({ 'b.txt': '' }), n, 'make a'); assert.equal(n.seen.length, 1, 'off by default'); n.close();
});
test('quoted failures are recognised, ordinary wording is not', () => {
  assert.ok(quotesFailure('--- FAIL: TestX\n x_test.go:9: got 1, want 3')); assert.ok(quotesFailure('Traceback\nTypeError: bad\n exit code 1'));
  assert.ok(!quotesFailure('I want a login page that is expected to throw an error')); assert.ok(!quotesFailure('Add a failed state to the button'));
});
