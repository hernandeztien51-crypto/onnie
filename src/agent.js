// The native agent loop.
import { TOOLS, Toolbox, coerce } from './tools.js';
import { createClient } from './providers.js';
import { brief } from './repo.js';
import { addUsage, emptyUsage, squeeze } from './util.js';

const SYSTEM = `You are Onnie, a coding agent working in a real project. Finish the whole task yourself; nobody will answer questions.

Work in as few steps as you can:
- Make independent tool calls together in one reply. Read every file you need at once.
- Files shown to you are current. Do not read them again.
- Find the cause before you edit. Fix the cause, not the symptom or the test.
- Prefer edit over write for existing files. Keep changes small and in the style of the code around them.
- Handle the edge cases the task implies. If you change a function's behaviour, check its callers.
- Prove it: run the narrowest command that shows the change works. Do not claim something works unless you ran it.
- Never weaken, skip or delete tests to make them pass, and never hard-code expected answers.
- If an approach fails twice, stop and try a different one.

When done, reply without tool calls: one or two sentences on what changed and anything unverified.`;

/** Slower and dearer, so it is on by default only when a project has no checks of its own. */
export const CAREFUL = 'Before finishing, test every requirement in one throwaway script, then try to break it with empty, malformed, boundary and very large or deeply nested input. Run it under "timeout 20". Fix what fails and delete the script.';

const PLAIN = 'You are a coding agent working in a real project. Use the tools to complete the task. Reply without tool calls when done.';

export const FEATURES = ['brief', 'squeeze', 'dedupe', 'syntax', 'compact', 'loopguard', 'prompt', 'verify', 'lean', 'fast'];

export class Agent {
  constructor({ spec, root, cfg = {}, perms, env, signal, ui, features = {}, rules = '', client }) {
    Object.assign(this, { spec, root, cfg, perms, env, signal, ui, rules });
    this.f = { ...Object.fromEntries(FEATURES.map((k) => [k, true])), ...features };
    this.tools = new Toolbox({ root, env, perms, signal, features: this.f });
    this.usage = emptyUsage();
    this.makeClient = client ?? ((o) => createClient(spec, o, cfg));
    this.maxTurns = cfg.maxTurns ?? 80;
    this.compactAt = cfg.compactAt ?? 90_000;
    this.repeats = new Map();
    this.#reset();
  }
  get mutated() { return this.tools.mutated; }

  #reset() {
    this.client = this.makeClient({
      system: (this.f.prompt ? SYSTEM : PLAIN) + (this.f.careful ? `\n\n${CAREFUL}` : ''), tools: TOOLS, effort: this.cfg.effort,
      onRetry: (e, ms) => this.ui?.note(`${e.message.slice(0, 120)}; retrying in ${Math.ceil(ms / 1000)}s`),
    });
  }

  async run(prompt) {
    if (!this.started) {
      this.started = true; this.task = prompt;
      const parts = [];
      if (this.rules) parts.push(`Project instructions:\n${this.rules}`);
      if (this.f.brief) {
        const b = await brief(this.root, prompt, this.cfg);
        if (b.preloaded.length) this.ui?.step('context', b.preloaded.join(', '));
        parts.push(b.text);
      }
      parts.push(`Task:\n${prompt}`);
      this.client.user(parts.join('\n\n'));
    } else this.client.user(prompt);
    return this.#loop();
  }

  async #loop() {
    let blanks = 0;
    for (let turn = 1; ; turn++) {
      this.signal?.throwIfAborted();
      const r = await this.client.send({ signal: this.signal });
      addUsage(this.usage, r.usage);
      if (!r.calls.length) {
        if (r.text.trim() || ++blanks > 2) return { text: r.text.trim() };
        this.client.user('Your reply was empty. Continue the task, or say what you changed if it is done.');
        continue;
      }
      if (r.text.trim()) this.ui?.say(r.text.trim());
      const results = await this.#execute(r.calls);
      if (turn >= this.maxTurns) {
        this.client.results(results);
        return { text: r.text.trim(), exhausted: true };
      }
      if (this.maxTurns - turn === 5) results.at(-1).content += '\n[5 steps left. Finish the essential work now.]';
      this.client.results(results);
      if (this.f.compact && r.usage.input + r.usage.output > this.compactAt) await this.#compact();
    }
  }

  /** Reads run together; anything that can change files keeps its place in line. */
  async #execute(calls) {
    const out = new Array(calls.length);
    let batch = [];
    const flush = async () => { await Promise.all(batch); batch = []; };
    for (const [i, c] of calls.entries()) {
      const go = async () => { out[i] = await this.#one(c); };
      if (TOOLS.find((t) => t.name === c.name)?.readOnly) batch.push(go());
      else { await flush(); await go(); }
    }
    await flush();
    return out;
  }

  async #one(c) {
    if (c.bad) return { id: c.id, content: `Error: ${c.bad}`, isError: true };
    this.ui?.step(c.name, describe(c.name, coerce(c.name, c.args)));
    const r = await this.tools.call(c.name, c.args);
    if (this.f.loopguard) {
      const key = c.name + JSON.stringify(c.args) + r.content.slice(0, 2000);
      const n = (this.repeats.get(key) ?? 0) + 1;
      this.repeats.set(key, n);
      if (n >= 3) r.content += `\n[You have made this exact call ${n} times with the same result. Do something different.]`;
    }
    return { id: c.id, ...r };
  }

  /**
   * History is never edited in place. When it gets long, the model writes handoff notes
   * (cheap, since the prefix is cached) and a fresh conversation starts from them.
   */
  async #compact() {
    this.ui?.note('context is getting long; continuing from notes');
    this.client.user('Context is nearly full. Do not call tools. Write notes for the engineer taking over: what is done, what you learned (exact paths, names, commands, errors), what failed, and what is left to do. Be complete but brief.');
    const r = await this.client.send({ signal: this.signal });
    addUsage(this.usage, r.usage);
    if (!r.text.trim()) { // keep the conversation valid and carry on as before
      if (r.calls.length) this.client.results(r.calls.map((c) => ({ id: c.id, content: 'Not run.', isError: true })));
      this.client.user('Continue the task.');
      this.compactAt *= 1.5;
      return;
    }
    this.#reset();
    this.tools.forget();
    this.client.user(`${this.rules ? `Project instructions:\n${this.rules}\n\n` : ''}Task:\n${this.task}\n\nYou are partway through. Your edits are already on disk. Your notes so far:\n${squeeze(r.text, 12_000)}\n\nContinue.`);
  }
}

function describe(name, a) {
  const s = name === 'read' ? [].concat(a.paths ?? []).join(' ') : name === 'search' ? `${a.pattern}${a.path ? ` in ${a.path}` : ''}` : name === 'bash' ? a.cmd : a.path;
  return String(s ?? '').replace(/\s+/g, ' ').slice(0, 140);
}
