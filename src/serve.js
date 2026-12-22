// A small local server behind the phone app and "onnie app". Everything needs a secret token,
// because any program or web page on the same device can reach a localhost port.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLIS, resolveCli } from './backends.js';
import { loadConfig, record, saveConfig } from './config.js';
import { Repo } from './git.js';
import { PROVIDERS, resolveApi } from './providers.js';
import { listFiles } from './repo.js';
import { plan } from './setup.js';
import { solve } from './solve.js';
import { exec, onPath, squeeze } from './util.js';

const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), 'web');
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version;
const MIME = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', json: 'application/json', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', ico: 'image/x-icon', woff2: 'font/woff2', wasm: 'application/wasm', mp3: 'audio/mpeg', wav: 'audio/wav', mp4: 'video/mp4', txt: 'text/plain; charset=utf-8' };
class Bad extends Error { constructor(m, status = 400) { super(m); this.status = status; } }

/** A running task: a list of events that any number of screens can follow from any point. */
class Run {
  constructor(id, project, task) { Object.assign(this, { id, project, task, events: [], listeners: new Set(), stop: new AbortController(), asks: new Map(), done: false }); }
  emit(type, data) { const e = { n: this.events.length, type, ...data }; this.events.push(e); for (const l of this.listeners) l(e); if (type === 'done') this.done = true; }
}
class WebUI {
  constructor(run, tag = '') { this.run = run; this.tag = tag; }
  step(name, detail) { this.run.emit('step', { name, detail: String(detail ?? '').slice(0, 400), tag: this.tag }); }
  say(text) { this.run.emit('say', { text }); }
  note(text) { this.run.emit('note', { text }); }
  child(tag) { return new WebUI(this.run, tag); }
}
class WebPerms {
  constructor(run, always, auto) { this.run = run; this.always = always; this.allow = auto; this.auto = false; } // auto stays false: it would also allow leaving the project
  ask(kind, detail) {
    if (this.allow || this.always.has(kind)) return Promise.resolve(true);
    const id = randomBytes(6).toString('hex');
    return new Promise((res, rej) => {
      this.run.asks.set(id, (a) => { this.run.asks.delete(id); if (a === 'always') this.always.add(kind); this.run.emit('answered', { id, answer: a }); res(a === 'yes' || a === 'always'); });
      this.run.stop.signal.addEventListener('abort', () => rej(this.run.stop.signal.reason), { once: true });
      this.run.emit('ask', { id, kind, detail });
    });
  }
}

