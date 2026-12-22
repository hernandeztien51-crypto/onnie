// Snapshots and worktrees. All of it goes through a private index file, so the user's
// staging area, branch and stash are never touched.
import { copyFileSync, existsSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec } from './util.js';

const ID = { GIT_AUTHOR_NAME: 'onnie', GIT_AUTHOR_EMAIL: 'onnie@localhost', GIT_COMMITTER_NAME: 'onnie', GIT_COMMITTER_EMAIL: 'onnie@localhost' };
const DEPS = ['node_modules', '.venv', 'venv'];

async function git(cwd, args, { index, input } = {}) {
  const r = await exec('git', args, { cwd, input, timeout: 120_000, env: { ...process.env, ...ID, ...(index ? { GIT_INDEX_FILE: index } : {}) } });
  if (r.code) throw new Error(`git ${args[0]} failed: ${r.err.trim().slice(0, 300)}`);
  return r.out;
}

export class Repo {
  static async open(dir) {
    const r = await exec('git', ['rev-parse', '--show-toplevel', '--absolute-git-dir'], { cwd: dir, timeout: 10_000 });
    if (r.code) return null;
    const [top, gitDir] = r.out.trim().split('\n');
    return new Repo(realpathSync(top), gitDir, path.relative(realpathSync(top), realpathSync(dir)));
  }
  constructor(top, gitDir, sub) { Object.assign(this, { top, gitDir, sub }); }
  git(args, o) { return git(this.top, args, o); }

  async #withIndex(fn) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'onnie-idx-'));
    const index = path.join(dir, 'index');
    try {
      const real = path.join(this.gitDir, 'index');
      if (existsSync(real)) {
        copyFileSync(real, index); // reuses git's stat cache, so this stays fast
        // Git re-reads files as new as the index itself. A fresh timestamp on the copy would
        // switch that off, and a same-size edit made within the same second would be missed.
        const st = statSync(real);
        utimesSync(index, st.atime, st.mtime);
      }
      return await fn(index);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  /** Tree id of the working directory, including untracked files that are not ignored. */
  tree() {
    return this.#withIndex(async (index) => {
      await this.git(['add', '-A', '--', '.', ...(this.linked ?? []).map((d) => `:(exclude,top)${d}`)], { index });
      return (await this.git(['write-tree'], { index })).trim();
    });
  }
  async commit(tree) {
    const head = await exec('git', ['rev-parse', '--verify', '-q', 'HEAD'], { cwd: this.top });
    return (await this.git(['commit-tree', tree, ...(head.code ? [] : ['-p', head.out.trim()]), '-m', 'onnie checkpoint'])).trim();
  }
  async checkpoint() {
    const tree = await this.tree(), commit = await this.commit(tree);
    const ref = `refs/onnie/${Date.now()}`;
    await this.git(['update-ref', ref, commit]);
    const old = (await this.refs()).slice(20);
    for (const r of old) await this.forget(r);
    return { tree, commit, ref };
  }
  forget(ref) { return this.git(['update-ref', '-d', ref]); }
  async refs() { return (await this.git(['for-each-ref', '--sort=-refname', '--format=%(refname)', 'refs/onnie/'])).split('\n').filter(Boolean); }

  async changed(from, to) {
    const out = (await this.git(['diff', '--name-status', '--no-renames', '-z', from, to])).split('\0').filter(Boolean);
    const list = [];
    for (let i = 0; i + 1 < out.length; i += 2) list.push({ status: out[i], file: out[i + 1] });
    return list;
  }
  diff(from, to, extra = []) { return this.git(['diff', '--no-color', '--no-ext-diff', ...extra, from, to]); }

  /** Make the working directory equal `tree`, writing only the files that differ. */
  async restore(tree) {
    const ch = await this.changed(await this.tree(), tree);
    for (const c of ch) if (c.status === 'D') rmSync(path.join(this.top, c.file), { force: true });
    const put = ch.filter((c) => c.status !== 'D').map((c) => c.file);
    if (put.length) await this.#withIndex(async (index) => {
      await this.git(['read-tree', tree], { index });
      await this.git(['checkout-index', '-f', '-z', '--stdin'], { index, input: put.join('\0') + '\0' });
    });
    return ch;
  }
  async undo() {
    const [ref] = await this.refs();
    if (!ref) return null;
    const now = await this.commit(await this.tree());
    const ch = await this.restore(`${ref}^{tree}`);
    await this.forget(ref);
    return { files: ch, redo: now };
  }

  /** A private copy of the project at `commit`, sharing installed dependencies by symlink. */
  async worktree(commit) {
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'onnie-wt-')));
    await this.git(['worktree', 'add', '--detach', '-f', dir, commit]);
    const wt = await Repo.open(dir);
    wt.linked = [];
    wt.cwd = path.join(dir, this.sub);
    for (const base of new Set(['', this.sub])) for (const d of DEPS) {
      const rel = path.join(base, d), from = path.join(this.top, rel), to = path.join(dir, rel);
      if (existsSync(from) && !existsSync(to) && existsSync(path.dirname(to))) { symlinkSync(from, to); wt.linked.push(rel); }
    }
    wt.dispose = () => this.git(['worktree', 'remove', '--force', dir]).catch(() => {});
    return wt;
  }
}
