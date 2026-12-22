// Turns "the model says it is done" into "the project's own checks pass": verify, send
// failures back, hand over to the next model, or race several and keep the one that passes.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Agent, CAREFUL } from './agent.js';
import { CliRunner, FREEBUFF_NOTE, resolveCli } from './backends.js';
import { detectChecks, isTestFile, runChecks } from './checks.js';
import { disputed, Fast, quotesFailure } from './fast.js';
import { Repo } from './git.js';
import { scrubbedEnv } from './providers.js';
import { brief, listFiles } from './repo.js';
import { canTalk } from './talk.js';
import { addUsage, emptyUsage } from './util.js';

export function projectRules(root) {
  for (const f of ['AGENTS.md', 'CLAUDE.md', '.cursorrules']) try { return readFileSync(path.join(root, f), 'utf8').slice(0, 8000).trim(); } catch {}
  return '';
}

export function makeRunner(spec, o) {
  if (spec.split('/')[0] === 'freebuff') throw new Error(FREEBUFF_NOTE);
  return resolveCli(spec) ? new CliRunner({ ...o, spec }) : new Agent({ ...o, spec });
}

export async function findChecks(root, opts) {
  if (opts.checks) return opts.checks;
  return detectChecks(root, await listFiles(root));
}

/** Ask once per session for each set of checks, and only when they are about to run. */
function approveChecks(checks, opts) {
  if (opts.checksApproved) return true;
  const memo = (opts.approvals ??= new Map()), key = checks.join('  |  ');
  if (!memo.has(key)) memo.set(key, opts.perms.ask('check', key));
  return memo.get(key);
}

/** Which of these checks already failed before we touched anything? Only asked when it matters. */
async function failedBefore(repo, base, failing, opts) {
  if (!repo || !base) return new Set();
  const wt = await repo.worktree(base.commit);
  try {
    const r = await runChecks(wt.cwd, failing.map((f) => f.cmd), opts);
    return new Set(r.filter((x) => !x.ok).map((x) => x.cmd));
  } finally { await wt.dispose(); }
}

/** What an agent CLI is told. The built-in agent and the fast path add their own context. */
async function frame(runner, task, root, checks, features) {
  if (!(runner instanceof CliRunner) || runner.first || features.brief === false) return task;
  const b = await brief(root, task, { mapTokens: 0, preloadTokens: 0 });
  return [`Task:\n${task}`,
    b.ranked?.length && `Files that look most relevant: ${b.ranked.join(', ')}.`,
    checks.length && `The work is checked with: ${checks.join(' and ')}.`,
    'Work in as few steps as you can and batch independent tool calls. If you change code, run something that proves the change before finishing.',
    features.careful && CAREFUL,
  ].filter(Boolean).join('\n\n');
}

/**
 * One model, one working copy: run, check, repair. Starts on the fast path when the model can
 * answer in plain text, and moves to the full agent when the task turns out to need one.
 */
