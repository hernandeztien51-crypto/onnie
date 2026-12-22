// Drives official agent CLIs through their documented headless modes. Each one signs in
// with its own login, so a subscription is used the way its vendor intends. Onnie never
// reads or copies their tokens.
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { addUsage, emptyUsage, exec } from './util.js';

const home = (...p) => path.join(os.homedir(), ...p);
const u = (input, cached, output, cost = 0) => ({ input: input ?? 0, cached: cached ?? 0, output: output ?? 0, cost: cost ?? 0 });

export const CLIS = {
  claude: {
    label: 'Claude Code', plan: 'Claude Pro / Max, or an API key', install: 'npm install -g @anthropic-ai/claude-code', login: 'claude, then /login',
    async auth() { const r = await exec('claude', ['auth', 'status'], { timeout: 15_000 }); return /"loggedIn":\s*true/.test(r.out); },
    build: ({ model, yolo, session, effort, lean }) => ({
      stdin: true,
      args: ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', yolo ? 'bypassPermissions' : 'acceptEdits',
        // Tool, skill and MCP definitions are resent on every turn. A coding task needs these six.
        ...(lean ? ['--strict-mcp-config', '--disable-slash-commands', '--tools', 'Bash,Read,Edit,Write,Grep,Glob'] : []),
        ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []), ...(session ? ['--resume', session] : [])],
    }),
    event(e, s) {
      if (e.session_id) s.session = e.session_id;
      if (e.type === 'assistant') for (const b of e.message?.content ?? []) if (b.type === 'tool_use') s.step(b.name, b.input?.file_path ?? b.input?.command ?? b.input?.pattern ?? '');
      if (e.type === 'result') {
        const x = e.usage ?? {}, cr = x.cache_read_input_tokens ?? 0;
        s.usage(u((x.input_tokens ?? 0) + cr + (x.cache_creation_input_tokens ?? 0), cr, x.output_tokens, e.total_cost_usd), e.num_turns ?? 1);
        if (e.is_error) s.error = e.result || e.subtype; else s.text = e.result ?? s.text;
      }
    },
  },
  codex: {
    label: 'Codex', plan: 'ChatGPT Plus / Pro / Business, or an API key', install: 'npm install -g @openai/codex', login: 'codex login',
    async auth() { const r = await exec('codex', ['login', 'status'], { timeout: 15_000 }); return r.code === 0 && !/not logged in/i.test(r.all); },
    build: ({ model, yolo, session, effort }) => ({
      stdin: true,
      args: ['exec', ...(yolo ? ['--dangerously-bypass-approvals-and-sandbox'] : ['-s', 'workspace-write']), '--skip-git-repo-check', '--json',
        ...(model ? ['-m', model] : []), ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []), ...(session ? ['resume', session] : []), '-'],
    }),
    event(e, s) {
      if (e.type === 'thread.started') s.session = e.thread_id;
      if (e.type === 'item.started' && e.item?.command) s.step('bash', e.item.command);
      if (e.type === 'item.completed' && e.item?.type === 'agent_message') s.text = e.item.text;
      if (e.type === 'turn.completed') s.usage(u(e.usage?.input_tokens, e.usage?.cached_input_tokens, e.usage?.output_tokens), 1);
      if (e.type === 'turn.failed') s.error = e.error?.message ?? 'turn failed';
    },
  },
  opencode: {
    label: 'opencode', plan: 'opencode Zen / Go, its free models, or any provider you connected', install: 'npm install -g opencode-ai', login: 'opencode auth login',
    async auth() { return true; }, // its free models need no login
    build: ({ model, yolo, session, effort, prompt }) => ({
      // --title stops opencode from spending an extra model call on naming the session.
      args: ['run', '--format', 'json', '--title', 'onnie', '--print-logs', '--log-level', 'ERROR', ...(yolo ? ['--auto'] : []),
        ...(model ? ['-m', model] : []), ...(effort ? ['--variant', effort] : []), ...(session ? ['-s', session] : []), '--', prompt],
    }),
    // opencode retries a used-up quota forever with no output, so watch its log for it.
    fatal: (line) => (/level=ERROR/.test(line) && !/small=true/.test(line) && /usage limit|per-day|quota|more credits|insufficient|unauthorized|invalid api key|not found/i.test(line) ? (line.match(/error\.error="?(.{0,220})/)?.[1] ?? line.slice(0, 220)) : null),
    event(e, s) {
      if (e.sessionID) s.session = e.sessionID;
      if (e.type === 'text') s.text = e.part?.text ?? s.text;
      if (e.type === 'tool_use') { const i = e.part?.state?.input ?? {}; s.step(e.part?.tool, i.filePath ?? i.command ?? i.pattern ?? ''); }
      if (e.type === 'step_finish') { const t = e.part?.tokens ?? {}, c = t.cache ?? {}; s.usage(u((t.input ?? 0) + (c.read ?? 0) + (c.write ?? 0), c.read, (t.output ?? 0) + (t.reasoning ?? 0), e.part?.cost), 1); }
      if (e.type === 'error') s.error = e.error?.data?.message ?? e.error?.name ?? 'unknown error';
    },
  },
  gemini: {
    label: 'Gemini CLI', plan: 'Google account, Google AI Pro / Ultra, or an API key', install: 'npm install -g @google/gemini-cli', login: 'gemini, then sign in with Google',
    async auth() { return !!(process.env.GEMINI_API_KEY || existsSync(home('.gemini', 'oauth_creds.json'))); },
    build: ({ model, yolo, prompt }) => ({ args: ['--output-format', 'json', '--approval-mode', yolo ? 'yolo' : 'auto_edit', ...(model ? ['-m', model] : []), `--prompt=${prompt}`] }),
    whole(out, s) {
      const j = JSON.parse(out.slice(out.indexOf('{')));
      s.text = j.response ?? ''; if (j.error) s.error = j.error.message;
      for (const m of Object.values(j.stats?.models ?? {})) s.usage(u(m.tokens?.prompt, m.tokens?.cached, (m.tokens?.candidates ?? 0) + (m.tokens?.thoughts ?? 0)), m.api?.totalRequests ?? 1);
    },
  },
  copilot: {
    label: 'GitHub Copilot CLI', plan: 'Copilot Free / Pro / Business', install: 'npm install -g @github/copilot', login: 'copilot login',
    async auth() { return null; }, // it has no status command, so we cannot tell
    build: ({ model, yolo, effort, prompt }) => ({ args: ['-s', '--no-ask-user', ...(yolo ? ['--allow-all'] : ['--allow-tool', 'write']), ...(model ? ['--model', model] : []), ...(effort ? ['--reasoning-effort', effort] : []), '-p', prompt] }),
    whole(out, s) { s.text = out.trim(); },
  },
};

export const FREEBUFF_NOTE = 'Freebuff has no headless mode, and its terms forbid running it through scripts, wrappers or other agents. Use "onnie freebuff" to open it yourself; Onnie prepares the brief and checks the result.';

export function resolveCli(spec) {
  const [id, ...rest] = spec.split('/');
  return CLIS[id] ? { id, cli: CLIS[id], model: rest.join('/') || undefined } : null;
}

export class CliRunner {
  constructor({ spec, root, cfg = {}, perms, signal, ui, features = {} }) {
    Object.assign(this, resolveCli(spec), { spec, root, cfg, perms, signal, ui, lean: features.lean !== false });
    this.usage = emptyUsage();
    this.mutated = undefined; // unknown: only git can tell what another program changed
  }
  async run(prompt) {
    // CLIs that cannot resume a session start over, so they need the original task again.
    if (this.first && !this.session) prompt = `${this.first}\n\nYour earlier edits are already on disk. ${prompt}`;
    this.first ??= prompt;
    const { cli } = this;
    const b = cli.build({ model: this.model, yolo: this.perms.auto, session: this.session, effort: this.cfg.effort, lean: this.lean, prompt });
    const s = { text: '', error: null, usage: (x, turns) => addUsage(this.usage, { ...x, turns }), step: (n, d) => this.ui?.step(String(n).toLowerCase(), String(d).replace(/\s+/g, ' ').slice(0, 140)) };
    const stop = new AbortController();
    const idleMs = (this.cfg.idleTimeout ?? 900) * 1000;
    let idle; const alive = () => { clearTimeout(idle); idle = setTimeout(() => { s.error = `no output for ${idleMs / 1000}s`; stop.abort(); }, idleMs); };
    alive();
    let logTail = '';
    const r = await exec(this.id, b.args, {
      cwd: this.root, env: process.env, timeout: 0, input: b.stdin ? prompt : undefined,
      signal: this.signal ? AbortSignal.any([this.signal, stop.signal]) : stop.signal,
      onLine: cli.event && ((l) => { alive(); if (l.startsWith('{')) { let e; try { e = JSON.parse(l); } catch { return; } cli.event(e, s); } }),
      onErr: (d) => {
        if (!cli.fatal) return;
        const lines = (logTail + d).split('\n'); logTail = lines.pop();
        for (const l of lines) { const f = cli.fatal(l); if (f && !s.error) { s.error = f; stop.abort(); } }
      },
    });
    clearTimeout(idle);
    this.signal?.throwIfAborted();
    if (s.session) this.session = s.session;
    if (r.code === 127) throw new Error(`${cli.label} is not installed. Install it: ${cli.install}`);
    if (cli.whole && !s.error && r.out.trim()) try { cli.whole(r.out, s); } catch { s.error = `could not read its output: ${r.out.slice(0, 200)}`; }
    if (s.error || (r.code && !s.text)) throw new Error(`${cli.label}: ${(s.error || r.err || r.out || `exit ${r.code}`).trim().slice(0, 500)}`);
    return { text: s.text.trim() };
  }
}
