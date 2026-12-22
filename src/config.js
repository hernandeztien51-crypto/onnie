import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const dir = () => process.env.ONNIE_HOME ?? path.join(os.homedir(), '.onnie');
const json = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return {}; throw new Error(`${f} is not valid JSON: ${e.message}`); } };

/**
 * User config is trusted. A project's .onnie.json comes with the repo, so it may only name
 * checks and tune sizes: it cannot redirect providers, pick models or skip approvals.
 */
export function loadConfig(root) {
  const user = json(path.join(dir(), 'config.json'));
  const p = json(path.join(root, '.onnie.json'));
  const cfg = { ...user };
  if (Array.isArray(p.checks) && p.checks.every((c) => typeof c === 'string')) cfg.checks = p.checks;
  for (const k of ['mapTokens', 'preloadTokens', 'maxTurns']) if (Number.isFinite(p[k])) cfg[k] = p[k];
  return cfg;
}
export function saveConfig(patch) {
  const f = path.join(dir(), 'config.json');
  mkdirSync(dir(), { recursive: true, mode: 0o700 });
  writeFileSync(f, JSON.stringify({ ...json(f), ...patch }, null, 2) + '\n', { mode: 0o600 });
  return f;
}

/** The app link stays the same between starts, so it only has to be pasted into the phone app once. */
export function appToken() {
  const f = path.join(dir(), 'app-token');
  try { const t = readFileSync(f, 'utf8').trim(); if (/^[\w-]{24,}$/.test(t)) return t; } catch {}
  const t = randomBytes(18).toString('base64url');
  mkdirSync(dir(), { recursive: true, mode: 0o700 }); writeFileSync(f, `${t}\n`, { mode: 0o600 });
  return t;
}

/** Local only, and never includes prompts or code. */
export function record(r) {
  try {
    mkdirSync(dir(), { recursive: true, mode: 0o700 });
    const rows = r.attempts.map((a) => JSON.stringify({ at: Date.now(), target: a.target, status: a.status, ms: a.ms, ...a.usage }));
    appendFileSync(path.join(dir(), 'history.jsonl'), rows.join('\n') + '\n');
  } catch {}
}
export function history() {
  try { return readFileSync(path.join(dir(), 'history.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}