export async function attempt(spec, task, { root, repo, base, checks, opts, signal, ui, runner, note }) {
  const t0 = Date.now();
  const env = scrubbedEnv(opts.cfg);
  const res = { target: spec, status: 'error', text: '', usage: emptyUsage(), rounds: 0, changed: [], failing: [], testsChanged: [] };
  const verify = opts.features?.verify !== false;
  // With no checks to run, something else has to test the work. Otherwise the checks do that for free.
  const features = { ...opts.features, careful: opts.features?.careful ?? (verify && !checks.length) };
  const o = { root, cfg: opts.cfg, perms: opts.perms, env, signal, ui, features, rules: projectRules(root) };
  const spent = emptyUsage(), opened = [];
  const withNote = (t) => (note ? `${t}\n\n${note}` : t);
  const make = (agent) => { const r = !agent && features.fast !== false && canTalk(spec, opts.cfg) ? new Fast({ ...o, spec, hard: quotesFailure(withNote(task)) }) : makeRunner(spec, o); opened.push(r); return r; };
  let before;
  const total = () => addUsage({ ...spent }, before && Object.fromEntries(Object.keys(before).map((k) => [k, runner.usage[k] - before[k]])));
  try {
    runner ??= make(false);
    before = { ...runner.usage };
    if (runner.tools) runner.tools.mutated = false; // a kept conversation starts a new task
    const from = repo && base ? base.tree : null;
    let msg = withNote(await frame(runner, task, root, checks, features));
    const agent = async (why, extra) => {
      ui?.note(`${why}; switching to the full agent`);
      const used = total(); for (const k in spent) spent[k] = used[k];
      runner.close?.();
      runner = make(true); before = { ...runner.usage };
      msg = withNote(await frame(runner, task, root, checks, features)) + (extra ? `\n\n${extra}` : '');
    };
    const maxFix = opts.cfg.maxFix ?? 3;
    let prior = null, nudged = false, tried = 0, lastTree = null;
    let settled = false, disputes = 0, lastOutput = '', mark = -1;
    if (runner instanceof Fast && opts.features?.careful && verify) runner.startTests(withNote(task));
    for (let round = 0; ; round++) {
      res.rounds = round + 1;
      const out = await runner.run(msg);
      if (out.agent) { await agent(out.text.slice(0, 160), runner.mutated && 'Some edits for this task are already on disk.'); continue; }
      if (mark >= 0 && runner.edits === mark) { settled = true; res.selfTests = 'overruled'; } // the model stands by its code
      else res.text = out.text || res.text;
      mark = -1;
      const now = from && (await repo.tree()), diff = from ? await repo.changed(from, now) : [];
      const idle = now !== null && now === lastTree; lastTree = now; // this round changed nothing
      res.changed = diff.map((c) => c.file);
      res.testsChanged = diff.filter((c) => c.status !== 'A' && isTestFile(c.file)).map((c) => c.file);
      const touched = from ? diff.length > 0 : runner.mutated !== false;
      if (out.exhausted) { res.status = 'failed'; res.error = 'ran out of steps'; }
      if (!verify) { res.status = out.exhausted ? 'failed' : 'unchecked'; break; }
      if (!touched) { if (!out.exhausted) res.status = runner.mutated ? 'unchecked' : 'answered'; break; }
      if (!checks.length && !opts.checks) checks = await findChecks(root, opts); // this change may have added the first tests
      const run = checks.length && (await approveChecks(checks, opts));
      if (run) {
        ui?.step('check', checks.join(' | '));
        const failing = (await runChecks(root, checks, { env, signal })).filter((r) => !r.ok);
        signal?.throwIfAborted();
        res.failing = failing.map((f) => f.cmd);
        if (failing.length) {
          prior ??= await failedBefore(repo, base, failing, { env, signal }).catch(() => new Set());
          res.preexisting = failing.every((f) => prior.has(f.cmd));
          res.status = 'failed';
          res.failure = failing.map((f) => `$ ${f.cmd}\n${f.output}`).join('\n\n');
          ui?.note(`checks failed (${res.failing.join(', ')})`);
          if (out.exhausted || round >= maxFix || (res.preexisting && idle)) break; // no edits after an old failure: it is not part of this task
          msg = `Checks failed after your change:\n\n${res.failure}\n\n${res.preexisting ? 'These checks also failed before you started. If the failures belong to the task, fix them. If they are unrelated, say so and finish.' : 'Fix the cause in the code, not the test.'}`;
          // Two misses in a row means it needs to look around, which only the agent can do.
          // An old failure may be unrelated, so the first question about it stays cheap.
          if (runner instanceof Fast && ++tried > (res.preexisting ? 1 : 0)) {
            if (tried > (res.preexisting ? 2 : 1)) await agent('still failing', msg);
            else if (!runner.hard) { ui?.note('thinking harder'); runner.harder(); msg = `${withNote(task)}\n\nA first attempt is already in the files. ${msg}`; }
          }
          continue;
        }
        delete res.error;
      } else if (out.exhausted) break;
      if (runner instanceof Fast && runner.tests && !settled) {
        const t = await runner.selfTest();
        if (t) {
          res.selfTests = t.ok ? 'passed' : 'failed';
          if (!t.ok && disputes < 2 && t.output !== lastOutput) {
            ui?.note(disputes ? 'some independent tests still fail' : 'independent tests disagree; working out who is right');
            msg = disputed(t, !disputes++); lastOutput = t.output; mark = runner.edits;
            continue;
          }
        }
        settled = true;
      }
      res.status = run ? 'passed' : 'unchecked';
      // No checks and no independent tests: ask once for proof, but only if the last edit was never exercised.
      if (!run && runner instanceof Agent && !nudged && !runner.tools.ranSinceEdit) {
        nudged = true;
        msg = 'You have not run anything since your last edit. Go through each requirement in the task, run a command that proves it holds, and fix what does not. Then finish.';
        continue;
      }
      break;
    }
    res.route = runner instanceof Fast ? 'fast' : 'agent';
    res.runner = runner;
    res.usage = total();
  } catch (e) {
    if (signal?.aborted) res.status = 'cancelled';
    else { res.status = 'error'; res.error = e.message; if (opts.debug) console.error(e); }
    if (runner) res.usage = total();
  } finally { for (const r of opened) if (r !== res.runner || !opts.keep) r.close?.(); }
  res.ms = Date.now() - t0; res.checks = checks;
  return res;
}

