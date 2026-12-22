import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { exec } from '../src/util.js';
import { Perms } from '../src/ui.js';

process.env.ONNIE_HOME = mkdtempSync(path.join(os.tmpdir(), 'onnie-home-'));

export async function project(files, { git = true } = {}) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'onnie-t-')));
  for (const [f, c] of Object.entries(files)) { mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); writeFileSync(path.join(root, f), c); }
  if (git) await exec('bash', ['-c', 'git init -q && git add -A && git -c user.name=t -c user.email=t@localhost commit -qm start'], { cwd: root });
  return root;
}

const sse = (o) => `data: ${JSON.stringify(o)}\n\n`;
/** A fake OpenAI-style server. Each script step is text, a list of [tool, args], or a function (req, res, body). */
export async function fakeModel(script) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let b = ''; req.on('data', (d) => (b += d)).on('end', () => {
      const body = JSON.parse(b); seen.push(body);
      const steps = typeof script === 'function' ? script(body, seen.length) : script[Math.min(seen.length, script.length) - 1];
      if (typeof steps === 'function') return steps(req, res, body);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (typeof steps === 'string') res.write(sse({ choices: [{ delta: { content: steps } }] }));
      else steps.forEach(([name, args], i) => {
        const raw = typeof args === 'string' ? args : JSON.stringify(args), mid = raw.length >> 1;
        res.write(sse({ choices: [{ delta: { tool_calls: [{ index: i, id: `c${seen.length}_${i}`, function: { name, arguments: raw.slice(0, mid) } }] } }] }));
        res.write(sse({ choices: [{ delta: { tool_calls: [{ index: i, function: { arguments: raw.slice(mid) } }] } }] }));
      });
      res.write(sse({ choices: [{ delta: {}, finish_reason: typeof steps === 'string' ? 'stop' : 'tool_calls' }] }));
      res.end(sse({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 40 } } }) + 'data: [DONE]\n\n');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => { server.closeAllConnections(); server.close(); } };
}
export const cfgFor = (...models) => ({ providers: Object.fromEntries(models.map((m, i) => [`fake${i || ''}`, { baseURL: m.url, local: true }])) });
export const yolo = () => new Perms({ auto: true });
export const PKG = '{"type":"module","scripts":{"test":"node --test"}}';
