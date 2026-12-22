// The five tools the model gets. Fewer, denser tools mean a smaller prompt on every turn
// and fewer turns: read takes many files at once, edit takes many hunks at once.
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { exec, getSpillDir, shell, squeeze } from './util.js';
import { outline } from './repo.js';

const str = { type: 'string' };
const obj = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });

export const TOOLS = [
  { name: 'read', readOnly: true, description: 'Read files. Batch every file you need into one call. "src/a.js:40-90" reads a line range.',
    schema: obj({ paths: { type: 'array', items: str } }, ['paths']) },
  { name: 'search', readOnly: true, description: 'Regex search over file contents. Returns path:line:text.',
    schema: obj({ pattern: str, path: { ...str, description: 'file or directory, default whole project' }, glob: { ...str, description: 'e.g. *.py' } }, ['pattern']) },
  { name: 'edit', description: 'Replace exact text in a file. Each "old" must match once; include just enough lines to be unique. All edits apply or none do.',
    schema: obj({ path: str, edits: { type: 'array', items: obj({ old: str, new: str }, ['old', 'new']) } }, ['path', 'edits']) },
  { name: 'write', description: 'Create a file, or replace one completely.', schema: obj({ path: str, content: str }, ['path', 'content']) },
  { name: 'bash', description: 'Run a shell command in the project root. Chain related commands with &&. Start servers with "nohup CMD >log 2>&1 &".',
    schema: obj({ cmd: str, timeout: { type: 'number', description: 'seconds, default 120, max 1800' } }, ['cmd']) },
];

export function validate(schema, v, at = '') {
  if (schema.type === 'object') {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return `${at || 'arguments'} must be an object`;
    for (const k of schema.required ?? []) if (v[k] === undefined) return `missing "${at}${k}"`;
    for (const [k, s] of Object.entries(schema.properties)) if (v[k] != null) { const e = validate(s, v[k], `${at}${k}.`); if (e) return e; }
    return null;
  }
  const name = at.replace(/\.$/, '');
  if (schema.type === 'array') {
    if (!Array.isArray(v)) return `"${name}" must be an array`;
    for (const x of v) { const e = validate(schema.items, x, at); if (e) return e; }
    return null;
  }
  return typeof v === schema.type ? null : `"${name}" must be a ${schema.type}`;
}

/** Weaker models often send a bare string where a list is expected. Accept it; a retry costs a turn. */
export function coerce(name, a) {
  if (name === 'read') {
    if (typeof a.paths === 'string') a = { ...a, paths: [a.paths] };
    else if (!a.paths && typeof a.path === 'string') a = { paths: [a.path] };
  }
  if (name === 'edit' && !a.edits && a.old !== undefined) a = { path: a.path, edits: [{ old: a.old, new: a.new }] };
  if (name === 'edit' && typeof a.edits === 'string') { try { a = { ...a, edits: JSON.parse(a.edits) }; } catch {} }
  if (name === 'bash' && typeof a.timeout === 'string' && a.timeout.trim()) a = { ...a, timeout: Number(a.timeout) };
  return a;
}

const indentOf = (l) => l.match(/^[ \t]*/)[0];

/** Apply edits to text. Falls back to whitespace-insensitive line matching, fixing the indent. */
export function applyEdits(src, edits) {
  const crlf = src.includes('\r\n');
  let text = crlf ? src.replaceAll('\r\n', '\n') : src;
  for (const [n, e] of edits.entries()) {
    const old = e.old.replaceAll('\r\n', '\n'), neu = e.new.replaceAll('\r\n', '\n');
    const tag = edits.length > 1 ? `edit ${n + 1}: ` : '';
    if (!old) throw new Error(`${tag}"old" is empty. Use write to create or replace a file.`);
    if (old === neu) throw new Error(`${tag}"old" and "new" are identical.`);
    const first = text.indexOf(old);
    if (first >= 0) {
      if (text.indexOf(old, first + 1) >= 0) throw new Error(`${tag}"old" matches ${text.split(old).length - 1} places. Add surrounding lines to make it unique.`);
      text = text.slice(0, first) + neu + text.slice(first + old.length);
      continue;
    }
    const lines = text.split('\n');
    const want = old.replace(/^\n+|\n+$/g, '').split('\n');
    const wt = want.map((l) => l.trim());
    const hits = [];
    for (let i = 0; i + wt.length <= lines.length; i++) if (wt.every((w, j) => lines[i + j].trim() === w)) hits.push(i);
    if (hits.length === 1 && wt.some(Boolean)) {
      const k = wt.findIndex(Boolean);
      const have = indentOf(lines[hits[0] + k]), gave = indentOf(want[k]);
      const fixed = neu.replace(/^\n+|\n+$/g, '').split('\n').map((l) => {
        if (!l.trim()) return l;
        return l.startsWith(gave) ? have + l.slice(gave.length) : l;
      });
      lines.splice(hits[0], wt.length, ...(neu.trim() ? fixed : []));
      text = lines.join('\n');
      continue;
    }
    if (hits.length > 1) throw new Error(`${tag}"old" matches ${hits.length} places. Add surrounding lines to make it unique.`);
    throw new Error(`${tag}"old" was not found. Closest text in the file:\n${closest(lines, wt)}`);
  }
  return crlf ? text.replaceAll('\n', '\r\n') : text;
}

