import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { CLIS, FREEBUFF_NOTE, resolveCli } from './backends.js';
import { runChecks } from './checks.js';
import { appToken, history, loadConfig, record, saveConfig } from './config.js';
import { Repo } from './git.js';
import { PROVIDERS, resolveApi, scrubbedEnv } from './providers.js';
import { brief } from './repo.js';
import { plan, setup } from './setup.js';
import { findChecks, solve } from './solve.js';
import { bold, cyan, dim, fmtMs, fmtN, fmtUsage, green, Perms, prompt, red, secret, UI, useReader, yellow } from './ui.js';
import { estTokens, exec, termux } from './util.js';

const HELP = `${bold('onnie')}: one coding agent for every subscription, CLI and API key you have

  onnie "fix the login bug"          do a task here
  onnie                              interactive session
  onnie app [--here]                 the touch-friendly window, in your browser (--here: this folder only)
  onnie doctor                       what is installed, signed in and ready
  onnie setup claude                 install a CLI the right way for this machine, phones included
  onnie use claude                   set your default model
  onnie key openrouter               save an API key on this device
  onnie undo                         put files back as they were before the last task
  onnie stats                        pass rate, tokens and time per model
  onnie models openrouter [--free]   list a provider's models
  onnie map "task"                   show the context Onnie would send, for free
  onnie freebuff "task"              prepare a brief, open Freebuff yourself, then check the result
  onnie bench -m A -m B              measure models and settings on the same tasks

Models are a CLI (claude, codex, opencode, gemini, copilot, or claude/MODEL) or provider/model.

  -m, --model X       model to use; repeat it to hand over to the next one when a model fails
      --race          run all the -m models at once and keep the first that passes the checks
      --best          with --race: let all finish, keep the smallest change that passes
      --check CMD     how to verify the work (repeatable; found automatically otherwise)
      --no-check      do not verify
      --careful       a second pass writes independent tests. Slower, and rarely better on small tasks
      --effort LEVEL  reasoning effort, passed to the model
      --max-turns N   step limit for the built-in agent (default 80)
      --off LIST      turn features off: fast,brief,squeeze,dedupe,syntax,compact,loopguard,prompt,verify,lean
                      (fast = answer in one reply when the task allows it, instead of step by step)
                      (lean = run Claude Code without your MCP servers, skills and extra tools)
      --yolo          never ask, and allow paths outside the project. For containers and throwaway copies
      --json          print the result as JSON
  -q, --quiet         no progress output
  -C, --cwd DIR       work in another directory`;

