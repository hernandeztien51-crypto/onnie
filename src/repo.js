// Finds the files that matter for a task before the first model call. Exploration turns are
// the largest avoidable cost in an agent: each one resends the whole conversation.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { estTokens, exec } from './util.js';

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'target', 'vendor', '__pycache__', '.venv', 'venv', '.next', 'coverage', '.cache']);
const CODE = /\.(m?[jt]sx?|cjs|py|go|rs|java|kt|rb|php|c|h|cc|cpp|hpp|cs|swift|scala|lua|sh|sql|vue|svelte|ex|exs|zig|dart)$/;
const NOISE = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock|uv\.lock)$|\.min\.(js|css)$|\.(png|jpe?g|gif|ico|woff2?|ttf|pdf|zip|gz|mp4|map|snap)$/;

const SYMBOLS = [
  [/\.(m?[jt]sx?|cjs|vue|svelte)$/, /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum)\s+([\w$]+)|^(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s*)?(?:\(|function|[\w$]+\s*=>)|^\s{2,4}(?:static\s+)?(?:async\s+)?(#?[\w$]+)\([^)]*\)\s*\{/],
  [/\.py$/, /^\s*(?:async\s+)?(?:def|class)\s+(\w+)/],
  [/\.go$/, /^(?:func\s+(?:\([^)]*\)\s*)?|type\s+)(\w+)/],
  [/\.rs$/, /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|mod)\s+(\w+)/],
  [/\.(java|kt|cs|scala|swift|dart|php)$/, /^\s*(?:(?:public|private|protected|internal|static|final|abstract|override|open|data|async)\s+)*(?:class|interface|enum|struct|object|fun|func|function|record)\s+(\w+)/],
  [/\.(rb|ex|exs|lua)$/, /^\s*(?:local\s+)?(?:def|defp|defmodule|class|module|function)\s+([\w.?!:]+)/],
  [/\.(c|h|cc|cpp|hpp|zig)$/, /^(?!\s)(?:[\w*&:<>,]+\s+)+\*?([\w:~]+)\s*\([^;]*$/],
  [/\.sh$/, /^(?:function\s+)?(\w+)\s*\(\)/],
];
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'constructor']);

export function symbols(src, file) {
  const re = SYMBOLS.find(([ext]) => ext.test(file))?.[1];
  if (!re) return [];
  const out = [];
  for (const [i, line] of src.split('\n').entries()) {
    if (line.length > 300) continue;
    const m = line.match(re);
    const name = m?.slice(1).find(Boolean);
    if (name && !KEYWORDS.has(name)) out.push({ name, line: i + 1 });
  }
  return out;
}
export const outline = (src, file, max = 60, after = 0) =>
  symbols(src, file).filter((s) => s.line > after).slice(0, max).map((s) => `${s.line}: ${s.name}`).join('\n') || '(no outline)';

export async function listFiles(root) {
  const r = await exec('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: root, timeout: 15_000 });
  if (r.code === 0) return r.out.split('\0').filter((f) => f && !NOISE.test(f) && !f.split('/').some((d) => SKIP.has(d)));
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 8 || out.length > 5000) return;
    let items; try { items = readdirSync(path.join(root, dir), { withFileTypes: true }); } catch { return; }
    for (const e of items) {
      const p = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!SKIP.has(e.name) && !e.name.startsWith('.')) walk(p, depth + 1); } else if (e.isFile() && !NOISE.test(p)) out.push(p);
    }
  };
  walk('', 0);
  return out;
}

const STOP = new Set('the and for with that this from into when then should must have has not are was were will can all any use using file files code function test tests make sure add fix bug change update return returns value error does each only after before such than them they your you our its also but out new run'.split(' '));
const split = (w) => w.replace(/([a-z\d])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z\d]+/);
export function terms(text) {
  const t = new Map();
  const put = (w, n) => { if (w.length > 2 && !STOP.has(w)) t.set(w, Math.max(t.get(w) ?? 0, n)); };
  for (const w of text.match(/[A-Za-z_$][\w$.-]*/g) ?? []) {
    if (/[a-z][A-Z]|_|\./.test(w)) put(w.toLowerCase().replace(/[.]+$/, ''), 3); // looks like an identifier
    for (const s of split(w)) { put(s, 1); if (s.endsWith('s')) put(s.slice(0, -1), 1); }
  }
  return t;
}

