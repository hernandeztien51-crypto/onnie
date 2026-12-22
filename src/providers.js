// Model APIs. Each client owns an append-only conversation: history is never rewritten,
// which keeps provider prompt caches warm and keeps Claude's thinking blocks valid.
import { sleep } from './util.js';

const oa = (baseURL, env) => ({ kind: 'openai', baseURL, env });
export const PROVIDERS = {
  anthropic: { kind: 'anthropic', env: 'ANTHROPIC_API_KEY' },
  openai: oa('https://api.openai.com/v1', 'OPENAI_API_KEY'),
  openrouter: oa('https://openrouter.ai/api/v1', 'OPENROUTER_API_KEY'),
  zen: oa('https://opencode.ai/zen/v1', 'OPENCODE_API_KEY'),
  google: oa('https://generativelanguage.googleapis.com/v1beta/openai', 'GEMINI_API_KEY'),
  venice: oa('https://api.venice.ai/api/v1', 'VENICE_API_KEY'),
  chutes: oa('https://llm.chutes.ai/v1', 'CHUTES_API_KEY'),
  groq: oa('https://api.groq.com/openai/v1', 'GROQ_API_KEY'),
  cerebras: oa('https://api.cerebras.ai/v1', 'CEREBRAS_API_KEY'),
  deepseek: oa('https://api.deepseek.com/v1', 'DEEPSEEK_API_KEY'),
  mistral: oa('https://api.mistral.ai/v1', 'MISTRAL_API_KEY'),
  xai: oa('https://api.x.ai/v1', 'XAI_API_KEY'),
  together: oa('https://api.together.xyz/v1', 'TOGETHER_API_KEY'),
  ollama: { ...oa('http://localhost:11434/v1', null), local: true },
  lmstudio: { ...oa('http://localhost:1234/v1', null), local: true },
};

export class ApiError extends Error {
  constructor(message, { status, retryable = false, retryAfter } = {}) {
    super(message);
    Object.assign(this, { status, retryable, retryAfter });
  }
}

// A spent quota does not come back in seconds. Fail fast so the next target can take over.
const EXHAUSTED = /per[- ]day|daily limit|insufficient|more credits|quota|billing|usage limit/i;

function toApiError(status, body, headers) {
  const e = body?.error ?? body?.detail ?? body;
  const msg = [e?.message, e?.metadata?.raw].filter(Boolean).join(': ') || (typeof body === 'string' ? body.slice(0, 300) : JSON.stringify(body).slice(0, 300));
  const wait = Number(headers?.get?.('retry-after') ?? e?.metadata?.retry_after_seconds);
  return new ApiError(`${status}: ${msg}`, {
    status,
    retryable: (status === 408 || status === 409 || status === 429 || status >= 500) && !EXHAUSTED.test(msg),
    retryAfter: Number.isFinite(wait) ? wait : undefined,
  });
}

export async function withRetry(fn, { signal, tries = 5, base = 1000, onRetry } = {}) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (signal?.aborted) throw signal.reason ?? e;
      const retryable = e instanceof ApiError ? e.retryable : e instanceof TypeError || e.name === 'TimeoutError';
      const wait = Math.max((e.retryAfter ?? 0) * 1000, base * 2 ** (i - 1) * (0.75 + Math.random() / 2));
      if (!retryable || i >= tries || wait > 60_000) throw e;
      onRetry?.(e, wait);
      await sleep(wait, signal);
    }
  }
}

/** Parse tool arguments strictly. Broken JSON becomes an error the model can see and fix. */
export function parseArgs(raw) {
  try {
    const args = JSON.parse(raw || '{}');
    if (args && typeof args === 'object' && !Array.isArray(args)) return { args };
    return { args: {}, bad: 'arguments must be a JSON object' };
  } catch (e) {
    return { args: {}, bad: `arguments were not valid JSON (${e.message}). Nothing ran; send the call again.` };
  }
}

function mergeReasoning(list, chunk) {
  for (const d of chunk) {
    const last = list.at(-1);
    if (last && last.type === d.type && last.index === d.index && !last.signature) {
      for (const k of ['text', 'summary', 'data']) if (d[k]) last[k] = (last[k] ?? '') + d[k];
      if (d.signature) last.signature = d.signature;
    } else list.push({ ...d });
  }
}

