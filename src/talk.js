// Plain conversations with a model: text in, text out, no tools. This is what makes the fast
// path fast. Tool definitions and agent instructions cost thousands of tokens on every turn.
import { spawn } from 'node:child_process';
import { CliRunner, resolveCli } from './backends.js';
import { createClient, resolveApi } from './providers.js';
import { addUsage, emptyUsage, killTree } from './util.js';

class ApiTalker {
  constructor({ spec, cfg, system, effort, signal, ui }) {
    this.usage = emptyUsage(); this.signal = signal;
    this.client = createClient(spec, { system, tools: [], effort: effort ?? cfg.effort, onRetry: (e, ms) => ui?.note(`${e.message.slice(0, 120)}; retrying in ${Math.ceil(ms / 1000)}s`) }, cfg);
  }
  async ask(text) {
    this.client.user(text);
    const r = await this.client.send({ signal: this.signal });
    addUsage(this.usage, r.usage);
    return r.text;
  }
  close() {}
}

/** One Claude Code process, tools off, kept open so a repair round does not pay for a new start. */
class ClaudeTalker {
  constructor({ model, root, system, effort, cfg, signal }) {
    this.usage = emptyUsage(); this.signal = signal;
    const e = effort ?? cfg.effort;
    // Starts at once, so the process warms up while Onnie is still picking files.
    this.p = spawn('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--tools', '', '--strict-mcp-config', '--disable-slash-commands', '--setting-sources', '', '--no-session-persistence', '--system-prompt', system,
      ...(model ? ['--model', model] : []), ...(e ? ['--effort', e] : [])], { cwd: root, env: { ...process.env, PWD: root }, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '', err = '';
    this.p.stdin.on('error', () => {});
    this.p.stderr.setEncoding('utf8').on('data', (d) => { err = (err + d).slice(-2000); });
    this.p.stdout.setEncoding('utf8').on('data', (d) => { const l = (buf + d).split('\n'); buf = l.pop(); for (const x of l) if (x.startsWith('{')) { let j; try { j = JSON.parse(x); } catch { continue; } this.#event(j); } });
    this.p.on('error', (x) => this.#fail(x.code === 'ENOENT' ? 'Claude Code is not installed. Install it: npm install -g @anthropic-ai/claude-code' : x.message));
    this.p.on('close', () => this.#fail(err.trim() || 'Claude Code stopped'));
    signal?.addEventListener('abort', () => this.close(), { once: true });
  }
  #fail(m) { this.dead = m; this.wait?.no(new Error(`Claude Code: ${m.slice(0, 500)}`)); this.wait = null; }
  #event(e) {
    if (e.type === 'result') {
      this.lag = false;
      if (e.is_error && this.wait) return this.#fail(e.result || e.subtype || 'failed');
      if (this.queued) { this.p.stdin.write(this.queued); this.queued = null; }
      return;
    }
    const x = e.type === 'stream_event' && !e.parent_tool_use_id ? e.event : null;
    if (!x || !this.wait) return;
    if (x.type === 'message_start') { this.text = ''; this.u = x.message?.usage ?? {}; }
    if (x.type === 'content_block_delta' && x.delta?.text) this.text += x.delta.text;
    if (x.type === 'message_delta') { this.u = { ...this.u, ...x.usage }; this.stop = x.delta?.stop_reason; }
    if (x.type === 'message_stop') {
      const u = this.u, cr = u.cache_read_input_tokens ?? 0;
      addUsage(this.usage, { input: (u.input_tokens ?? 0) + cr + (u.cache_creation_input_tokens ?? 0), cached: cr, output: u.output_tokens ?? 0, turns: 1 });
      if (this.stop === 'max_tokens') return; // Claude Code continues by itself
      // The answer is complete here. The final "result" event can trail it by over a second.
      const w = this.wait; this.wait = null; w.ok(this.text);
    }
  }
  ask(text) {
    return new Promise((ok, no) => {
      if (this.signal?.aborted) return no(this.signal.reason);
      if (this.dead) return no(new Error(`Claude Code: ${this.dead}`));
      this.wait = { ok, no: (e) => no(this.signal?.aborted ? this.signal.reason : e) };
      const line = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n';
      if (this.lag) this.queued = line; else this.p.stdin.write(line);
      this.lag = true;
    });
  }
  close() { this.p.stdin.end(); killTree(this.p); }
}

/** opencode has no switch for turning tools off, so it is asked to answer directly. */
class CliTalker {
  constructor(o) { this.system = o.system; this.runner = new CliRunner({ ...o, perms: { auto: false } }); this.usage = this.runner.usage; }
  async ask(text) {
    const t = this.runner.session ? text : `${this.system}\n\nAnswer directly in one reply. Do not call any tools.\n\n${text}`;
    return (await this.runner.run(t)).text;
  }
  close() {}
}

export const canTalk = (spec, cfg) => !!resolveApi(spec, cfg) || ['claude', 'opencode'].includes(resolveCli(spec)?.id);
export function talker(spec, o) {
  const c = resolveCli(spec);
  // A hint is Onnie's own choice of effort, so it only goes to services known to accept one.
  const knows = c?.id === 'claude' || ['anthropic', 'openai', 'openrouter'].includes(resolveApi(spec, o.cfg)?.id);
  o = { ...o, effort: o.cfg.effort ?? (knows ? o.hint : undefined) };
  if (!c) return new ApiTalker({ ...o, spec });
  return c.id === 'claude' ? new ClaudeTalker({ ...o, model: c.model }) : new CliTalker({ ...o, spec });
}
