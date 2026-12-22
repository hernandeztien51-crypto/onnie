import readline from 'node:readline/promises';

const color = process.stderr.isTTY && !process.env.NO_COLOR;
const c = (n) => (s) => (color ? `\x1b[${n}m${s}\x1b[0m` : s);
export const dim = c(2), bold = c(1), red = c(31), green = c(32), yellow = c(33), cyan = c(36);

export class UI {
  constructor({ quiet = false, tag = '' } = {}) { this.quiet = quiet; this.tag = tag; }
  #line(s) { if (!this.quiet) process.stderr.write(`${this.tag ? cyan(`[${this.tag}] `) : ''}${s}\n`); }
  step(name, detail) { this.#line(`${dim('·')} ${name.padEnd(8)}${dim(detail)}`); }
  say(text) { this.#line(text); }
  note(text) { this.#line(yellow(`! ${text}`)); }
  child(tag) { return new UI({ quiet: this.quiet, tag }); }
}

export class Perms {
  constructor({ auto = false, ui }) { this.auto = auto; this.ui = ui; this.always = new Set(); this.queue = Promise.resolve(); }
  ask(kind, detail) {
    if (this.auto || this.always.has(kind)) return Promise.resolve(true);
    if (!process.stdin.isTTY) {
      this.ui?.note(`not allowed without a terminal to ask in: ${detail.slice(0, 120)} (use --yolo to allow)`);
      return Promise.resolve(false);
    }
    // Races ask from several models at once; show one question at a time.
    return (this.queue = this.queue.then(async () => {
      if (this.always.has(kind)) return true;
      const what = kind === 'check' ? 'Run this project\'s checks?' : kind === 'selftest' ? 'Run the tests the model wrote?' : 'Run this command?';
      const a = (await prompt(`${bold(what)}\n  ${detail}\n[y]es, [n]o, [a]lways this session: `)).trim().toLowerCase();
      if (a.startsWith('a')) this.always.add(kind);
      return a.startsWith('y') || a.startsWith('a');
    }));
  }
}

let shared;
/** The REPL and permission questions must share one reader, or they steal each other's input. */
export function useReader(rl) { shared = rl; }
export async function prompt(q) {
  if (shared) return shared.question(q);
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try { return await rl.question(q); } finally { rl.close(); }
}

/** Reads a line without showing it. */
export function secret(q) {
  return new Promise((ok, no) => {
    process.stderr.write(q); const i = process.stdin; let s = ''; i.setRawMode(true); i.resume(); i.setEncoding('utf8');
    const end = (f, v) => { i.setRawMode(false); i.pause(); i.off('data', on); process.stderr.write('\n'); f(v); };
    const on = (d) => { for (const c of d) { if (c === '\r' || c === '\n') return end(ok, s); if (c === '\u0003') return end(no, new Error('Cancelled.')); s = c === '\u007f' || c === '\b' ? s.slice(0, -1) : c >= ' ' ? s + c : s; } };
    i.on('data', on);
  });
}

export const fmtN = (n) => (n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(Math.round(n)));
export const fmtMs = (ms) => (ms >= 60_000 ? `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s` : `${(ms / 1000).toFixed(1)}s`);
export function fmtUsage(u, ms) {
  const t = u.input || u.output ? `${fmtN(u.input)} in (${u.input ? Math.round((u.cached / u.input) * 100) : 0}% cached), ${fmtN(u.output)} out` : 'tokens not reported';
  return `${fmtMs(ms)} · ${t}${u.turns ? ` · ${u.turns} turns` : ''}${u.cost ? ` · $${u.cost.toFixed(4)}` : ''}`;
}