const OPTIONS = {
  model: { type: 'string', short: 'm', multiple: true }, race: { type: 'boolean' }, best: { type: 'boolean' },
  check: { type: 'string', multiple: true }, 'no-check': { type: 'boolean' }, careful: { type: 'boolean' }, effort: { type: 'string' }, 'max-turns': { type: 'string' },
  off: { type: 'string' }, yolo: { type: 'boolean' }, json: { type: 'boolean' }, quiet: { type: 'boolean', short: 'q' },
  cwd: { type: 'string', short: 'C' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' }, debug: { type: 'boolean' },
  port: { type: 'string' }, here: { type: 'boolean' }, free: { type: 'boolean' }, runs: { type: 'string' }, jobs: { type: 'string' }, tasks: { type: 'string' }, bare: { type: 'boolean' }, out: { type: 'string' },
};

export const isTarget = (t, cfg) => !!(resolveCli(t) || resolveApi(t, cfg));

async function installed(bin) { return (await exec(bin, ['--version'], { timeout: 20_000 })).code !== 127; }

async function pickDefault(cfg) {
  if (cfg.models?.length) return cfg.models;
  for (const id of ['claude', 'codex', 'gemini', 'opencode']) if (await installed(id) && (await CLIS[id].auth())) return [id];
  throw new Error('No model set. Run "onnie doctor" to see your options, then "onnie use MODEL".');
}

/** First start in a terminal: help choose a model instead of stopping with an error. */
async function welcome(cfg) {
  console.log(`${bold('Welcome to Onnie.')} Choose what it should use. You can change this later with "onnie use".\n`);
  const have = []; for (const id of Object.keys(CLIS)) if (await installed(id)) have.push(id);
  const keys = Object.entries(PROVIDERS).filter(([, p]) => !p.local).map(([id]) => id);
  if (have.length) console.log(`  Installed here: ${have.join(', ')}`);
  console.log(`  With an API key: ${keys.join(', ')}\n  Your Claude, ChatGPT, Gemini or Copilot plan: leave this empty, then run "onnie setup claude" (or codex, gemini, copilot)\n`);
  const a = (await prompt('Name: ')).trim();
  if (!a) return null;
  if (have.includes(a)) { if ((await CLIS[a].auth()) === false) throw new Error(`Sign in first: ${CLIS[a].login}`); saveConfig({ models: [a] }); return [a]; }
  if (!keys.includes(a)) throw new Error(`"${a}" is not in that list.`);
  if (!resolveApi(`${a}/x`, cfg)?.key) await saveKey(a, cfg);
  Object.assign(cfg, loadConfig(process.cwd()));
  if (!resolveApi(`${a}/x`, cfg)?.key) return null;
  console.log(dim(`To see its models, run "onnie models ${a}" in another window.`));
  const m = (await prompt('Model: ')).trim().replace(new RegExp(`^${a}/`), '');
  if (!m) return null;
  saveConfig({ models: [`${a}/${m}`] }); return [`${a}/${m}`];
}

async function doctor(cfg) {
  console.log(bold('Subscriptions and CLIs'));
  const rows = await Promise.all(Object.entries(CLIS).map(async ([id, c]) => {
    if (!(await installed(id))) return `  ${dim('-')} ${id.padEnd(11)}not installed: ${termux() ? `onnie setup ${id}` : c.install}`;
    const ok = await c.auth();
    if (ok === null) return `  ${yellow('?')} ${id.padEnd(11)}installed; it cannot report sign-in. If it fails: ${c.login}`;
    return ok ? `  ${green('+')} ${id.padEnd(11)}ready  ${dim(c.plan)}` : `  ${yellow('!')} ${id.padEnd(11)}signed out: ${c.login}`;
  }));
  console.log(rows.join('\n'));
  console.log(`  ${await installed('freebuff') ? green('+') : dim('-')} ${'freebuff'.padEnd(11)}${await installed('freebuff') ? 'installed' : 'not installed: npm install -g freebuff'}  ${dim('by hand only: onnie freebuff "task"')}`);
  console.log(bold('\nAPI providers'));
  for (const [id, p] of Object.entries({ ...PROVIDERS, ...cfg.providers })) {
    if (p.local) {
      const up = await fetch(`${p.baseURL}/models`, { signal: AbortSignal.timeout(800) }).then((r) => r.ok, () => false);
      console.log(`  ${up ? green('+') : dim('-')} ${id.padEnd(11)}${up ? 'running' : 'not running'}`);
    } else {
      const k = !p.env || process.env[p.env] || cfg.keys?.[id];
      console.log(`  ${k ? green('+') : dim('-')} ${id.padEnd(11)}${k ? 'key found' : `onnie key ${id}`}`);
    }
  }
  console.log(`\nDefault: ${cfg.models?.join(' -> ') ?? dim('none, first ready CLI is used')}`);
}

async function listModels(id, cfg, free) {
  const p = resolveApi(`${id}/x`, cfg);
  if (!p) throw new Error(`Unknown provider "${id}".`);
  const auth = !p.key ? {} : p.kind === 'anthropic' ? { 'x-api-key': p.key, 'anthropic-version': '2023-06-01' } : { authorization: `Bearer ${p.key}` };
  const r = await fetch(`${p.baseURL ?? 'https://api.anthropic.com/v1'}/models`, { headers: auth, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`${id} answered ${r.status}. ${p.key ? '' : `Is ${p.env} set?`}`);
  const list = (await r.json()).data ?? [];
  const isFree = (m) => m.id.endsWith(':free') || (m.pricing && Number(m.pricing.prompt) === 0 && Number(m.pricing.completion) === 0);
  const tools = (m) => !m.supported_parameters || m.supported_parameters.includes('tools');
  for (const m of list.filter((m) => tools(m) && (!free || isFree(m)))) console.log(`${id}/${m.id}${m.context_length ? dim(`  ${fmtN(m.context_length)} context`) : ''}`);
}

function report(r, { json, ui }) {
  if (json) { const { runner, tree, ...rest } = r; console.log(JSON.stringify(rest)); return; }
  if (r.text) console.log(r.text);
  const mark = { passed: green('checks passed'), unchecked: yellow('done, not verified'), answered: green('done'), failed: red('checks still fail'), error: red('failed'), cancelled: yellow('cancelled') }[r.status];
  const lines = [`${mark}${r.status === 'passed' ? dim(` (${r.checks.join(', ')})`) : ''}  ${dim(r.target)}`];
  if (r.error) lines.push(red(r.error));
  if (r.failing?.length) lines.push(red(`failing: ${r.failing.join(', ')}`) + (r.preexisting ? dim(' (also failed before)') : ''));
  if (r.testsChanged?.length) lines.push(yellow(`existing tests were changed, please review: ${r.testsChanged.join(', ')}`));
  if (r.changed?.length) lines.push(`changed: ${r.changed.slice(0, 12).join(', ')}${r.changed.length > 12 ? ` and ${r.changed.length - 12} more` : ''}${r.notApplied ? red(' (not applied: no model passed)') : ''}`);
  lines.push(dim(fmtUsage(r.usage, r.ms)));
  process.stderr.write(`\n${lines.join('\n')}\n`);
}

async function saveKey(id, cfg) {
  let k;
  if (process.stdin.isTTY) k = await secret(`${id} API key (hidden, empty removes it): `);
  else { k = ''; for await (const c of process.stdin) k += c; }
  const keys = { ...cfg.keys }; k = k.trim();
  if (k) keys[id] = k; else delete keys[id];
  console.log(`${k ? 'Saved in' : 'Removed from'} ${saveConfig({ keys })}`);
  if (k) console.log(`See its models: onnie models ${id}    Then: onnie use ${id}/MODEL`);
}

async function undo(root, ui) {
  const repo = await Repo.open(root);
  const u = repo && (await repo.undo());
  if (!u) { console.log(repo ? 'Nothing to undo.' : 'Undo needs a git repository.'); return; }
  console.log(u.files.length ? `Restored ${u.files.length} file(s): ${u.files.map((f) => f.file).slice(0, 12).join(', ')}` : 'Files already match that point.');
  if (u.files.length) console.log(dim(`Changed your mind? git restore --source=${u.redo.slice(0, 12)} --worktree -- :/`));
}

function stats() {
  const by = new Map();
  for (const h of history()) {
    const s = by.get(h.target) ?? { n: 0, pass: 0, fail: 0, input: 0, output: 0, ms: 0 };
    s.n++; s.ms += h.ms; s.input += h.input; s.output += h.output;
    if (h.status === 'passed') s.pass++; else if (h.status === 'failed' || h.status === 'error') s.fail++;
    by.set(h.target, s);
  }
  if (!by.size) return console.log('No tasks yet.');
  console.log(['model'.padEnd(46), 'tasks', 'passed', 'failed', 'avg in', 'avg out', 'avg time'].join('  '));
  for (const [t, s] of [...by].sort((a, b) => b[1].n - a[1].n)) console.log([t.slice(0, 46).padEnd(46), String(s.n).padStart(5), String(s.pass).padStart(6), String(s.fail).padStart(6), fmtN(s.input / s.n).padStart(6), fmtN(s.output / s.n).padStart(7), fmtMs(s.ms / s.n).padStart(8)].join('  '));
}

/** Opens the real Freebuff app for a person to use. Onnie never types into it or calls its servers. */
async function freebuff(task, root, opts, ui) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error(FREEBUFF_NOTE);
  if (!(await installed('freebuff'))) throw new Error('Freebuff is not installed: npm install -g freebuff');
  const repo = await Repo.open(root), base = repo && (await repo.checkpoint());
  const checks = await findChecks(root, opts);
  if (task) {
    const b = await brief(root, task, { mapTokens: 0, preloadTokens: 0 });
    console.log(`\n${bold('Paste this into Freebuff:')}\n\n${task}${b.ranked?.length ? `\nStart with: ${b.ranked.join(', ')}` : ''}${checks.length ? `\nIt is done when this passes: ${checks.join(' && ')}` : ''}\n`);
  }
  if (!/^y/i.test(await prompt('Open Freebuff now? [y/N] '))) return;
  spawnSync('freebuff', [], { cwd: root, stdio: 'inherit' });
  if (repo) console.log(`Changed: ${(await repo.changed(base.tree, await repo.tree())).map((c) => c.file).join(', ') || 'nothing'}`);
  if (checks.length && (await opts.perms.ask('check', checks.join('  |  ')))) for (const r of await runChecks(root, checks, { env: scrubbedEnv(opts.cfg) })) console.log(`${r.ok ? green('passed') : red('failed')}  ${r.cmd}${r.ok ? '' : `\n${r.output}`}`);
}

async function repl(ctx) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  useReader(rl);
  let runner, models = ctx.models;
  let stop = null;
  const drop = () => { runner?.close?.(); runner = undefined; };
  ctx.opts.keep = true; // the model connection stays open between messages
  rl.on('SIGINT', () => { if (stop) stop.abort(new Error('stopped')); else rl.close(); });
  let open = true; rl.on('close', () => { open = false; });
  console.error(`${bold('onnie')} ${dim(`${models.join(' -> ')} · /help for commands`)}`);
  while (open) {
    let line; try { line = (await rl.question(cyan('> '))).trim(); } catch { break; }
    if (!line) continue;
    try {
      const [cmd, ...rest] = line.split(/\s+/);
      if (cmd === '/quit' || cmd === '/exit') break;
      if (cmd === '/help') { console.error('/model X [Y ...]   change model (more than one: hand over when one fails)\n/new               forget the conversation so far\n/undo  /diff       take back, or look at, the last changes\n/careful  /auto    switch careful mode, or running commands without asking, on and off\n/effort LEVEL      low, medium, high; empty resets it\n/stats  /doctor    results so far, and what is connected\n/quit              leave (Ctrl-C stops a running task)'); continue; }
      if (cmd === '/new') { drop(); console.error('Started a new conversation.'); continue; }
      if (cmd === '/careful') { ctx.opts.features.careful = ctx.opts.features.careful ? undefined : true; console.error(`Careful mode is ${ctx.opts.features.careful ? 'on' : 'off'}.`); continue; }
      if (cmd === '/auto') { const a = ctx.opts.perms.always, on = !a.has('run'); for (const k of ['run', 'check', 'selftest']) if (on) a.add(k); else a.delete(k); console.error(on ? 'Commands now run without asking, inside this project.' : 'Asking before each command again.'); continue; }
      if (cmd === '/effort' && rest[0] && !/^(minimal|low|medium|high|xhigh|max)$/.test(rest[0])) { console.error('Use low, medium or high.'); continue; }
      if (cmd === '/effort') { ctx.opts.cfg.effort = rest[0]; drop(); console.error(`Effort: ${rest[0] ?? 'automatic'}.`); continue; }
      if (cmd === '/undo') { await undo(ctx.root); continue; }
      if (cmd === '/stats') { stats(); continue; }
      if (cmd === '/doctor') { await doctor(ctx.opts.cfg); continue; }
      if (cmd === '/diff') { spawnSync('git', ['diff'], { cwd: ctx.root, stdio: 'inherit' }); continue; }
      if (cmd === '/model') {
        const bad = rest.find((m) => !isTarget(m, ctx.opts.cfg));
        if (!rest.length || bad) console.error(bad ? `Unknown model "${bad}".` : models.join(' -> ')); else { models = rest; drop(); console.error(`Now using ${models.join(' -> ')}.`); }
        continue;
      }
      if (line.startsWith('/')) { console.error('Unknown command. /help lists them.'); continue; }
      stop = new AbortController();
      const r = await solve(models, line, { ...ctx, signal: stop.signal, runner });
      // Keep the conversation only when its last turn finished cleanly.
      const last = runner;
      runner = ['passed', 'unchecked', 'answered', 'failed'].includes(r.status) && !ctx.opts.race && r.attempts.length === 1 ? r.runner : undefined;
      for (const x of [last, r.runner]) if (x && x !== runner) x.close?.();
      record(r); report(r, {});
    } catch (e) { console.error(red(e.message)); } finally { stop = null; }
  }
  drop(); rl.close();
}

