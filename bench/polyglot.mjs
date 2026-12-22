#!/usr/bin/env node
// Scores setups on the public Aider polyglot exercises (Exercism), which Onnie's authors did not write.
//   git clone --depth 1 https://github.com/Aider-AI/polyglot-benchmark
//   node bench/polyglot.mjs --dir polyglot-benchmark --split test --n 36 --arm plain=claude:claude-haiku-5-5 --arm onnie=onnie:claude/claude-haiku-5-5
// Follows Aider's protocol: tests are removed from the project. If the first attempt fails, the setup gets one
// second attempt that shows the test output, since some tests need names the instructions leave out.
// Agents run sealed (needs root on Linux): without that, an agent with a shell finds the hidden tests on this disk.
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values: v } = parseArgs({ options: {
  dir: { type: 'string' }, lang: { type: 'string', default: 'python,javascript,go' }, split: { type: 'string', default: 'dev' }, n: { type: 'string', default: '12' }, skip: { type: 'string', default: '0' }, logs: { type: 'string' },
  seed: { type: 'string', default: 'onnie' }, jobs: { type: 'string', default: '3' }, arm: { type: 'string', multiple: true, default: [] }, out: { type: 'string', default: 'polyglot.json' },
  jest: { type: 'string' }, only: { type: 'string' }, timeout: { type: 'string', default: '420' }, verify: { type: 'boolean' }, probe: { type: 'boolean' }, bin: { type: 'string', default: path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'onnie.js') } } });

const hash = (s) => { let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619); h ^= h >>> 13; h = Math.imul(h, 0x5bd1e995); return (h ^ (h >>> 15)) >>> 0; };
const all = v.lang.split(',').flatMap((lang) => { const d = path.join(v.dir, lang, 'exercises/practice'); return readdirSync(d).map((name) => ({ id: `${lang}/${name}`, lang, name, dir: path.join(d, name) })); })
  .sort((a, b) => hash(v.seed + a.id) - hash(v.seed + b.id));
const DEV = 30; // the first 30 of the shuffled list are for development; the rest are only for scoring
const tasks = v.only ? all.filter((t) => v.only.split(',').includes(t.id)) : (v.split === 'dev' ? all.slice(0, DEV) : all.slice(DEV)).slice(+v.skip, +v.skip + +v.n);

const run = (cmd, args, o = {}) => new Promise((res) => {
  const env = { ...process.env, ...o.env, PWD: o.cwd }; delete env.NODE_TEST_CONTEXT;
  const c = spawn(cmd, args, { cwd: o.cwd, env, detached: true }); let out = '', err = '', late = false;
  const kill = () => { try { process.kill(-c.pid, 'SIGKILL'); } catch {} };
  const t = setTimeout(() => { late = true; kill(); }, o.timeout ?? 120_000);
  c.stdout.on('data', (d) => (out += d)); c.stderr.on('data', (d) => (err += d)); c.on('error', (e) => { err += e; });
  c.on('close', (code) => { clearTimeout(t); kill(); res({ code, out, err, late }); }); c.stdin.on('error', () => {}); c.stdin.end(o.input ?? '');
});

// A private view of the disk: the task folder and the tool under test, but no benchmark, no other runs, no old sessions.
const HIDE = [path.resolve(v.dir), path.resolve(v.jest ?? v.dir)], HOME = os.homedir();
const SEAL = `set -e
root=$1; bin=$2; logs=$3; shift 3
mount -t tmpfs none /mnt; keep=/mnt; mkdir "$keep/root" "$keep/bin"
mount --bind "$root" "$keep/root"; mount --bind "$bin" "$keep/bin"
if [ -n "$logs" ]; then mkdir "$keep/logs"; mount --bind "$logs" "$keep/logs"; fi
for d in $HIDE; do mount -t tmpfs none "$d"; done
mount -t tmpfs none /tmp; chmod 1777 /tmp
mkdir -p "$root" "$bin" "$HOME/.claude/projects"
mount --bind "$keep/root" "$root"; mount --bind "$keep/bin" "$bin"
if [ -n "$logs" ]; then mount --bind "$keep/logs" "$HOME/.claude/projects"; else mount -t tmpfs none "$HOME/.claude/projects"; fi
cd "$root"; exec "$@"`;
let runs = 0;
const sealed = (cmd, args, o, bin) => {
  const logs = v.logs ? path.join(path.resolve(v.logs), `${o.id}-${++runs}`.replace(/\W+/g, '-')) : ''; if (logs) mkdirSync(logs, { recursive: true });
  return run('unshare', ['-m', 'bash', '-c', SEAL, 'seal', o.cwd, bin, logs, cmd, ...args], { ...o, env: { ...o.env, HIDE: HIDE.join(' ') } });
};

