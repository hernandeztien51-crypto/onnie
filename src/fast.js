// The fast path: send the files that matter, get every edit back in one reply, let Onnie do
// the rest locally. An agent resends its whole conversation for each file it opens and each
// command it runs; here that work costs no model time at all.
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { FEATURES } from './agent.js';
import { listFiles, rank } from './repo.js';
import { talker } from './talk.js';
import { Toolbox } from './tools.js';
import { addUsage, emptyUsage, estTokens, exec, shell, squeeze } from './util.js';

const FORMAT = `Reply with a short plan if you need one, then the changes, in exactly these forms:

<write path="src/new.js">
full contents, for a new file or a full rewrite
</write>

<edit path="src/old.js">
<old>
lines copied exactly from the file, enough to be unique
</old>
<new>
the replacement
</new>
</edit>

Contents are taken literally: no code fences, no escaping. Use several edits for several places. Prefer edit for small changes to big files and write for short files.`;

const SOLVER = `You are Onnie, an expert engineer. You get a task and the files that matter, and you answer with the complete change in one reply.

${FORMAT}

Other replies:
- <need>path/one.js path/two.js</need> alone, if you must see more files first. Ask for all of them at once.
- <agent>why</agent> alone, if the task cannot be done by editing files you can name, for example because you have to run commands or look around first.
- Plain text alone, if the task is only a question.

Your reply is final, so before you write it, check it against the task line by line:
- Every stated requirement, example and error case is handled, with the exact names, types, messages and formats given.
- Boundaries work: empty, zero, one, negative, duplicate, very large and deeply nested input.
- If you are shown failing output, it is the strongest evidence you have. Go through it item by item: each test title is a rule, each "expected", "want" or compiler complaint gives an exact name, signature, type or value. Work out how the unseen code must call yours, and meet all of it, including titles whose details were cut off. Where it conflicts with your reading of the description, the output wins.
- Where the description is open to two readings, choose the one its examples and the existing names and signatures support.
- Callers of anything you changed still work. Fix the cause, not the symptom. Never weaken tests or hard-code expected answers.
End with one or two sentences on what changed.`;

const TESTER = `You write acceptance tests. Another engineer is implementing the task right now and you will not see their code. Your tests decide whether it is right, so a wrong test does harm.

Reply with one test file and nothing else:

<test path="onnie_check.py">
file contents, taken literally
</test>

- Python: a plain script named onnie_check.py. JavaScript: onnie_check.mjs. Go: onnie_check_test.go in the package under test. Other languages: their usual single-file script.
- Put it where imports of the project's files work. Use only the standard library.
- Test what the task states or clearly implies: every requirement, every example, each error case, boundaries, and one large input that a sound solution handles in a second.
- Work out each expected value step by step from the task's rules. Leave out any case you are not sure of, and anything the task leaves open, such as unstated error text.
- Run every case even when one fails. Print each failure on one line with input, expected and actual, at most 15 lines. Exit 1 if any failed, otherwise 0.`;

const attr = (s) => s.trim().replace(/^\.\//, '');
const body = (s) => { const t = s.replace(/^[ \t]*\r?\n/, ''), f = t.match(/^\s*```[\w-]*\n([\s\S]*?)\n```\s*$/); return f ? `${f[1]}\n` : t.replace(/[ \t]*$/, ''); };
const snip = (s) => s.replace(/^[ \t]*\r?\n/, '').replace(/\r?\n[ \t]*$/, '');

/** Reads the reply format. Later blocks for the same file apply on top of earlier ones. */
export function parseReply(text) {
  const out = { changes: [], need: [], agent: null, test: null, open: false, text: '' };
  const re = /<(write|edit|test) path="([^"\n]+)">([\s\S]*?)<\/\1>/g;
  let rest = '', last = 0, tail = 0;
  for (let m; (m = re.exec(text));) {
    rest += text.slice(last, m.index); last = re.lastIndex; tail = rest.length;
    const p = attr(m[2]);
    if (m[1] === 'test') out.test = { path: p, content: body(m[3]) };
    else if (m[1] === 'write') out.changes.push({ path: p, content: body(m[3]) });
    else {
      const edits = [...m[3].matchAll(/<old>([\s\S]*?)<\/old>\s*<new>([\s\S]*?)<\/new>/g)].map((e) => ({ old: snip(e[1]), new: snip(e[2]) }));
      if (edits.length) out.changes.push({ path: p, edits }); else out.open = true;
    }
  }
  rest += text.slice(last);
  if (/<(write|edit|test) path="/.test(rest)) out.open = true; // cut off or malformed: never apply half a file
  if (!out.changes.length) {
    const need = rest.match(/<need>([\s\S]*?)<\/need>/); if (need) out.need = need[1].split(/[\s,]+/).map(attr).filter(Boolean);
    const ag = rest.match(/<agent>([\s\S]*?)<\/agent>/); if (ag) out.agent = ag[1].trim() || 'needs to run commands';
  }
  if (rest.slice(tail).trim().length > 15) rest = rest.slice(tail); // the summary, not the plan before the edits
  out.text = rest.replace(/<(need|agent)>[\s\S]*?<\/\1>/g, '').replace(/\n{3,}/g, '\n\n').trim();
  return out;
}