function closest(lines, want) {
  const set = new Set(want.filter((l) => l.length > 2));
  let best = 0, at = 0;
  for (let i = 0; i < lines.length; i++) {
    let s = 0;
    for (let j = 0; j < want.length && i + j < lines.length; j++) if (set.has(lines[i + j].trim())) s++;
    if (s > best) { best = s; at = i; }
  }
  if (!best) return '(nothing similar; read the file again)';
  return lines.slice(Math.max(0, at - 1), at + Math.min(want.length, 30) + 1).join('\n');
}

/** Cheap syntax check straight after an edit, so a typo is fixed now and not after a test run. */
async function syntaxError(file, env) {
  const ext = path.extname(file);
  const run = async (cmd, args) => {
    const r = await exec(cmd, args, { timeout: 8000, env, cwd: path.dirname(file) });
    return r.code && r.code !== 127 && !r.timedOut ? squeeze(r.err || r.out, 700) : null;
  };
  if (['.js', '.mjs', '.cjs'].includes(ext)) return run(process.execPath, ['--check', file]);
  if (ext === '.py') return run('python3', ['-I', '-c', 'import ast,sys\ntry: ast.parse(open(sys.argv[1],"rb").read())\nexcept SyntaxError as e: print(f"line {e.lineno}: {e.msg}: {(e.text or str()).strip()}"); sys.exit(1)', file]);
  if (ext === '.sh') return run(shell(), ['-n', file]);
  if (ext === '.json' && !/tsconfig|jsconfig|\.vscode/.test(file)) { try { JSON.parse(readFileSync(file, 'utf8')); } catch (e) { return e.message; } }
  return null;
}

const SAFE = /^(ls|cat|pwd|wc|head|tail|grep|git status|git log|git diff --stat)( [\w@%+=:,./ -]*)?$/;
export const isSafeCommand = (c) => SAFE.test(c.trim()) && !/(^|[ =])(\/|~)|\.\.| -[^ ]*\/|--(output|ext-diff|textconv|deref)|^grep.* -\w*[Rf]/.test(c);

const FILE_CHARS = 20_000, READ_CHARS = 48_000;

export class Toolbox {
  constructor({ root, env, perms, features = {}, signal }) {
    this.root = realpathSync(root);
    Object.assign(this, { env, perms, signal });
    this.features = { squeeze: true, dedupe: true, syntax: true, ...features };
    this.seen = new Map();
    this.mutated = false;
    this.ranSinceEdit = false;
  }
  forget() { this.seen.clear(); }
  rel(p) { const r = path.relative(this.root, p); return !r || r.startsWith('..') ? p : r; }

  /** Resolve a path through symlinks and refuse to leave the project unless allowed. */
  resolve(p) {
    const abs = path.resolve(this.root, p);
    let probe = abs, tail = '';
    while (!existsSync(probe) && path.dirname(probe) !== probe) { tail = path.join(path.basename(probe), tail); probe = path.dirname(probe); }
    const real = path.join(realpathSync(probe), tail).replace(/\/$/, '') || '/';
    const inside = (d) => real === d || real.startsWith(d + path.sep);
    if (!this.perms.auto && !inside(this.root) && !inside(realpathSync(getSpillDir()))) throw new Error(`${p} is outside the project. Rerun onnie with --yolo to allow that.`);
    return real;
  }