export async function serve({ port = 8777, token = process.env.ONNIE_TOKEN || randomBytes(18).toString('base64url'), home, only, host = '127.0.0.1' } = {}) {
  home = path.resolve(home ?? path.join(os.homedir(), 'onnie-projects'));
  if (!only) mkdirSync(home, { recursive: true });
  const runs = new Map(), active = new Map(), talk = new Map(), approvals = new Map(), previewKey = randomBytes(12).toString('base64url');
  const dirOf = (name) => {
    if (only) { if (name !== path.basename(only)) throw new Bad('No such project.', 404); return realpathSync(only); }
    if (typeof name !== 'string' || !/^[\w][\w .-]{0,63}$/.test(name) || !existsSync(path.join(home, name))) throw new Bad('No such project.', 404);
    return realpathSync(path.join(home, name));
  };
  const inside = (root, p) => { const abs = path.resolve(root, String(p)); if (!existsSync(abs)) throw new Bad('No such file.', 404); const real = realpathSync(abs); if (real !== root && !real.startsWith(root + path.sep)) throw new Bad('Outside the project.', 403); if (path.relative(root, real).split(path.sep).includes('.git')) throw new Bad('Not shown: git\'s own files can hold passwords.', 403); return real; };
  const repoOf = async (root) => { const r = await Repo.open(root); return r && realpathSync(r.top) === root ? r : only ? r : null; };

  let clis; // asking each CLI takes a moment, so remember the answer for a while
  const cliState = async (fresh) => {
    if (clis && !fresh && Date.now() - clis.at < 60_000) return clis.list;
    const list = await Promise.all(Object.entries(CLIS).map(async ([id, c]) => {
      if (!onPath(id)) return { id, label: c.label, plan: c.plan, state: 'missing', setup: plan(id).steps.length ? `onnie setup ${id}` : c.install };
      const a = await c.auth().catch(() => false);
      return { id, label: c.label, plan: c.plan, state: a === null ? 'unknown' : a ? 'ready' : 'signed-out', login: c.login };
    }));
    clis = { at: Date.now(), list }; return list;
  };
  const projects = () => (only ? [path.basename(only)] : readdirSync(home, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name).sort((a, b) => statSync(path.join(home, b)).mtimeMs - statSync(path.join(home, a)).mtimeMs));
  const usable = (m, cfg) => typeof m === 'string' && (resolveCli(m) || resolveApi(m, cfg));

  const api = {
    async state({ fresh }) {
      const cfg = loadConfig(home);
      return { version: VERSION, projects: projects(), single: !!only, models: cfg.models ?? [], embedded: !!process.env.ONNIE_EMBEDDED, clis: process.env.ONNIE_EMBEDDED ? [] : await cliState(fresh),
        providers: Object.entries({ ...PROVIDERS, ...cfg.providers }).map(([id, p]) => ({ id, local: !!p.local, custom: !!cfg.providers?.[id], ready: !!(p.local || process.env[p.env] || cfg.keys?.[id]) })),
        runs: [...runs.values()].map((r) => ({ project: r.project, id: r.id, task: r.task })), preview: `http://${host}:${previewPort}/${previewKey}` };
    },
    async config(b) { // keys go in and never come back out
      const cfg = loadConfig(home), patch = {};
      if (b.models !== undefined) { if (!Array.isArray(b.models) || !b.models.every((m) => usable(m, cfg))) throw new Bad('Unknown model. Use a CLI name or provider/model.'); patch.models = b.models; }
      if (b.provider !== undefined) {
        if (b.baseURL) { // your own OpenAI-compatible server
          if (!/^[a-z][\w-]{0,30}$/.test(b.provider) || PROVIDERS[b.provider] || !/^https?:\/\/[^\s]+$/.test(b.baseURL)) throw new Bad('Give the server a new short name and a full address, such as http://192.168.1.5:8000/v1.');
          patch.providers = { ...cfg.providers, [b.provider]: { baseURL: b.baseURL.replace(/\/+$/, ''), local: true, key: b.key?.trim() || undefined } };
        } else { if (!{ ...PROVIDERS, ...cfg.providers }[b.provider]) throw new Bad('Unknown provider.'); const keys = { ...cfg.keys }; if (b.key) keys[b.provider] = String(b.key).trim(); else delete keys[b.provider]; patch.keys = keys; }
      }
      saveConfig(patch); talk.clear(); return { ok: true };
    },
    async models({ provider }) {
      const p = resolveApi(`${provider}/x`, loadConfig(home)); if (!p) throw new Bad('Unknown provider.');
      const auth = !p.key ? {} : p.kind === 'anthropic' ? { 'x-api-key': p.key, 'anthropic-version': '2023-06-01' } : { authorization: `Bearer ${p.key}` };
      const r = await fetch(`${p.baseURL ?? 'https://api.anthropic.com/v1'}/models`, { headers: auth, signal: AbortSignal.timeout(20_000) }).catch((e) => { throw new Bad(`Could not reach ${provider}: ${e.cause?.code ?? e.message}`, 502); });
      if (!r.ok) throw new Bad(r.status === 401 || r.status === 403 ? `${provider} did not accept the key.` : `${provider} answered ${r.status}.`, 502);
      return { models: ((await r.json()).data ?? []).map((m) => ({ id: m.id, free: String(m.id).endsWith(':free') || (m.pricing && Number(m.pricing.prompt) === 0 && Number(m.pricing.completion) === 0) || false })) };
    },
    async create({ name, clone }) {
      if (only) throw new Bad('This window is tied to one project.');
      name = String(name || (clone ?? '').split('/').at(-1)?.replace(/\.git$/, '') || '').trim();
      if (!/^[\w][\w .-]{0,63}$/.test(name)) throw new Bad('Use letters, numbers, spaces, dots or dashes in the name.');
      const dir = path.join(home, name); if (existsSync(dir)) throw new Bad('A project with that name already exists.');
      if (clone) {
        if (!/^https:\/\/[\w.-]+\/[\w./~-]+$/.test(clone)) throw new Bad('Use a full https:// address.');
        const r = await exec('git', ['clone', '--depth', '50', '--', clone, dir], { cwd: home, timeout: 600_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
        if (r.code) throw new Bad(`Could not download it: ${squeeze(r.err, 300)}`);
      } else { mkdirSync(dir); await exec('git', ['init', '-q', '-b', 'main'], { cwd: dir }); }
      return { name };
    },
    async files({ project }) { const root = dirOf(project); return { files: (await listFiles(root)).slice(0, 2000) }; },
    async file({ project, path: p }) { const f = inside(dirOf(project), p); if (statSync(f).size > 500_000) throw new Bad('Too big to show here.'); return { text: readFileSync(f, 'utf8') }; },
    async save({ project, path: p, text }) { const root = dirOf(project); writeFileSync(inside(root, p), String(text)); return { ok: true }; },
    async task(b) {
      const root = dirOf(b.project), cfg = loadConfig(root); if (active.has(b.project)) throw new Bad('A task is already running in this project.', 409);
      const models = b.models?.length ? b.models : cfg.models; if (!models?.length) throw new Bad('Choose a model first.');
      if (!models.every((m) => usable(m, cfg))) throw new Bad('Unknown model.');
      const task = String(b.task ?? '').trim(); if (!task) throw new Bad('Say what you want done.');
      if (b.effort) cfg.effort = b.effort;
      const run = new Run(randomBytes(8).toString('hex'), b.project, task); runs.set(run.id, run); active.set(b.project, run);
      if (runs.size > 40) runs.delete(runs.keys().next().value);
      const always = approvals.get(b.project) ?? new Set(); approvals.set(b.project, always);
      const kept = talk.get(b.project), runner = kept?.key === models.join() ? kept.runner : undefined, ui = new WebUI(run);
      const features = b.careful ? { careful: true } : {};
      solve(models, task, { root, signal: run.stop.signal, ui, runner, opts: { cfg, features, checks: cfg.checks, approvals: new Map(), perms: new WebPerms(run, always, !!b.auto), keep: true } }).then((r) => {
        if (r.runner && r.attempts.length === 1 && ['passed', 'unchecked', 'answered', 'failed'].includes(r.status)) { if (kept && kept.runner !== r.runner) kept.runner.close?.(); talk.set(b.project, { key: models.join(), runner: r.runner }); } else { r.runner?.close?.(); if (kept) kept.runner.close?.(); talk.delete(b.project); }
        record(r);
        const { runner: _, tree, attempts, failure, ...out } = r;
        return out;
      }, (e) => ({ status: run.stop.signal.aborted ? 'cancelled' : 'error', error: e.message })).then((result) => { active.delete(b.project); run.emit('done', { result }); });
      return { id: run.id };
    },
    async answer({ run, id, answer }) { const f = runs.get(run)?.asks.get(id); if (!f) throw new Bad('That question is no longer open.', 404); f(answer); return { ok: true }; },
    async stop({ run }) { runs.get(run)?.stop.abort(new Error('stopped')); return { ok: true }; },
    async fresh({ project }) { dirOf(project); talk.get(project)?.runner.close?.(); talk.delete(project); for (const [id, r] of runs) if (r.project === project && r.done) runs.delete(id); return { ok: true }; },
    async undo({ project }) {
      const root = dirOf(project); if (active.has(project)) throw new Bad('Stop the running task first.', 409);
      const repo = await repoOf(root), u = repo && (await repo.undo()); return { files: u ? u.files.map((f) => f.file) : null };
    },
    async diff({ project }) {
      const repo = await repoOf(dirOf(project)); if (!repo) return { diff: '', files: [] };
      const [ref] = await repo.refs(); if (!ref) return { diff: '', files: [] };
      const now = await repo.tree(); return { diff: (await repo.diff(`${ref}^{tree}`, now)).slice(0, 400_000), files: await repo.changed(`${ref}^{tree}`, now) };
    },
  };

  const eq = (a) => { const x = Buffer.from(String(a ?? '')), y = Buffer.from(token); return x.length === y.length && timingSafeEqual(x, y); };
  const send = (res, code, data, type = 'application/json') => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' }); res.end(type === 'application/json' ? JSON.stringify(data) : data); };
  const local = (req) => /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(req.headers.host ?? '') || host !== '127.0.0.1'; // stops DNS rebinding

  const server = http.createServer(async (req, res) => {
    try {
      if (!local(req)) throw new Bad('Wrong host.', 403);
      const url = new URL(req.url, 'http://x');
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': MIME.html, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
          'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'" });
        return res.end(readFileSync(path.join(WEB, 'index.html')));
      }
      const asset = req.method === 'GET' && { '/app.js': 'js', '/app.css': 'css', '/icon.svg': 'svg' }[url.pathname];
      if (asset) return send(res, 200, readFileSync(path.join(WEB, url.pathname.slice(1))), MIME[asset]);
      if (!url.pathname.startsWith('/api/')) throw new Bad('Not found.', 404);
      if (!eq((req.headers.authorization ?? '').replace(/^Bearer /, ''))) throw new Bad('This window is not connected. Open the link Onnie printed.', 401);
      const name = url.pathname.slice(5);
      if (name === 'events') {
        const run = runs.get(url.searchParams.get('run')); if (!run) throw new Bad('That task is gone.', 404);
        res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
        const write = (e) => { res.write(`${JSON.stringify(e)}\n`); if (e.type === 'done') res.end(); };
        const from = Number(url.searchParams.get('from') ?? 0);
        run.listeners.add(write); const beat = setInterval(() => res.write('\n'), 15_000);
        res.on('close', () => { run.listeners.delete(write); clearInterval(beat); });
        for (const e of run.events.slice(from)) write(e);
        return;
      }
      if (name === 'zip') {
        const project = url.searchParams.get('project'), root = dirOf(project), repo = await Repo.open(root); if (!repo) throw new Bad('Not a git project.');
        const r = await exec('sh', ['-c', 'git archive --format=zip -o "$0" "$1"', path.join(os.tmpdir(), `onnie-${process.pid}.zip`), await repo.tree()], { cwd: root });
        if (r.code) throw new Bad('Could not pack the project.', 500);
        res.writeHead(200, { 'content-type': 'application/zip', 'content-disposition': `attachment; filename="${project.replace(/[^\w.-]/g, '-')}.zip"` });
        return createReadStream(path.join(os.tmpdir(), `onnie-${process.pid}.zip`)).pipe(res);
      }
      if (!Object.hasOwn(api, name)) throw new Bad('Not found.', 404);
      let body = Object.fromEntries(url.searchParams);
      if (req.method === 'POST') { let s = ''; for await (const c of req) { s += c; if (s.length > 2_000_000) throw new Bad('Too large.', 413); } try { body = JSON.parse(s || '{}'); } catch { throw new Bad('Bad request.'); } } else if (!['state', 'models', 'files', 'file', 'diff'].includes(name)) throw new Bad('Use POST.', 405);
      send(res, 200, await api[name](body));
    } catch (e) { if (!res.headersSent) send(res, e.status ?? 500, { error: e.message }); else res.end(); }
  });

  // Pages a model wrote run here: another port is another origin, so they cannot use the controls above.
  const preview = http.createServer((req, res) => {
    try {
      if (!local(req)) throw new Bad('Wrong host.', 403);
      const [, key, project, ...rest] = decodeURIComponent(new URL(req.url, 'http://x').pathname).split('/');
      if (key !== previewKey) throw new Bad('Not found.', 404);
      let f = inside(dirOf(project), rest.join('/') || '.'); if (statSync(f).isDirectory()) f = path.join(f, 'index.html');
      if (!existsSync(f) || /(^|\/)\.(git|env)/.test(rest.join('/'))) throw new Bad('Not found.', 404);
      res.writeHead(200, { 'content-type': MIME[path.extname(f).slice(1)] ?? 'application/octet-stream', 'cache-control': 'no-store' }); createReadStream(f).pipe(res);
    } catch (e) { res.writeHead(e.status ?? 500, { 'content-type': 'text/plain' }); res.end(e.message); }
  });
  let previewPort;
  await new Promise((ok, no) => preview.once('error', no).listen(0, host, ok)); previewPort = preview.address().port;
  await new Promise((ok, no) => server.once('error', no).listen(port, host, ok));
  return { url: `http://${host}:${server.address().port}/#${token}`, port: server.address().port, token, close: () => { for (const r of active.values()) r.stop.abort(new Error('stopped')); for (const t of talk.values()) t.runner.close?.(); server.closeAllConnections(); preview.closeAllConnections(); server.close(); preview.close(); } };
}