export class OpenAIClient {
  constructor({ provider, baseURL, key, model, system, tools, effort, onRetry, idleMs = 240_000 }) {
    Object.assign(this, { provider, baseURL, key, model, effort, onRetry, idleMs });
    this.messages = [{ role: 'system', content: system }];
    this.tools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } }));
  }
  user(text) { this.messages.push({ role: 'user', content: text }); }
  results(list) { for (const r of list) this.messages.push({ role: 'tool', tool_call_id: r.id, content: r.content || '(no output)' }); }

  async send({ signal, onText } = {}) {
    const r = await withRetry(() => this.#once(signal, onText), { signal, onRetry: this.onRetry });
    this.messages.push(r.message);
    return r;
  }

  async #once(signal, onText) {
    const body = { model: this.model, messages: this.messages, stream: true, stream_options: { include_usage: true } };
    if (this.tools.length) body.tools = this.tools;
    if (this.effort) {
      if (this.provider === 'openrouter') body.reasoning = { effort: this.effort };
      else body.reasoning_effort = this.effort;
    }
    if (this.provider === 'openrouter') {
      body.usage = { include: true };
      if (this.model.startsWith('anthropic/')) body.cache_control = { type: 'ephemeral' };
    }
    const idle = new AbortController();
    let timer;
    const alive = () => { clearTimeout(timer); timer = setTimeout(() => idle.abort(new ApiError(`no data for ${this.idleMs / 1000}s`, { retryable: true })), this.idleMs); };
    alive();
    try {
      const res = await fetch(`${this.baseURL}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(this.key ? { authorization: `Bearer ${this.key}` } : {}) },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, idle.signal]) : idle.signal,
      });
      if (!res.ok) {
        const t = await res.text();
        let j = t; try { j = JSON.parse(t); } catch {}
        throw toApiError(res.status, j, res.headers);
      }
      const acc = { text: '', reasoning: '', rkey: null, details: [], calls: [], usage: null, finish: null };
      const onChunk = (j) => {
        if (j.error) throw toApiError(Number(j.error.code) || 502, j);
        if (j.usage) acc.usage = j.usage;
        const c = j.choices?.[0];
        if (!c) return;
        if (c.finish_reason) acc.finish = c.finish_reason;
        const d = c.delta ?? c.message ?? {};
        if (d.content) { acc.text += d.content; onText?.(d.content); }
        for (const k of ['reasoning_content', 'reasoning']) if (typeof d[k] === 'string' && d[k]) { acc.rkey ??= k; if (acc.rkey === k) acc.reasoning += d[k]; }
        if (d.reasoning_details) mergeReasoning(acc.details, d.reasoning_details);
        for (const [n, t] of (d.tool_calls ?? []).entries()) {
          const slot = (acc.calls[t.index ?? n] ??= { id: '', name: '', raw: '' });
          if (t.id) slot.id = t.id;
          if (t.function?.name) slot.name = t.function.name;
          if (t.function?.arguments) slot.raw += typeof t.function.arguments === 'string' ? t.function.arguments : JSON.stringify(t.function.arguments);
        }
      };
      if ((res.headers.get('content-type') ?? '').includes('application/json')) onChunk(await res.json());
      else {
        let buf = '';
        const dec = new TextDecoder();
        for await (const part of res.body) {
          alive();
          buf += dec.decode(part, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop();
          for (const l of lines) {
            const data = l.startsWith('data:') ? l.slice(5).trim() : '';
            if (data && data !== '[DONE]') onChunk(JSON.parse(data));
          }
        }
        // A dropped connection can end the body cleanly; without this a cut-off edit would run.
        if (!acc.finish) throw new ApiError('stream ended early', { retryable: true });
      }
      return this.#finish(acc);
    } catch (e) {
      if (idle.signal.aborted && !signal?.aborted) throw idle.signal.reason;
      if (e instanceof SyntaxError) throw new ApiError('malformed stream', { retryable: true });
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  #finish(acc) {
    const cut = acc.finish === 'length';
    const calls = acc.calls.filter(Boolean).map((c, i) => {
      const p = parseArgs(c.raw);
      return { id: c.id || `call_${Date.now()}_${i}`, name: c.name, args: p.args, raw: p.bad ? '{}' : c.raw || '{}', bad: cut ? 'the reply hit the output limit, so this call was cut off. Split it into smaller calls.' : p.bad };
    });
    const message = { role: 'assistant', content: acc.text || (calls.length ? null : '') };
    if (calls.length) message.tool_calls = calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.raw } }));
    if (acc.details.length) message.reasoning_details = acc.details;
    else if (acc.reasoning) message[acc.rkey] = acc.reasoning;
    const u = acc.usage ?? {};
    return {
      message, text: acc.text, calls,
      usage: { input: u.prompt_tokens ?? 0, cached: u.prompt_tokens_details?.cached_tokens ?? 0, output: u.completion_tokens ?? 0, cost: u.cost ?? 0, turns: 1 },
    };
  }
}

const ADAPTIVE = /claude-(fable|mythos|opus|sonnet|haiku)-(5|4-[678])/;
const FALLBACK = /claude-(fable-5-[12]|opus-5(-[56])?|sonnet-5-[56])$/;

export class AnthropicClient {
  constructor({ key, model, system, tools, effort, baseURL, onRetry }) {
    Object.assign(this, { key, model, effort, baseURL, onRetry });
    this.system = [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }];
    this.messages = [];
    this.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema, eager_input_streaming: true }));
    this.schemas = Object.fromEntries(tools.map((t) => [t.name, t.schema]));
  }
  user(text) {
    const last = this.messages.at(-1);
    if (last?.role === 'user') last.content.push({ type: 'text', text }); // not sent yet, so still append-only
    else this.messages.push({ role: 'user', content: [{ type: 'text', text }] });
  }
  results(list) {
    this.messages.push({ role: 'user', content: list.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: r.content || '(no output)', is_error: !!r.isError })) });
  }

  async #sdk() {
    if (this.client) return this.client;
    let mod;
    try { mod = await import('@anthropic-ai/sdk'); } catch { throw new ApiError('The Claude API needs its SDK: npm install -g @anthropic-ai/sdk'); }
    this.Anthropic = mod.default;
    return (this.client = new mod.default({ maxRetries: 4, ...(this.key ? { apiKey: this.key } : {}), ...(this.baseURL ? { baseURL: this.baseURL } : {}) }));
  }

  async send({ signal, onText } = {}) {
    const client = await this.#sdk();
    const params = {
      model: this.model, max_tokens: 64000, system: this.system, messages: this.messages,
      cache_control: { type: 'ephemeral' },
      ...(this.tools.length ? { tools: this.tools } : {}),
      ...(ADAPTIVE.test(this.model) ? { thinking: { type: 'adaptive' } } : {}),
      ...(this.effort ? { output_config: { effort: this.effort } } : {}),
      ...(FALLBACK.test(this.model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {}),
    };
    let m;
    try {
      const stream = client.beta.messages.stream(params, { signal });
      if (onText) stream.on('text', onText);
      m = await stream.finalMessage();
    } catch (e) {
      if (signal?.aborted) throw signal.reason ?? e;
      if (e instanceof this.Anthropic.APIError) throw new ApiError(`${e.status ?? 'network'}: ${e.message}`, { status: e.status });
      throw e;
    }
    if (m.stop_reason === 'refusal') throw new ApiError(`the model declined this request (${m.stop_details?.category ?? 'no category given'})`);
    this.messages.push({ role: 'assistant', content: m.content });
    const cut = m.stop_reason !== 'tool_use';
    const calls = m.content.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, args: b.input ?? {}, bad: cut ? 'the reply was cut off, so this call did not run. Split it into smaller calls.' : undefined }));
    const u = m.usage, cr = u.cache_read_input_tokens ?? 0, cw = u.cache_creation_input_tokens ?? 0;
    return {
      calls, text: m.content.filter((b) => b.type === 'text').map((b) => b.text).join(''),
      usage: { input: u.input_tokens + cr + cw, cached: cr, output: u.output_tokens, cost: 0, turns: 1 },
    };
  }
}

export function resolveApi(spec, cfg = {}) {
  const i = spec.indexOf('/');
  const id = i < 0 ? spec : spec.slice(0, i);
  const p = { ...PROVIDERS, ...cfg.providers }[id];
  if (!p || i < 0) return null;
  const key = p.env ? process.env[p.env] || cfg.keys?.[id] : p.key;
  return { ...p, kind: p.kind ?? 'openai', id, model: spec.slice(i + 1), key };
}

export function createClient(spec, opts, cfg) {
  const p = resolveApi(spec, cfg);
  if (!p) throw new ApiError(`Unknown model "${spec}". Use provider/model, for example openrouter/z-ai/glm-5.3:free. Run "onnie doctor" for the list.`);
  if (!p.key && !p.local && p.kind === 'openai' && p.env) throw new ApiError(`${p.id} needs a key: set ${p.env}.`);
  const common = { ...opts, provider: p.id, model: p.model, key: p.key, baseURL: p.baseURL };
  return p.kind === 'anthropic' ? new AnthropicClient(common) : new OpenAIClient(common);
}

/** Provider keys must not leak into commands the model runs. */
export function scrubbedEnv(cfg = {}) {
  const env = { ...process.env };
  for (const p of Object.values({ ...PROVIDERS, ...cfg.providers })) if (p.env) delete env[p.env];
  return env;
}
