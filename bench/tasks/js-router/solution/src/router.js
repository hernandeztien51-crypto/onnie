import { reply } from './reply.js';

const split = (p) => p.split('/').filter(Boolean);
const weight = (s) => (s === '*' ? 2 : s.startsWith(':') ? 1 : 0);

export class Router {
  #routes = [];

  on(method, path, handler) {
    this.#routes.push({ method, segs: split(path), handler });
    this.#routes.sort((a, b) => {
      for (let i = 0; i < Math.min(a.segs.length, b.segs.length); i++) {
        const d = weight(a.segs[i]) - weight(b.segs[i]);
        if (d) return d;
      }
      return b.segs.length - a.segs.length;
    });
    return this;
  }

  /** req: { method, url }. Handlers get (req, params) and return a reply. */
  async handle(req) {
    let parts;
    try { parts = split(req.url.split('?')[0]).map(decodeURIComponent); } catch { return reply(400, 'bad request'); }
    const found = this.#routes.map((r) => ({ r, params: match(r.segs, parts) })).filter((x) => x.params);
    if (!found.length) return reply(404, 'not found');
    const pick = (m) => found.find((x) => x.r.method === m);
    const hit = pick(req.method) ?? (req.method === 'HEAD' ? pick('GET') : undefined);
    if (!hit) return reply(405, 'method not allowed', { allow: [...new Set(found.map((x) => x.r.method))].sort().join(', ') });
    const res = await hit.r.handler(req, hit.params);
    return req.method === 'HEAD' ? { ...res, body: '' } : res;
  }
}

function match(segs, parts) {
  const params = {};
  for (const [i, s] of segs.entries()) {
    if (s === '*') return { ...params, rest: parts.slice(i).join('/') };
    if (i >= parts.length) return null;
    if (s.startsWith(':')) params[s.slice(1)] = parts[i];
    else if (s !== parts[i]) return null;
  }
  return segs.length === parts.length ? params : null;
}