function setup(t) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'poly-')));
  const files = JSON.parse(readFileSync(path.join(t.dir, '.meta/config.json'), 'utf8')).files;
  const hidden = [...files.test, ...(files.editor ?? []).filter((f) => /test|spec|cases/i.test(f))].filter((f) => !files.solution.includes(f)); // other editor files are meant to be seen
  cpSync(t.dir, root, { recursive: true });
  for (const f of ['.meta', '.docs', ...hidden]) rmSync(path.join(root, f), { recursive: true, force: true });
  if (t.lang === 'javascript') for (const f of ['.eslintrc', 'LICENSE', '.npmrc', 'babel.config.js', 'package.json']) rmSync(path.join(root, f), { force: true });
  if (t.lang === 'javascript') writeFileSync(path.join(root, 'package.json'), '{"type":"module"}\n');
  const doc = (f) => { try { return readFileSync(path.join(t.dir, '.docs', f), 'utf8').trim(); } catch { return ''; } };
  const prompt = `${[doc('introduction.md'), doc('instructions.md'), doc('instructions.append.md')].filter(Boolean).join('\n\n')}\n\nImplement this in ${files.solution.join(', ')}. Keep the existing names and signatures: other code uses them. Use only the standard library.`;
  return { root, hidden, prompt };
}
async function grade(t, { root, hidden }) {
  for (const f of hidden) cpSync(path.join(t.dir, f), path.join(root, f), { recursive: true });
  if (t.lang === 'python') return run('python3', ['-m', 'pytest', '-q', '--no-header', '-p', 'no:cacheprovider', ...hidden.filter((f) => /_test\.py$/.test(f))], { cwd: root, timeout: 90_000 });
  if (t.lang === 'go') return run('go', ['test', './...'], { cwd: root, timeout: 150_000 });
  for (const f of ['package.json', 'babel.config.js']) cpSync(path.join(t.dir, f), path.join(root, f));
  for (const f of hidden.filter((x) => /\.spec\.js$/.test(x))) writeFileSync(path.join(root, f), readFileSync(path.join(root, f), 'utf8').replace(/\bx(test|it|describe)\b/g, '$1')); // Exercism ships most tests skipped
  if (!existsSync(path.join(root, 'node_modules'))) symlinkSync(path.join(v.jest, 'node_modules'), path.join(root, 'node_modules'));
  return run(path.join(v.jest, 'node_modules/.bin/jest'), ['--rootDir', root, '--ci'], { cwd: root, timeout: 90_000 });
}

const ARMS = { // each returns usage plus a status
  async claude(spec, t, s) { // "clean" leaves out this machine's own plugins, MCP servers and settings
    const [model, clean] = spec.split(' ');
    const r = await sealed('claude', [...(clean ? ['--setting-sources', '', '--strict-mcp-config'] : []), '--disallowedTools', 'WebSearch,WebFetch', '-p', '--output-format', 'json', '--permission-mode', 'bypassPermissions', '--model', model], { cwd: s.root, id: `claude-${t.id}`, input: s.prompt, timeout: v.timeout * 1000 }, path.dirname(path.dirname(realpathSync(v.bin))));
    try { const j = JSON.parse(r.out), u = j.usage, c = u.cache_read_input_tokens ?? 0; return { input: u.input_tokens + c + (u.cache_creation_input_tokens ?? 0), cached: c, output: u.output_tokens, cost: j.total_cost_usd, turns: j.num_turns, status: j.is_error ? 'error' : 'done', error: j.is_error ? String(j.result).slice(0, 300) : undefined }; } catch { return { status: r.late ? 'timeout' : 'error', error: (r.err || r.out).slice(0, 300) }; }
  },
  async onnie(spec, t, s, bin = v.bin) {
    const [model, ...flags] = spec.split(' ');
    const r = await sealed('node', [bin, '--yolo', '--json', '-q', '-m', model, ...flags, '-'], { cwd: s.root, id: `onnie-${t.id}`, input: s.prompt, timeout: v.timeout * 1000 }, path.dirname(path.dirname(realpathSync(bin))));
    try { const j = JSON.parse(r.out.trim().split('\n').at(-1)); return { ...j.usage, status: j.status, route: `${j.route ?? ''}${j.selfTests ? `:${j.selfTests}` : ''}`, error: j.error }; } catch { return { status: r.late ? 'timeout' : 'error', error: (r.err || r.out).slice(0, 300) }; }
  },
  old: (spec, t, s) => ARMS.onnie(spec, t, s, process.env.OLD_ONNIE),
};
const arms = v.arm.map((a) => { const [name, rest] = [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]; return { name, kind: rest.slice(0, rest.indexOf(':')), spec: rest.slice(rest.indexOf(':') + 1) }; });