const good = (r) => r.status === 'passed' || r.status === 'unchecked' || r.status === 'answered';

/** Try targets in order, cheapest first. The next one starts from what the last one left. */
export async function cascade(targets, task, ctx) {
  const tried = [];
  let note;
  for (const [i, t] of targets.entries()) {
    if (i) ctx.ui?.note(`${tried.at(-1).error ?? 'checks still fail'}; handing over to ${t}`);
    const r = await attempt(t, task, { ...ctx, note, runner: i ? undefined : ctx.runner });
    tried.push(r);
    if (good(r) || r.status === 'cancelled') break;
    if (r.failure) note = `Another engineer tried first. Their edits are on disk; keep, change or revert them as you see fit. What still fails:\n\n${r.failure}`;
    else if (r.changed.length) note = `Another engineer stopped partway (${r.error}). Their edits are on disk in: ${r.changed.join(', ')}.`;
  }
  return summarise(tried, tried.at(-1));
}

/** Run every target at once in its own worktree. First to pass wins, or the smallest passing diff with best. */
export async function race(targets, task, ctx) {
  const { repo, base, opts, ui } = ctx;
  if (!repo) throw new Error('--race needs a git repository, because each model works in its own worktree.');
  const stops = targets.map(() => new AbortController());
  const trees = [];
  try {
    for (const _ of targets) trees.push(await repo.worktree(base.commit)); // one at a time: git locks its worktree list
    const runs = await Promise.all(targets.map(async (t, i) => {
      const wt = trees[i];
      const tag = `${i + 1}:${t.split('/').at(-1)}`;
      const signal = AbortSignal.any([stops[i].signal, ...(ctx.signal ? [ctx.signal] : [])]);
      const r = await attempt(t, task, { ...ctx, runner: undefined, root: wt.cwd, repo: wt, base: { tree: base.tree, commit: base.commit }, signal, ui: ui?.child(tag) });
      if (r.changed.length) { r.tree = await wt.tree(); r.size = (await wt.diff(base.tree, r.tree)).length; }
      if (r.status === 'passed' && !r.testsChanged.length && !opts.best) for (const [j, s] of stops.entries()) if (j !== i) s.abort(new Error('another model finished first'));
      return r;
    }));
    ctx.signal?.throwIfAborted();
    const score = (r) => (r.status === 'passed' ? 0 : r.status === 'unchecked' ? 2 : r.status === 'answered' ? 3 : r.status === 'failed' ? 4 : 9) + (r.testsChanged.length ? 1 : 0);
    const win = [...runs].sort((a, b) => score(a) - score(b) || (a.size ?? 0) - (b.size ?? 0))[0];
    if (win.tree && score(win) < 4) await repo.restore(win.tree);
    else if (win.tree) win.notApplied = true;
    return summarise(runs, win);
  } finally {
    for (const t of trees) await t.dispose();
  }
}

function summarise(tried, last) {
  const usage = emptyUsage();
  for (const t of tried) addUsage(usage, t.usage);
  return { ...last, usage, attempts: tried.map(({ runner, tree, ...r }) => r) };
}

export async function solve(targets, task, { root, opts, signal, ui, runner }) {
  const t0 = Date.now();
  const repo = await Repo.open(root);
  const base = repo ? await repo.checkpoint() : null;
  const checks = opts.features?.verify === false ? [] : await findChecks(root, opts);
  const ctx = { root, repo, base, checks, opts, signal, ui, runner };
  const r = opts.race ? await race(targets, task, ctx) : await cascade(targets, task, ctx);
  if (repo && (await repo.tree()) === base.tree) await repo.forget(base.ref); // nothing to undo
  return { ...r, ms: Date.now() - t0, undoable: !!repo };
}
