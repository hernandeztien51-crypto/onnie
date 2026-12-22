import './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '../src/serve.js';
import { plan, shim } from '../src/setup.js';
import { fakeModel, PKG, project } from './helpers.js';

const BIN = fileURLToPath(new URL('../bin/onnie.js', import.meta.url));
const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'onnie-a-'));
async function app(m) {
  const home = tmp(), s = await serve({ port: 0, home }), base = `http://127.0.0.1:${s.port}`, h = { authorization: `Bearer ${s.token}` };
  const get = async (p) => { const r = await fetch(`${base}/api/${p}`, { headers: h }); return { code: r.status, ...(await r.json()) }; };
  const post = async (p, b) => { const r = await fetch(`${base}/api/${p}`, { method: 'POST', headers: h, body: JSON.stringify(b) }); return { code: r.status, ...(await r.json()) }; };
  if (m) { await post('config', { provider: `m${s.port}`, baseURL: m.url }); await post('config', { models: [`m${s.port}/x`] }); }
  const events = async (id, on) => { const r = await fetch(`${base}/api/events?run=${id}&from=0`, { headers: h }), all = []; let buf = ''; for await (const c of r.body) { buf += Buffer.from(c); const l = buf.split('\n'); buf = l.pop(); for (const x of l) if (x) { const e = JSON.parse(x); all.push(e); on?.(e); } } return all; };
  return { s, home, base, h, get, post, events };
}

test('app: refuses without the token, from another host, and outside its folder', async () => {
  const a = await app();
  assert.equal((await fetch(`${a.base}/api/state`)).status, 401);
  assert.equal((await fetch(`${a.base}/api/state`, { headers: { authorization: 'Bearer nope' } })).status, 401);
  const code = await new Promise((ok) => http.get({ port: a.s.port, path: '/api/state', headers: { ...a.h, host: 'evil.example' } }, (r) => { r.resume(); ok(r.statusCode); })); assert.equal(code, 403);
  await a.post('create', { name: 'p' });
  for (const p of ['../../etc/passwd', '/etc/passwd', '.git/config']) assert.notEqual((await a.get(`file?project=p&path=${encodeURIComponent(p)}`)).code, 200, p);
  assert.notEqual((await a.post('save', { project: 'p', path: '../x', text: 'x' })).code, 200); assert.notEqual((await a.get('files?project=..')).code, 200);
  assert.notEqual((await a.post('create', { name: '../x' })).code, 200); assert.notEqual((await a.post('create', { name: 'q', clone: '--upload-pack=x' })).code, 200); a.s.close();
});
test('app: a task from question to undo', async () => {
  const m = await fakeModel([`<write path="package.json">\n${PKG}\n</write><write path="a.test.js">\nimport t from 'node:test'; t('a', () => {});\n</write><write path="index.html">\n<h1>Hi</h1>\n</write>\nMade the page.`]), a = await app(m);
  assert.equal((await a.post('create', { name: 'site' })).code, 200);
  const { id } = await a.post('task', { project: 'site', task: 'make a page' }); const seen = await a.events(id, (e) => { if (e.type === 'ask') a.post('answer', { run: id, id: e.id, answer: 'yes' }); });
  const done = seen.at(-1); assert.equal(done.type, 'done'); assert.equal(done.result.status, 'passed'); assert.ok(seen.some((e) => e.type === 'ask' && e.kind === 'check'));
  assert.match((await a.get('diff?project=site')).diff, /<h1>Hi/);
  const { preview, runs } = await a.get('state'); assert.deepEqual(runs.map((r) => r.task), ['make a page']); assert.match(await (await fetch(`${preview}/site/index.html`)).text(), /Hi/);
  assert.notEqual((await fetch(`${new URL(preview).origin}/wrong/site/index.html`)).status, 200); assert.notEqual((await fetch(`${preview}/site/..%2f..%2fx`)).status, 200);
  const zip = Buffer.from(await (await fetch(`${a.base}/api/zip?project=site`, { headers: a.h })).arrayBuffer()); assert.equal(zip.subarray(0, 2).toString(), 'PK');
  await a.post('undo', { project: 'site' }); assert.ok(!existsSync(path.join(a.home, 'site', 'index.html'))); m.close(); a.s.close();
});
test('app: saved keys are never sent back', async () => {
  const a = await app(); await a.post('config', { provider: 'groq', key: 'sk-very-secret' });
  const r = await a.get('state'); assert.ok(r.providers.find((p) => p.id === 'groq').ready); assert.doesNotMatch(JSON.stringify(r), /very-secret/); await a.post('config', { provider: 'groq', key: '' }); a.s.close();
});
test('setup: phones get a route that works there, computers get the usual one', () => {
  assert.match(plan('codex', true).steps.join(), /pkg install -y codex/); assert.match(plan('claude', true).steps.join(), /proot-distro/); assert.doesNotMatch(plan('claude', false).steps.join(), /proot/);
  assert.match(shim('claude', '/p'), /^#!\/p\/bin\/sh[\s\S]*claude "\$@"/); assert.equal(plan('nope'), null);
});

const cli = (args, { cwd = tmp(), input = '', home = tmp() } = {}) => new Promise((ok) => {
  const p = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...process.env, ONNIE_HOME: home } }); let out = '', err = '';
  p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (err += d)); p.on('close', (code) => ok({ code, out, err, home })); p.stdin.end(input);
});
test('command line: version, help, wrong flags, key and default model', async () => {
  const [v, h, bad] = await Promise.all([cli(['--version']), cli(['--help']), cli(['--nope'])]);
  assert.match(v.out, /^\d+\.\d+\.\d+/); assert.match(h.out, /onnie "fix the login bug"/); assert.equal(bad.code, 2);
  const k = await cli(['key', 'groq'], { input: 'sk-secret\n' }); assert.equal(k.code, 0); assert.doesNotMatch(k.out + k.err, /sk-secret/);
  const f = path.join(k.home, 'config.json'); assert.match(readFileSync(f, 'utf8'), /sk-secret/); assert.equal(statSync(f).mode & 0o77, 0, 'only the owner can read keys');
  assert.equal((await cli(['use', 'groq/some-model'], { home: k.home })).code, 0); assert.deepEqual(JSON.parse(readFileSync(f, 'utf8')).models, ['groq/some-model']); assert.match(readFileSync(f, 'utf8'), /sk-secret/);
});
test('command line: a whole task, as JSON, from a pipe', async () => {
  const m = await fakeModel(['<write path="a.js">\nexport const a = 2;\n</write>\nSet a to 2 as asked.']), root = await project({ 'package.json': PKG, 'a.js': 'export const a = 1;\n', 'a.test.js': "import t from 'node:test'; import s from 'node:assert'; import { a } from './a.js'; t('a', () => s.equal(a, 2));\n" }), home = tmp();
  const { writeFileSync } = await import('node:fs'); writeFileSync(path.join(home, 'config.json'), JSON.stringify({ providers: { fake: { baseURL: m.url, local: true } }, models: ['fake/m'] }));
  const r = await cli(['--json', '-q', '--check', 'npm test --silent'], { cwd: root, input: 'make a 2', home }); assert.equal(r.code, 0, r.err); const j = JSON.parse(r.out); assert.equal(j.status, 'passed'); assert.deepEqual(j.changed, ['a.js']);
  assert.equal((await cli(['undo'], { cwd: root, home })).code, 0); assert.match(readFileSync(path.join(root, 'a.js'), 'utf8'), /a = 1/); m.close();
});