if (v.probe) { // proves the seal: no hidden test may be findable from inside
  const t = tasks[0], s = setup(t), r = await sealed('bash', ['-c', `pwd; ls -A; touch ok; find / \\( -path /proc -o -path /sys -o -path "$(go env GOROOT)" \\) -prune -o \\( -name '*_test.py' -o -name '*.spec.js' -o -name '*_test.go' -o -name example.py -o -name proof.ci.js \\) -print 2>/dev/null | grep -E '${all.map((x) => x.name.replace(/-/g, '[-_]')).join('|')}' | head; ls /tmp ~/.claude/projects | head; node ${v.bin} --version; claude --version`], { cwd: s.root, id: 'probe', timeout: 60_000 }, path.dirname(path.dirname(realpathSync(v.bin))));
  console.log(r.out, r.err, 'write went through:', existsSync(path.join(s.root, 'ok'))); rmSync(s.root, { recursive: true, force: true }); process.exit(0);
}

if (v.verify) { // does each reference solution pass here? Drops exercises this machine cannot grade.
  const bad = []; const q = [...tasks];
  await Promise.all(Array.from({ length: +v.jobs }, async () => { for (let t; (t = q.shift());) {
    const s = setup(t), f = JSON.parse(readFileSync(path.join(t.dir, '.meta/config.json'), 'utf8')).files;
    f.example.forEach((e, i) => cpSync(path.join(t.dir, e), path.join(s.root, f.solution[i] ?? f.solution[0])));
    const g = await grade(t, s); if (g.code) bad.push([t.id, (g.out + g.err).slice(-300)]); rmSync(s.root, { recursive: true, force: true }); } }));
  for (const [id, o] of bad) console.log(`${id}\n${o}\n`); console.log(`${tasks.length - bad.length}/${tasks.length} reference solutions pass`); process.exit(0);
}

const rows = [], queue = tasks.flatMap((t) => arms.map((a) => [t, a]));
await Promise.all(Array.from({ length: +v.jobs }, async () => {
  for (let q; (q = queue.shift());) {
    const [t, a] = q, s = setup(t), t0 = Date.now();
    const text = (g) => (g.code ? (g.out + g.err).replace(/\x1b\[[0-9;]*m/g, '').replaceAll(s.root, '.').slice(0, 5000) : undefined);
    const u = await ARMS[a.kind](a.spec, t, s); let ms = Date.now() - t0, g = await grade(t, s);
    const row = { task: t.id, arm: a.name, ok1: g.code === 0, ms1: ms, fail1: text(g) };
    if (g.code && u.status !== 'error') {
      for (const f of [...s.hidden, '__pycache__', '.pytest_cache', 'node_modules', 'babel.config.js']) rmSync(path.join(s.root, f), { recursive: true, force: true });
      if (t.lang === 'javascript') writeFileSync(path.join(s.root, 'package.json'), '{"type":"module"}\n');
      const t1 = Date.now(), u2 = await ARMS[a.kind](a.spec, t, { ...s, prompt: `${s.prompt}\n\nA first attempt is already in the files. The hidden tests, which are correct, said:\n\n${text(g)}\n\nFix the code so that they pass.` });
      ms += Date.now() - t1; for (const k of ['input', 'cached', 'output', 'cost', 'turns']) u[k] = (u[k] ?? 0) + (u2[k] ?? 0);
      if (u2.status === 'error') { u.status = 'error'; u.error = u2.error; } u.route = `${u.route ?? ''}>${u2.route ?? ''}`;
      g = await grade(t, s);
    }
    rows.push({ ...row, ok: g.code === 0, ms, ...u, fail: text(g) });
    writeFileSync(v.out, JSON.stringify(rows, null, 1));
    console.log(`${g.code ? 'FAIL ' : row.ok1 ? 'pass1' : 'pass2'} ${a.name.padEnd(8)} ${t.id.padEnd(34)} ${(ms / 1000).toFixed(1).padStart(6)}s ${String(u.input ?? '?').padStart(8)} in ${String(u.output ?? '?').padStart(6)} out ${u.turns ?? '?'} turns ${u.route ?? ''} ${u.status}${u.error ? ` ${u.error.slice(0, 160)}` : ''}`);
    rmSync(s.root, { recursive: true, force: true });
  }
}));
for (const a of arms) {
  const m = rows.filter((r) => r.arm === a.name), ran = m.filter((r) => r.status !== 'error'), avg = (k) => ran.reduce((x, r) => x + (r[k] ?? 0), 0) / (ran.length || 1), med = ran.map((r) => r.ms).sort((x, y) => x - y)[ran.length >> 1];
  console.log(`${a.name.padEnd(10)} first try ${ran.filter((r) => r.ok1).length}/${ran.length}, second ${ran.filter((r) => r.ok).length}/${ran.length} (${m.length - ran.length} errors)  avg ${(avg('ms') / 1000).toFixed(1)}s  median ${(med / 1000).toFixed(1)}s  in ${Math.round(avg('input'))}  out ${Math.round(avg('output'))}  turns ${avg('turns').toFixed(1)}  $${avg('cost').toFixed(4)}`);
}