export async function main(argv) {
  let parsed;
  try { parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true }); } catch (e) { console.error(`${e.message}\nRun "onnie --help".`); return 2; }
  const { values: v, positionals: pos } = parsed;
  if (v.help || (pos.length === 1 && pos[0] === 'help')) { console.log(HELP); return 0; }
  if (v.version) { console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version); return 0; }
  const root = path.resolve(v.cwd ?? '.');
  if (!existsSync(root)) { console.error(`${root} does not exist.`); return 2; }
  const ui = new UI({ quiet: v.quiet });
  try {
    const cfg = loadConfig(root);
    if (v.effort) cfg.effort = v.effort;
    if (v['max-turns']) cfg.maxTurns = Math.max(1, parseInt(v['max-turns'], 10) || 80);
    const features = Object.fromEntries((v.off ?? '').split(',').filter(Boolean).map((k) => [k.trim(), false]));
    if (v['no-check']) features.verify = false;
    if (v.careful) features.careful = true;
    const perms = new Perms({ auto: !!v.yolo, ui });
    const opts = { cfg, perms, features, race: v.race || v.best, best: v.best, checks: v.check ?? cfg.checks, checksApproved: !!v.check, debug: v.debug };
    const [cmd, ...rest] = pos;
    if (pos.length === 1 && cmd === 'doctor') { await doctor(cfg); return 0; }
    if (pos.length === 1 && cmd === 'undo') { await undo(root); return 0; }
    if (pos.length === 1 && cmd === 'stats') { stats(); return 0; }
    if (cmd === 'models' && rest.length === 1) { await listModels(rest[0], cfg, v.free); return 0; }
    if (cmd === 'map' && rest.length === 1) { const b = await brief(root, rest[0], cfg); console.log(b.text); console.error(dim(`\nabout ${fmtN(estTokens(b.text))} tokens`)); return 0; }
    if (cmd === 'use' && rest.length && rest.every((t) => isTarget(t, cfg) || t === 'freebuff')) {
      if (rest.includes('freebuff')) throw new Error(FREEBUFF_NOTE);
      console.log(`Default is now ${rest.join(' -> ')} (${saveConfig({ models: rest })})`); return 0;
    }
    if (cmd === 'setup' && rest.length === 1 && plan(rest[0])) return await setup(rest[0], { yes: v.yolo });
    if (cmd === 'app' && !rest.length) {
      const { serve } = await import('./serve.js');
      const s = await serve({ token: process.env.ONNIE_TOKEN || appToken(), port: v.port === undefined ? 8777 : Number(v.port), only: v.here ? realpathSync(root) : undefined, home: process.env.ONNIE_PROJECTS });
      console.log(`Onnie is open at:\n\n  ${s.url}\n\nThe link is a password: anyone who has it can run code here. Ctrl-C stops it.`);
      if (process.stdout.isTTY && !process.env.ONNIE_EMBEDDED) spawn(termux() ? 'termux-open-url' : process.platform === 'darwin' ? 'open' : 'xdg-open', [s.url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
      await new Promise((r) => { for (const x of ['SIGINT', 'SIGTERM']) process.once(x, r); });
      s.close(); return 0;
    }
    if (cmd === 'key' && rest.length === 1 && (PROVIDERS[rest[0]] || cfg.providers?.[rest[0]])) { await saveKey(rest[0], cfg); return 0; }
    if (cmd === 'freebuff' && rest.length <= 1) { await freebuff(rest[0], root, opts, ui); return 0; }
    if (cmd === 'bench' && !rest.length) return await (await import('./bench.js')).bench({ v, cfg, features, ui });

    const chat = !pos.length && process.stdin.isTTY;
    const models = v.model ?? (await pickDefault(cfg).catch((e) => { if (!chat) throw e; return welcome(cfg); }));
    if (!models) return 0;
    for (const m of models) if (!isTarget(m, cfg)) throw new Error(m.startsWith('freebuff') ? FREEBUFF_NOTE : `Unknown model "${m}". Use a CLI name or provider/model; "onnie doctor" lists them.`);
    if (opts.race && models.length < 2) throw new Error('--race needs at least two -m models.');
    let task = pos.join(' ').trim();
    if (!task && process.stdin.isTTY) { await repl({ root, opts, ui, models }); return 0; }
    if (!task || task === '-') { const chunks = []; for await (const c of process.stdin) chunks.push(c); task = Buffer.concat(chunks).toString().trim(); }
    if (!task) { console.error('No task given. Run "onnie --help".'); return 2; }

    const stop = new AbortController();
    process.once('SIGINT', () => { stop.abort(new Error('stopped')); process.once('SIGINT', () => process.exit(130)); });
    process.once('SIGTERM', () => stop.abort(new Error('stopped')));
    const r = await solve(models, task, { root: realpathSync(root), opts, signal: stop.signal, ui });
    record(r); report(r, { json: v.json, ui });
    return ['passed', 'unchecked', 'answered'].includes(r.status) ? 0 : r.status === 'cancelled' ? 130 : 1;
  } catch (e) {
    if (v.debug) console.error(e); else console.error(red(e.message));
    return 1;
  }
}
