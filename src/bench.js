// Runs small coding tasks in fresh copies and grades them with tests the model never sees.
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FEATURES } from './agent.js';
import { bold, dim, fmtMs, fmtN, Perms, UI } from './ui.js';
import { solve } from './solve.js';
import { emptyUsage, exec } from './util.js';

const TASKS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bench', 'tasks');
export const BARE = Object.fromEntries([...FEATURES, 'careful'].map((f) => [f, false]));

export const loadTasks = (dir = TASKS) => readdirSync(dir).sort().map((name) => ({ name, dir: path.join(dir, name), ...JSON.parse(readFileSync(path.join(dir, name, 'task.json'), 'utf8')) }));

export async function setup(task) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'onnie-bench-')));
  cpSync(path.join(task.dir, 'repo'), root, { recursive: true });
  const env = { ...process.env, GIT_AUTHOR_NAME: 'b', GIT_AUTHOR_EMAIL: 'b@localhost', GIT_COMMITTER_NAME: 'b', GIT_COMMITTER_EMAIL: 'b@localhost' };
  await exec('bash', ['-c', 'git init -q && git add -A && git commit -qm start'], { cwd: root, env });
  return root;
}
export async function grade(task, root) {
  cpSync(path.join(task.dir, 'hidden'), root, { recursive: true });
  const r = await exec('bash', ['-c', task.verify], { cwd: root, timeout: 60_000 });
  return { ok: r.code === 0, output: r.all };
}

async function one(task, conf, cfg, signal) {
  const root = await setup(task), t0 = Date.now();
  try {
    let r;
    const ui = new UI({ quiet: true });
    try { r = await solve([conf.model], task.prompt, { root, signal, ui, opts: { cfg, perms: new Perms({ auto: true, ui }), features: conf.features } }); } catch (e) { r = { status: 'error', error: e.message, usage: emptyUsage() }; }
    const ms = Date.now() - t0;
    const g = await grade(task, root);
    return { task: task.name, conf: conf.name, ok: g.ok, status: r.status, error: r.error, ms, ...r.usage, grade: g.ok ? undefined : g.output.slice(-1500) };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

export async function bench({ v, cfg, features, ui }) {
  if (!v.model?.length) throw new Error('Pick at least one model with -m.');
  const only = v.tasks?.split(',');
  const tasks = loadTasks().filter((t) => !only || only.includes(t.name));
  if (!tasks.length) throw new Error(`No such task. Tasks: ${loadTasks().map((t) => t.name).join(', ')}`);
  const confs = v.model.flatMap((model) => [
    { name: `onnie ${model}${v.off ? ` (no ${v.off})` : ''}`, model, features },
    ...(v.bare ? [{ name: `bare  ${model}`, model, features: BARE }] : []),
  ]);
  const runs = Math.max(1, parseInt(v.runs ?? '1', 10)), jobs = Math.max(1, parseInt(v.jobs ?? '2', 10));
  const queue = [];
  for (let n = 0; n < runs; n++) for (const t of tasks) for (const c of confs) queue.push([t, c]);
  const rows = [];
  await Promise.all(Array.from({ length: Math.min(jobs, queue.length) }, async () => {
    for (let q; (q = queue.shift());) {
      const r = await one(q[0], q[1], cfg);
      rows.push(r);
      if (v.out) { mkdirSync(path.dirname(path.resolve(v.out)), { recursive: true }); writeFileSync(v.out, JSON.stringify(rows, null, 2)); } // as we go, so a stopped run keeps its results
      ui.say(`${r.ok ? 'pass' : r.status === 'error' ? 'ERR ' : 'FAIL'}  ${r.task.padEnd(14)} ${r.conf}  ${dim(`${fmtMs(r.ms)}, ${fmtN(r.input)} in, ${fmtN(r.output)} out, ${r.turns} turns${r.error ? `, ${r.error.slice(0, 140)}` : ''}`)}`);
    }
  }));
  if (v.json) console.log(JSON.stringify(rows)); else {
    const line = (...c) => console.log(c.map((x, i) => (i ? String(x).padStart(9) : String(x).padEnd(52))).join(' '));
    line(bold('setup'), 'passed', 'errors', 'in', 'uncached', 'out', 'turns', 'time');
    for (const c of confs) {
      const mine = rows.filter((r) => r.conf === c.name), ran = mine.filter((r) => r.status !== 'error');
      const avg = (f) => (ran.length ? ran.reduce((s, r) => s + f(r), 0) / ran.length : 0);
      line(c.name, `${ran.filter((r) => r.ok).length}/${ran.length}`, mine.length - ran.length, fmtN(avg((r) => r.input)), fmtN(avg((r) => r.input - r.cached)), fmtN(avg((r) => r.output)), avg((r) => r.turns).toFixed(1), fmtMs(avg((r) => r.ms)));
    }
    console.log(dim('Averages per task. Runs that errored (rate limits, sign-in) are counted apart, not as failures.'));
  }
  return 0;
}