/** Small projects go in whole. In big ones, the best matches plus a map of the rest. */
export async function gather(root, task, { fastTokens = 24_000, mapTokens = 1200 } = {}) {
  const files = await listFiles(root), ranked = files.length ? rank(root, files, task) : [];
  const picked = [], other = []; let left = fastTokens;
  const total = ranked.reduce((s, r) => s + estTokens(r.d.src), 0), top = ranked[0]?.s ?? 0;
  for (const r of ranked) {
    const cost = estTokens(r.d.src);
    const fits = cost <= left && (total <= fastTokens / 2 || r.named || (r.s >= 3 && r.s >= top * 0.2 && picked.length < 25));
    if (fits) { picked.push(r); left -= cost; } else other.push(r);
  }
  let budget = mapTokens; const map = [];
  for (const r of other) {
    let l = `${r.f}: ${[...new Set(r.d.syms.map((s) => s.name))].slice(0, 12).join(' ')}`;
    if (estTokens(l) > budget) l = r.f;
    if ((budget -= estTokens(l) + 1) < 0) break;
    map.push(l);
  }
  return { files: picked.map((r) => ({ path: r.f, src: r.d.src })), map, total: files.length };
}
const show = (files) => files.map((f) => `<file path="${f.path}">\n${f.src.replace(/\n?$/, '\n')}</file>`).join('\n');
function context(g, rules) {
  return [rules && `Project instructions:\n${rules}`, g.files.length ? show(g.files) : 'The project has no files yet.',
    g.map.length && `Other files (path: symbols)${g.total > g.files.length + g.map.length ? `, ${g.total - g.files.length - g.map.length} more not listed` : ''}:\n${g.map.join('\n')}`].filter(Boolean).join('\n\n');
}

/** Does the task quote a failure? Two different signs are needed, so that ordinary wording does not count. */
export const quotesFailure = (t) => [/\b(FAIL(ED|URE)?|not ok)\b|✕|✗|✖/, /\bTraceback\b|\bpanic:|\b\w*(Error|Exception)\b:?/, /\b[Ee]xpected\b[\s\S]{0,300}\b([Rr]eceived|[Aa]ctual|got|but)\b|\bwant\b/, /\.\w{1,5}:\d+(:\d+)?\b/, /exit (code|status) [1-9]/].filter((r) => r.test(t)).length >= 2;

export class Fast {
  constructor({ spec, root, cfg = {}, perms, env, signal, ui, features = {}, rules = '', make = talker, hard = false }) {
    Object.assign(this, { spec, root, cfg, perms, env, signal, ui, rules, make, hard });
    this.f = { ...Object.fromEntries(FEATURES.map((k) => [k, true])), ...features };
    this.tools = new Toolbox({ root, env, perms, signal, features: this.f });
    this.usage = emptyUsage(); this.seen = new Map(); this.edits = 0;
    this.opts = { spec, cfg, root, signal, ui };
    this.solver = make(spec, { ...this.opts, system: SOLVER, hint: hard ? 'high' : undefined });
  }
  /** Starts over with more thinking. Easy work stays quick; only work that already went wrong pays for this. */
  harder() {
    if (this.hard) return;
    this.hard = true; this.solver.close(); this.solver = this.make(this.spec, { ...this.opts, system: SOLVER, hint: 'high' });
    this.started = false; this.ctx = null; this.seen.clear();
  }
  get mutated() { return this.tools.mutated; }
  #read(p) { return readFileSync(this.tools.resolve(p), 'utf8'); }
  #know(files) { for (const f of files) this.seen.set(f.path, f.src); return files; }
  async #ask(t, text) { const b = { ...t.usage }; try { return await t.ask(text); } finally { addUsage(this.usage, Object.fromEntries(Object.keys(b).map((k) => [k, t.usage[k] - b[k]]))); } }

