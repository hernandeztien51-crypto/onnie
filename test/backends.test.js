import './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CliRunner, CLIS } from '../src/backends.js';
import { AnthropicClient } from '../src/providers.js';
import { TOOLS } from '../src/tools.js';
import { makeRunner, solve } from '../src/solve.js';
import { Perms } from '../src/ui.js';
import { PKG, project, yolo } from './helpers.js';

const bin = mkdtempSync(path.join(os.tmpdir(), 'onnie-bin-'));
process.env.PATH = `${bin}:${process.env.PATH}`;
const fake = (name, body) => { const f = path.join(bin, name); writeFileSync(f, `#!/usr/bin/env node\nconst say=(o)=>console.log(JSON.stringify(o));const args=process.argv.slice(2);\n${body}`); chmodSync(f, 0o755); };
const runner = (spec, root, cfg = {}) => new CliRunner({ spec, root, cfg, perms: yolo() });

test('opencode: reads text, usage and session, then resumes it', async () => {
  // Event shapes captured from opencode 1.19.6.
  fake('opencode', `say({type:'step_finish',sessionID:'s1',part:{tokens:{input:10,output:2,reasoning:1,cache:{read:90,write:0}},cost:0}});say({type:'text',sessionID:'s1',part:{text:args.includes('s1')?'resumed':'first'}})`);
  const r = runner('opencode/a/b', await project({}));
  assert.equal((await r.run('x')).text, 'first'); assert.equal((await r.run('y')).text, 'resumed');
  assert.deepEqual(r.usage, { input: 200, cached: 180, output: 6, cost: 0, turns: 2 });
});
test('opencode: a spent quota stops at once instead of retrying forever', async () => {
  fake('opencode', `console.error('level=ERROR message="stream error" small=true error.error="usage limit title"');console.error('level=ERROR message="stream error" small=false error.error="AI_APICallError: Free usage limit reached."');setTimeout(()=>{},60000)`);
  const t0 = Date.now(); await assert.rejects(runner('opencode', await project({})).run('x'), /Free usage limit/); assert.ok(Date.now() - t0 < 5000);
});
test('claude: stream-json', async () => {
  fake('claude', `let i='';process.stdin.on('data',d=>i+=d).on('end',()=>{say({type:'system',session_id:'c1'});say({type:'result',result:i+(args.includes('--resume')?'!':''),session_id:'c1',is_error:false,num_turns:3,total_cost_usd:.5,usage:{input_tokens:2,cache_read_input_tokens:10,cache_creation_input_tokens:5,output_tokens:4}})})`);
  const r = runner('claude/haiku', await project({}));
  assert.equal((await r.run('hey')).text, 'hey'); assert.equal((await r.run('hey')).text, 'hey!');
  assert.deepEqual(r.usage, { input: 34, cached: 20, output: 8, cost: 1, turns: 6 });
});
test('codex and gemini', async () => {
  fake('codex', `process.stdin.resume().on('end',()=>{say({type:'thread.started',thread_id:'t'});say({type:'item.completed',item:{type:'agent_message',text:args.join(' ')}});say({type:'turn.completed',usage:{input_tokens:9,cached_input_tokens:3,output_tokens:1}})})`);
  const r = runner('codex/gpt', await project({}));
  assert.match((await r.run('x')).text, /^exec .*--json -m gpt -$/); assert.match((await r.run('x')).text, /resume t -$/); assert.equal(r.usage.cached, 6);
  fake('gemini', `console.log('Loaded cached credentials.');say({response:'hi',stats:{models:{g:{api:{totalRequests:2},tokens:{prompt:5,candidates:1,cached:0,thoughts:2}}}}})`);
  const g = runner('gemini', await project({})); assert.equal((await g.run('x')).text, 'hi'); assert.equal(g.usage.output, 3);
});
test('idle programs are stopped, missing ones explain how to install', async () => {
  fake('claude', 'setTimeout(()=>{},60000)');
  await assert.rejects(runner('claude', await project({}), { idleTimeout: 1 }).run('x'), /no output for 1s/);
  const p = process.env.PATH; process.env.PATH = bin;
  try { await assert.rejects(runner('copilot', '/').run('x'), /npm install -g @github\/copilot/); } finally { process.env.PATH = p; }
});
test('without --yolo no CLI gets a skip-all-approvals flag', () => {
  for (const [id, c] of Object.entries(CLIS)) {
    const a = c.build({ prompt: 'p', yolo: false }).args.join(' ');
    assert.doesNotMatch(a, /yolo|bypass|allow-all|--auto|danger/i, id);
  }
});
test('lean mode trims Claude Code, and can be turned off', () => {
  assert.ok(CLIS.claude.build({ lean: true }).args.includes('--strict-mcp-config')); assert.ok(!CLIS.claude.build({}).args.includes('--tools'));
});
test('freebuff is never automated', () => assert.throws(() => makeRunner('freebuff', { perms: new Perms({}) }), /terms forbid/));
test('a CLI result is checked like any other', async () => {
  fake('claude', `require('fs').writeFileSync('a.js','export const a=1;');let n=args.includes('--resume');if(n)require('fs').writeFileSync('a.js','export const a=2;');say({type:'result',result:'ok',session_id:'z',usage:{}})`);
  const root = await project({ 'package.json': PKG, 'a.js': 'export const a=0;', 'a.test.js': "import {a} from './a.js'; import t from 'node:test'; import s from 'node:assert'; t('a',()=>s.equal(a,2));" });
  const r = await solve(['claude'], 'make a 2', { root, opts: { cfg: {}, perms: yolo(), features: { fast: false } } });
  assert.equal(r.status, 'passed'); assert.equal(r.rounds, 2);
});

