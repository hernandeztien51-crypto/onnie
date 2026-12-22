import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const estTokens = (s) => Math.ceil(s.length / 4);
export const sleep = (ms, signal) =>
  new Promise((res, rej) => {
    if (signal?.aborted) return rej(signal.reason);
    const t = setTimeout(res, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); rej(signal.reason); }, { once: true });
  });

export const onPath = (bin) => (process.env.PATH ?? '').split(path.delimiter).some((d) => d && existsSync(path.join(d, bin)));
/** Android itself has sh but no bash. */
let sh; export const shell = () => (sh ??= onPath('bash') ? 'bash' : 'sh');
export const termux = () => /com\.termux/.test(process.env.PREFIX ?? '');

export const emptyUsage = () => ({ input: 0, cached: 0, output: 0, cost: 0, turns: 0 });
export function addUsage(a, b) {
  for (const k of Object.keys(a)) a[k] += b?.[k] ?? 0;
  return a;
}

/** Kill a whole process group; children of a shell outlive the shell otherwise. */
export function killTree(child) {
  const send = (sig) => { try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch {} } };
  send('SIGTERM');
  setTimeout(() => send('SIGKILL'), 1500).unref();
}

/**
 * Run a program. Resolves (never rejects) once it exits. If it leaves a background child
 * holding stdout open, we stop waiting shortly after the exit instead of hanging.
 */
export function exec(cmd, args, { cwd, env, input, timeout = 120_000, signal, onLine, onErr, maxBuffer = 4_000_000 } = {}) {
  return new Promise((resolve) => {
    let out = '', err = '', all = '', timedOut = false, done = false, pending = '';
    let child;
    try {
      const full = { ...(env ?? process.env) };
      if (cwd) full.PWD = cwd; // some CLIs trust PWD over the real working directory
      delete full.NODE_TEST_CONTEXT; // inherited, it makes a nested "node --test" always exit 0
      child = spawn(cmd, args, { cwd, env: full, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve({ code: 127, out: '', err: String(e.message), all: String(e.message), timedOut });
    }
    const timer = timeout ? setTimeout(() => { timedOut = true; killTree(child); }, timeout) : null;
    const abort = () => killTree(child);
    if (signal?.aborted) abort();
    signal?.addEventListener('abort', abort, { once: true });
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (pending && onLine) onLine(pending);
      child.stdout?.destroy(); child.stderr?.destroy();
      resolve({ code, out, err, all, timedOut });
    };
    // Past the cap, drop the middle rather than the end: failures are reported last.
    const cap = (s) => (s.length > maxBuffer ? s.slice(0, maxBuffer / 4) + '\n[... output dropped ...]\n' + s.slice(-maxBuffer / 2) : s);
    child.stdout.setEncoding('utf8').on('data', (d) => {
      out = cap(out + d); all = cap(all + d);
      if (onLine) {
        const lines = (pending + d).split('\n');
        pending = lines.pop();
        for (const l of lines) onLine(l);
      }
    });
    child.stderr.setEncoding('utf8').on('data', (d) => { err = cap(err + d); all = cap(all + d); onErr?.(d); });
    child.on('error', (e) => { err += e.message; all += e.message; finish(127); });
    child.on('close', (code) => finish(code ?? 1));
    child.on('exit', (code) => setTimeout(() => finish(code ?? 1), 300));
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

let spillDir, spillN = 0;
export const getSpillDir = () => (spillDir ??= mkdtempSync(path.join(os.tmpdir(), 'onnie-')));

const IMPORTANT = /\b(error|fail(ed|ure|ing)?|exception|traceback|panic|assert\w*|expected|received|not ok|undefined|cannot|denied|warning: unused)\b|✗|✖|^\s*at .+:\d+/i;

/**
 * Shrink command output without hiding why something failed: strip terminal noise, fold
 * repeats, then keep the head, the tail and error lines. The full text goes to a file the
 * model can open, so nothing is lost.
 */
export function squeeze(text, max = 6000) {
  let s = text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, '')
    .replace(/\r\n/g, '\n')
    .split('\n').map((l) => l.slice(l.lastIndexOf('\r') + 1).trimEnd());
  const folded = [];
  for (let i = 0; i < s.length; i++) {
    let n = 1;
    while (i + n < s.length && s[i + n] === s[i]) n++;
    folded.push(s[i]);
    if (n > 2 && s[i]) folded.push(`[previous line x${n}]`);
    else if (n === 2 && s[i]) folded.push(s[i]);
    i += n - 1;
  }
  s = folded.map((l) => (l.length > 600 ? l.slice(0, 400) + ` [... ${l.length - 500} chars ...] ` + l.slice(-100) : l));
  const full = s.join('\n').trim();
  if (full.length <= max) return full;

  const file = path.join(getSpillDir(), `output-${++spillN}.txt`);
  writeFileSync(file, text);
  const lines = full.split('\n');
  const keep = new Set();
  let left = max;
  const take = (i) => {
    if (i < 0 || i >= lines.length || keep.has(i)) return true;
    if (lines[i].length + 1 > left) return false;
    left -= lines[i].length + 1; keep.add(i); return true;
  };
  for (let i = 0; left > max * 0.8 && take(i); i++);
  for (let i = lines.length - 1; left > max * 0.35 && take(i); i--);
  for (let i = 0; i < lines.length; i++) if (IMPORTANT.test(lines[i]) && !(take(i) && take(i + 1))) break;
  const res = [];
  let prev = -1;
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (i !== prev + 1) res.push(`[... ${i - prev - 1} lines ...]`);
    res.push(lines[i]); prev = i;
  }
  if (prev < lines.length - 1) res.push(`[... ${lines.length - 1 - prev} lines ...]`);
  return res.join('\n') + `\n[full output: ${file}]`;
}
