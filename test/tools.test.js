import './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { applyEdits, isSafeCommand, Toolbox } from '../src/tools.js';
import { exec, squeeze } from '../src/util.js';
import { Perms } from '../src/ui.js';
import { project, yolo } from './helpers.js';

const box = async (files, perms = yolo()) => { const root = await project(files); return { root, t: new Toolbox({ root, env: process.env, perms }) }; };

test('edits: exact, ambiguous, missing', () => {
  assert.equal(applyEdits('a\nb\n', [{ old: 'b', new: 'c' }]), 'a\nc\n');
  assert.throws(() => applyEdits('x x', [{ old: 'x', new: 'y' }]), /2 places/);
  assert.throws(() => applyEdits('foo(1)\nbar', [{ old: 'foo(1)\nbaz', new: 'y' }]), /Closest text[\s\S]*foo\(1\)/);
  assert.throws(() => applyEdits('a', [{ old: '', new: 'y' }]), /empty/);
});
test('edits: fixes wrong indentation', () => {
  assert.equal(applyEdits('def f():\n        if x:\n            y()\n', [{ old: 'if x:\n    y()', new: 'if z:\n    y()\n    w()' }]), 'def f():\n        if z:\n            y()\n            w()\n');
});
test('edits: replacement text is literal', () => assert.equal(applyEdits('a', [{ old: 'a', new: "$& $' $1" }]), "$& $' $1"));
test('edits: keeps CRLF', () => assert.equal(applyEdits('a\r\nb\r\n', [{ old: 'a\nb', new: 'a\nc' }]), 'a\r\nc\r\n'));
test('a failing edit leaves the file alone', async () => {
  const { t, root } = await box({ 'a.txt': 'one two' });
  const r = await t.call('edit', { path: 'a.txt', edits: [{ old: 'one', new: '1' }, { old: 'nope', new: '2' }] });
  assert.ok(r.isError); assert.equal(readFileSync(path.join(root, 'a.txt'), 'utf8'), 'one two');
});
test('syntax errors are reported right after the edit', async () => {
  const { t } = await box({ 'a.js': 'let a = 1;\n', 'b.py': 'x = 1\n', 'c.json': '{}' });
  assert.match((await t.call('edit', { path: 'a.js', edits: [{ old: '1;', new: '(1;' }] })).content, /syntax error/);
  assert.match((await t.call('write', { path: 'b.py', content: 'def f(:\n' })).content, /line 1/);
  assert.match((await t.call('write', { path: 'c.json', content: '{,}' })).content, /syntax error/);
  assert.equal((await t.call('write', { path: 'd/e.py', content: 'x = 2\n' })).isError, false);
});
test('read: batches, ranges, repeats and missing files', async () => {
  const { t, root } = await box({ 'a.txt': '1\n2\n3\n4\n', 'b.txt': 'bee' });
  const r = (await t.call('read', { paths: ['a.txt:2-3', 'b.txt', 'zip.txt'] })).content;
  assert.match(r, /lines 2-3 of 4\)\n2\n3\n==/); assert.match(r, /bee/); assert.match(r, /no such file/);
  assert.match((await t.call('read', { paths: 'b.txt' })).content, /unchanged/);
  writeFileSync(path.join(root, 'b.txt'), 'buzz!');
  assert.match((await t.call('read', { paths: ['b.txt'] })).content, /buzz/);
});
test('read: a huge file is cut with a pointer to the rest', async () => {
  const { t } = await box({ 'big.js': Array.from({ length: 3000 }, (_, i) => `function f${i}() {}`).join('\n') });
  const r = (await t.call('read', { paths: ['big.js'] })).content;
  assert.ok(r.length < 24_000); assert.match(r, /stopped at line \d+ of 3000/);
});
test('stays inside the project, also through symlinks', async () => {
  const { t, root } = await box({ 'a.txt': 'a' }, new Perms({ auto: false }));
  symlinkSync('/etc', path.join(root, 'out'));
  for (const p of ['/etc/passwd', '../x', 'out/passwd']) assert.match((await t.call('read', { paths: [p] })).content, /outside the project/);
  assert.match((await t.call('write', { path: 'out/new/file', content: 'x' })).content, /outside/);
});
test('bash: asks first, except for plain looking commands', async () => {
  const { t, root } = await box({ 'a.txt': 'hi' }, new Perms({ auto: false }));
  assert.match((await t.call('bash', { cmd: 'cat a.txt' })).content, /hi/);
  assert.match((await t.call('bash', { cmd: 'touch b' })).content, /did not allow/);
  symlinkSync('/etc/passwd', path.join(root, 'link'));
  assert.match((await t.call('bash', { cmd: 'cat link' })).content, /did not allow/);
  for (const c of ['ls; rm x', 'cat ~/.ssh/id', 'cat /etc/passwd', 'ls $(x)', 'cat a > b', 'ls ../..', 'git log --output=x', 'grep -f/etc/passwd', 'grep -f x a', 'grep -rR x .', 'ls\nrm x', 'cat `x`', 'git status --x=/etc']) assert.equal(isSafeCommand(c), false, c);
});
test('bash: exit codes, timeouts, background jobs', async () => {
  const { t } = await box({});
  assert.match((await t.call('bash', { cmd: 'echo no; exit 3' })).content, /no\n\[exit 3\]/);
  assert.match((await t.call('bash', { cmd: 'sleep 9', timeout: 1 })).content, /killed after 1s/);
  const t0 = Date.now(); await t.call('bash', { cmd: 'sleep 8 & echo up' }); assert.ok(Date.now() - t0 < 3000);
});
test('bad arguments and unknown tools come back as readable errors', async () => {
  const { t } = await box({});
  assert.match((await t.call('edit', { path: 'x' })).content, /missing "edits"/);
  assert.match((await t.call('nope', {})).content, /No tool named/);
});
test('search', async () => {
  const { t } = await box({ 'src/a.js': 'const needle = 1;\n', 'b.txt': 'needle' });
  assert.match((await t.call('search', { pattern: 'need\\w+', glob: '*.js' })).content, /^src\/a\.js:1:const needle/);
  assert.equal((await t.call('search', { pattern: 'zzz' })).content, 'No matches.');
  assert.match((await t.call('search', { pattern: 'needle', path: 'src' })).content, /src\/a\.js/);
});
test('squeeze keeps errors and points to the full output', () => {
  const s = squeeze([...Array(900).fill(0).map((_, i) => `line ${i} ok`), 'AssertionError: boom', ...Array(900).fill(0).map((_, i) => `more ${i}`)].join('\n'), 3000);
  assert.ok(s.length < 3400); assert.match(s, /boom/); assert.match(s, /more 899/);
  assert.match(readFileSync(s.match(/full output: (.*)\]/)[1], 'utf8'), /line 450 ok/);
  assert.equal(squeeze('\x1b[31mred\x1b[0m\n10%\r50%\rdone\nx\nx\nx\nx'), 'red\ndone\nx\n[previous line x4]');
});
test('exec: missing program and stdin', async () => {
  assert.equal((await exec('no-such-program-x', [])).code, 127);
  assert.equal((await exec('cat', [], { input: 'hey' })).out, 'hey');
});

test('files inside .git cannot be written, so no hook can be planted', async () => {
  const root = await project({ 'a.txt': 'x' }), t = new Toolbox({ root, env: process.env, perms: yolo(), features: {} });
  for (const p of ['.git/hooks/pre-commit', '.git/config', '.GIT/config']) assert.ok((await t.call('write', { path: p, content: 'x' })).isError, p);
  assert.ok(!(await t.call('write', { path: '.gitignore', content: 'x' })).isError);
});