test('Claude API: request shape, append-only history, cut-off calls do not run', async () => {
  const seen = []; let n = 0;
  const server = http.createServer((req, res) => {
    let b = ''; req.on('data', (d) => (b += d)).on('end', () => {
      seen.push({ body: JSON.parse(b), beta: req.headers['anthropic-beta'] }); n++;
      const ev = (type, o) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      ev('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [], stop_reason: null, usage: { input_tokens: 3, cache_read_input_tokens: 7, cache_creation_input_tokens: 0, output_tokens: 1 } } });
      ev('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
      ev('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: 'sig' } });
      ev('content_block_stop', { index: 0 });
      ev('content_block_start', { index: 1, content_block: { type: 'tool_use', id: `t${n}`, name: 'read', input: {} } });
      ev('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '{"paths":["a"]}' } });
      ev('content_block_stop', { index: 1 });
      ev('message_delta', { delta: { stop_reason: n === 1 ? 'tool_use' : 'max_tokens' }, usage: { output_tokens: 5 } });
      ev('message_stop', {}); res.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const c = new AnthropicClient({ key: 'k', model: 'claude-opus-5-6', system: 's', tools: TOOLS, effort: 'high', baseURL: `http://127.0.0.1:${server.address().port}` });
  c.user('go');
  const a = await c.send(); assert.deepEqual(a.calls[0], { id: 't1', name: 'read', args: { paths: ['a'] }, bad: undefined });
  assert.deepEqual(a.usage, { input: 10, cached: 7, output: 5, cost: 0, turns: 1 });
  c.results([{ id: 't1', content: 'x' }]);
  assert.match((await c.send()).calls[0].bad, /cut off/);
  const [one, two] = seen;
  assert.deepEqual(one.body.thinking, { type: 'adaptive' }); assert.deepEqual(one.body.output_config, { effort: 'high' }); assert.match(one.beta, /server-side-fallback/);
  assert.equal(two.body.messages[1].content[0].signature, 'sig'); assert.deepEqual(two.body.messages.slice(0, 1), one.body.messages);
  server.closeAllConnections(); server.close();
});