  /** Everything the first request needs. Shared by the solver and the tester. */
  async context(task) { return (this.ctx ??= gather(this.root, task, this.cfg).then((g) => { this.#know(g.files); this.ui?.step('context', g.files.map((f) => f.path).join(', ').slice(0, 200) || 'empty project'); return context(g, this.rules); })); }

  async run(prompt) {
    let msg;
    if (!this.started) { this.started = true; msg = `${await this.context(prompt)}\n\nTask:\n${prompt}`; }
    else { // files may have changed on disk since the model last saw them
      const stale = [];
      for (const [p, src] of this.seen) { let now = null; try { now = this.#read(p); } catch {} if (now !== null && now !== src) stale.push({ path: p, src: now }); }
      msg = `${stale.length ? `These files are now:\n${show(this.#know(stale))}\n\n` : ''}${prompt}`;
    }
    let asked = 0, cut = 0, bad = 0;
    for (;;) {
      this.signal?.throwIfAborted();
      const r = parseReply(await this.#ask(this.solver, msg));
      if (r.agent) return { text: r.agent, agent: true };
      if (r.need.length) {
        if (++asked > 3) return { text: 'kept asking for files', agent: true };
        this.ui?.step('read', r.need.join(' ').slice(0, 140));
        const got = [], miss = [];
        for (const p of r.need.slice(0, 20)) try { const src = this.#read(p); if (src.includes('\0')) throw 0; got.push({ path: p, src: src.length > 80_000 ? `${src.slice(0, 80_000)}\n[cut off here]` : src }); } catch { miss.push(p); }
        msg = [got.length && show(this.#know(got)), miss.length && `Not found: ${miss.join(', ')}`, 'Now give the complete change.'].filter(Boolean).join('\n\n');
        continue;
      }
      if (r.open && !r.changes.length) { if (++cut > 1) return { text: 'reply was cut off', agent: true }; msg = 'That reply was cut off or not in the required form, so nothing was applied. Send the complete change again, shorter if you can.'; continue; }
      const errors = await this.#apply(r.changes);
      if (r.open) errors.push('the last block was cut off or malformed and was not applied');
      if (!errors.length) return { text: r.text };
      if (++bad > 2) return { text: 'edits did not apply', agent: true };
      msg = `Applied what I could. These did not work:\n\n${errors.join('\n\n')}\n\nSend only what is still missing.`;
    }
  }

  async #apply(changes) {
    const errors = [];
    for (const c of changes) {
      this.ui?.step(c.edits ? 'edit' : 'write', c.path);
      const r = await this.tools.call(c.edits ? 'edit' : 'write', c.edits ? { path: c.path, edits: c.edits } : { path: c.path, content: c.content });
      this.edits++;
      try { this.seen.set(c.path, this.#read(c.path)); } catch {}
      if (r.isError) errors.push(`${c.path}: ${r.content}${c.edits && this.seen.has(c.path) && !/syntax error/.test(r.content) ? `\nThe file is now:\n${show([{ path: c.path, src: this.seen.get(c.path) }])}` : ''}`);
    }
    return errors;
  }

  /** Starts writing tests from the task alone, at the same moment the solver starts. */
  startTests(task) {
    this.tester ??= this.make(this.spec, { ...this.opts, system: TESTER, hint: 'low' });
    this.tests = this.context(task).then((c) => this.#ask(this.tester, `${c}\n\nTask:\n${task}`)).then((t) => parseReply(t).test, (e) => { if (this.signal?.aborted) throw e; this.ui?.note(`could not write tests: ${e.message.slice(0, 140)}`); return null; });
    this.tests.catch(() => {});
  }

  /** Runs those tests from inside the project, then removes them. Null means they could not run. */
  async selfTest() {
    const t = await this.tests;
    if (!t) return null;
    const ext = path.extname(t.path), go = t.path.endsWith('_test.go');
    let file; try { file = this.tools.resolve(t.path); } catch { return null; }
    if (existsSync(file)) return null; // never overwrite the project's own file
    const dir = path.dirname(t.path);
    const cmd = go ? ['go', ['test', '-count=1', `./${dir}`]] : { '.py': ['python3', [t.path]], '.js': [process.execPath, [t.path]], '.mjs': [process.execPath, [t.path]], '.cjs': [process.execPath, [t.path]], '.ts': [process.execPath, [t.path]], '.sh': [shell(), [t.path]], '.rb': ['ruby', [t.path]], '.php': ['php', [t.path]], '.lua': ['lua', [t.path]] }[ext];
    if (!cmd || !(await this.perms.ask('selftest', `${cmd[0]} ${cmd[1].join(' ')}`))) return null;
    this.ui?.step('test', `independent tests (${t.content.split('\n').length} lines)`);
    const before = this.tools.mutated;
    try {
      const w = await this.tools.call('write', { path: t.path, content: t.content });
      if (/syntax error/.test(w.content)) return null;
      const r = await exec(cmd[0], cmd[1], { cwd: this.root, env: { ...this.env, PYTHONPATH: [this.root, this.env?.PYTHONPATH].filter(Boolean).join(path.delimiter), PYTHONDONTWRITEBYTECODE: '1' }, timeout: 30_000, signal: this.signal });
      if (r.code === 127) return null;
      return { ok: r.code === 0, output: squeeze(r.all, 3500) + (r.timedOut ? '\n[stopped after 30s: too slow or stuck]' : ''), test: t };
    } finally { rmSync(file, { force: true }); this.tools.mutated = before; }
  }
  close() { this.solver.close(); this.tester?.close(); }
}

export const disputed = (r, first) => `Someone who has not seen your code wrote tests from the same task description. Some fail:

${r.output}
${first ? `\nThe tests:\n${r.test.content}\n` : ''}
The tests can be wrong; only the task description, and any failing output it quotes, decides. For each failure, work out from the description what the right result is. If your code is wrong, reply with the fix. If every failure is a mistake in the tests, reply with one sentence saying so and no changes.`;