const CACHE = new Map();
function load(root, f) {
  try {
    const abs = path.join(root, f), st = statSync(abs);
    if (st.size > 300_000) return null;
    const key = `${st.mtimeMs}:${st.size}`, hit = CACHE.get(abs);
    if (hit?.key === key) return hit;
    const src = readFileSync(abs, 'utf8');
    if (src.slice(0, 2000).includes('\0')) return null;
    const rec = { key, src, low: src.toLowerCase(), syms: symbols(src, f) };
    CACHE.set(abs, rec);
    return rec;
  } catch { return null; }
}

/** Rank files by how well path, symbols and contents match the task (rare words count more). */
export function rank(root, files, task) {
  const want = terms(task);
  const low = task.toLowerCase();
  const pool = files.length > 4000 ? files.filter((f) => split(f).some((w) => want.has(w))).slice(0, 4000) : files;
  const docs = pool.map((f) => ({ f, d: load(root, f) })).filter((x) => x.d);
  const df = new Map();
  for (const { d } of docs) for (const w of want.keys()) if (d.low.includes(w)) df.set(w, (df.get(w) ?? 0) + 1);
  const scored = docs.map(({ f, d }) => {
    let s = 0;
    const base = path.basename(f).toLowerCase(), parts = new Set(split(f));
    const named = low.includes(f.toLowerCase()) || (base.length > 4 && base.includes('.') && low.includes(base));
    if (named) s += 100;
    const names = new Set(d.syms.flatMap((x) => [x.name.toLowerCase(), ...split(x.name)]));
    for (const [w, k] of want) {
      const idf = Math.log(1 + docs.length / (df.get(w) ?? docs.length));
      if (parts.has(w)) s += 4 * k * idf;
      if (names.has(w)) s += 3 * k * idf;
      else if (d.low.includes(w)) s += k * idf;
    }
    if (!CODE.test(f)) s *= 0.5;
    return { f, s, named, d };
  });
  return scored.sort((a, b) => b.s - a.s || a.f.localeCompare(b.f));
}

/** A compact brief: file tree with symbols (best matches first) plus the likeliest files in full. */
export async function brief(root, task, { mapTokens = 900, preloadTokens = 5000 } = {}) {
  const files = await listFiles(root);
  if (!files.length) return { text: 'The project directory is empty.', preloaded: [] };
  const ranked = rank(root, files, task);
  const top = ranked[0]?.s ?? 0;
  const pre = [];
  let left = preloadTokens;
  for (const r of ranked.slice(0, 12)) {
    if (!r.named && (r.s < 3 || r.s < top * 0.35)) continue;
    const cost = estTokens(r.d.src);
    if (cost > left) continue;
    left -= cost; pre.push(r);
  }
  const have = new Set(pre.map((r) => r.f));
  let budget = mapTokens;
  const lines = [];
  for (const r of ranked) {
    if (have.has(r.f)) continue;
    const syms = [...new Set(r.d.syms.map((s) => s.name))].slice(0, r.s > 0 ? 14 : 5).join(' ');
    let line = syms ? `${r.f}: ${syms}` : r.f;
    if (estTokens(line) + 1 > budget) line = r.f;
    if (estTokens(line) + 1 > budget) break;
    budget -= estTokens(line) + 1; lines.push(line);
  }
  const hidden = files.length - pre.length - lines.length;
  const parts = [];
  if (lines.length) parts.push(`Project files (path: symbols)${hidden > 0 ? `, ${hidden} more not shown` : ''}:\n${lines.join('\n')}`);
  if (pre.length) parts.push(`Files likely to matter, already read for you:\n${pre.map((r) => `== ${r.f}\n${r.d.src.trimEnd()}`).join('\n')}`);
  return { text: parts.join('\n\n'), preloaded: pre.map((r) => r.f), ranked: ranked.slice(0, 6).filter((r) => r.s > 0).map((r) => r.f) };
}