  async call(name, args) {
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) return { content: `No tool named "${name}". Tools: ${TOOLS.map((t) => t.name).join(', ')}.`, isError: true };
    args = coerce(name, args);
    const bad = validate(tool.schema, args);
    if (bad) return { content: `Invalid arguments: ${bad}.`, isError: true };
    try { return await this[name](args); } catch (e) {
      if (this.signal?.aborted) throw e;
      return { content: `Error: ${e.message}`, isError: true };
    }
  }

  async read({ paths }) {
    let left = READ_CHARS;
    const out = [];
    for (const spec of paths) {
      const m = existsSync(path.resolve(this.root, spec)) ? null : spec.match(/^(.+):(\d+)(?:-(\d+))?$/);
      const p = m ? m[1] : spec;
      try {
        const file = this.resolve(p);
        const st = statSync(file);
        if (st.isDirectory()) { out.push(`${p} is a directory; use bash ls.`); continue; }
        if (st.size > 20_000_000) { out.push(`${p} is ${(st.size / 1e6).toFixed(0)} MB; use search or bash head.`); continue; }
        const src = readFileSync(file, 'utf8');
        if (src.slice(0, 8000).includes('\0')) { out.push(`${p} is binary (${src.length} bytes).`); continue; }
        const lines = src.split('\n');
        const total = lines.at(-1) === '' ? lines.length - 1 : lines.length;
        let a = m ? Math.max(1, +m[2]) : 1, b = m ? Math.min(total, +(m[3] ?? +m[2] + 60)) : total;
        const stamp = `${file}|${a}-${b}`;
        const sig = `${st.mtimeMs}:${st.size}`;
        if (this.features.dedupe && this.seen.get(stamp) === sig) { out.push(`== ${p}${m ? `:${a}-${b}` : ''}: unchanged since you last read it above`); continue; }
        let body = lines.slice(a - 1, b).join('\n'), note = '';
        const cap = Math.min(FILE_CHARS, left);
        if (body.length > cap) {
          const cut = Math.max(0, body.lastIndexOf('\n', cap));
          body = body.slice(0, cut || cap); b = a + body.split('\n').length - 1;
          note = `\n[stopped at line ${b} of ${total}. Rest of the file:\n${outline(src, p, 60, b)}\nRead a range with "${p}:START-END".]`;
        } else this.seen.set(stamp, sig);
        left -= body.length;
        out.push(`== ${p} (${m || note ? `lines ${a}-${b} of ${total}` : `${total} lines`})\n${body}${note}`);
      } catch (e) { out.push(`== ${p}: ${e.code === 'ENOENT' ? 'no such file' : e.message}`); }
    }
    return { content: out.join('\n') };
  }

  async search({ pattern, path: p = '.', glob }) {
    const target = this.resolve(p);
    const a = ['-n', '--no-heading', '--color=never', '--max-columns=240', '--max-columns-preview', '-m', '30', '--sort=path'];
    if (glob) a.push('-g', glob);
    let r = await exec('rg', [...a, '-e', pattern, '--', this.rel(target) === target && target === this.root ? '.' : this.rel(target)], { cwd: this.root, env: this.env, timeout: 30_000, signal: this.signal });
    if (r.code === 127) r = await exec('grep', ['-rnIE', '--exclude-dir=node_modules', '--exclude-dir=.git', ...(glob ? [`--include=${glob}`] : []), '-e', pattern, '--', target], { cwd: this.root, env: this.env, timeout: 30_000, signal: this.signal });
    if (r.code > 1 && !r.out) return { content: `Search failed: ${r.err.slice(0, 400)}`, isError: true };
    const lines = r.out.split('\n').filter(Boolean).map((l) => l.replace(/^\.\//, ''));
    if (!lines.length) return { content: 'No matches.' };
    const shown = []; let n = 0;
    for (const l of lines) { if (shown.length >= 80 || (n += l.length) > 9000) break; shown.push(l); }
    return { content: shown.join('\n') + (shown.length < lines.length ? `\n[${lines.length - shown.length} more matches; narrow the pattern or path]` : '') };
  }

  async #afterWrite(file, verb) {
    this.mutated = true; this.ranSinceEdit = false;
    for (const k of this.seen.keys()) if (k.startsWith(file + '|')) this.seen.delete(k);
    const err = this.features.syntax ? await syntaxError(file, this.env) : null;
    return { content: err ? `${verb}, but the file now has a syntax error:\n${err}` : verb, isError: !!err };
  }

  /** Git runs commands named in its own files, so writing those would be a way around asking. */
  #writable(p) {
    const f = this.resolve(p), real = existsSync(path.dirname(f)) ? realpathSync(path.dirname(f)) : path.dirname(f);
    if ([f, path.join(real, path.basename(f))].some((x) => x.split(path.sep).some((d) => d.toLowerCase() === '.git'))) throw new Error('Files inside .git cannot be edited directly. Use git commands.');
    return f;
  }
  async edit({ path: p, edits }) {
    const file = this.#writable(p);
    if (!existsSync(file)) throw new Error(`${p} does not exist. Use write to create it.`);
    writeFileSync(file, applyEdits(readFileSync(file, 'utf8'), edits));
    return this.#afterWrite(file, `Edited ${p}`);
  }

  async write({ path: p, content }) {
    const file = this.#writable(p);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
    return this.#afterWrite(file, `Wrote ${p}`);
  }

  /** Safe commands may still name a symlink that leads out of the project. */
  #safe(cmd) {
    if (!isSafeCommand(cmd)) return false;
    try { for (const w of cmd.trim().split(/\s+/).slice(1)) if (existsSync(path.join(this.root, w))) this.resolve(w); return true; } catch { return false; }
  }

  async bash({ cmd, timeout = 120 }) {
    const safe = this.#safe(cmd);
    if (!safe && !(await this.perms.ask('run', cmd))) return { content: 'The user did not allow this command. Find another way, or finish and tell them what to run.', isError: true };
    const secs = Math.min(1800, Math.max(1, timeout || 120));
    const r = await exec(shell(), ['-c', cmd], { cwd: this.root, env: this.env, timeout: secs * 1000, signal: this.signal });
    this.signal?.throwIfAborted();
    if (!safe) this.mutated = true;
    this.ranSinceEdit = true;
    const body = this.features.squeeze ? squeeze(r.all) : r.all.slice(0, 50_000);
    const tail = r.timedOut ? `\n[killed after ${secs}s; raise timeout or run it in the background]` : r.code ? `\n[exit ${r.code}]` : '';
    return { content: (body || (tail ? '' : '(no output)')) + tail, isError: r.code !== 0 };
  }
}
