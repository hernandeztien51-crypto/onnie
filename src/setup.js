// Installs an agent CLI the way that works on this machine. On a phone that is mostly not npm:
// Termux packages Codex and opencode natively, and Claude Code and Copilot need a small Linux
// next to Termux, because their makers publish no Android build.
import { chmodSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CLIS } from './backends.js';
import { prompt } from './ui.js';
import { onPath, termux } from './util.js';

const NPM = { claude: '@anthropic-ai/claude-code', copilot: '@github/copilot' };
const BOX = 'onnie-linux', IMAGE = 'node:24-slim'; // the official Node image: small, and npm is already in it
const inside = (cmd) => `proot-distro login ${BOX} -- sh -c '${cmd}'`;

export function plan(id, phone = termux()) {
  if (!CLIS[id]) return null;
  if (!phone) return { steps: [CLIS[id].install], login: CLIS[id].login };
  if (id === 'codex' || id === 'opencode') return { steps: ['pkg upgrade -y', `pkg install -y ${id}`], login: CLIS[id].login };
  if (id === 'gemini') return { steps: ['pkg upgrade -y', 'pkg install -y nodejs-lts', 'npm install -g --omit=optional @google/gemini-cli', 'termux-fix-shebang "$(readlink -f "$PREFIX/bin/gemini")"'], login: CLIS[id].login };
  return {
    size: 'about 500 MB, because it needs a small Linux inside Termux',
    steps: ['pkg upgrade -y', 'pkg install -y proot-distro', `proot-distro login ${BOX} -- true 2>/dev/null || proot-distro install --name ${BOX} ${IMAGE}`,
      inside('command -v git >/dev/null || (apt-get update && apt-get install -y --no-install-recommends git ca-certificates ripgrep)'), inside(`npm install -g ${NPM[id]}`)],
    shim: id, login: CLIS[id].login,
  };
}

/** Makes `claude` in Termux start the copy inside that Linux, in the same folder. */
export const shim = (id, prefix = process.env.PREFIX) => `#!${prefix}/bin/sh
# Written by "onnie setup ${id}".
exec proot-distro login --user node --work-dir "$PWD" ${BOX} -- ${id} "$@"
`;

export async function setup(id, { yes }) {
  const p = plan(id);
  if (!p) throw new Error(`Choose one of: ${Object.keys(CLIS).join(', ')}.`);
  if (onPath(id)) { console.log(`${id} is already installed. To sign in: ${p.login}`); return 0; }
  console.log(`This will run${p.size ? ` (${p.size})` : ''}:\n${p.steps.map((s) => `  ${s}`).join('\n')}${p.shim ? `\n  and add a "${id}" command to Termux` : ''}`);
  if (!yes && !/^y/i.test(await prompt('Continue? [y/N] '))) return 1;
  for (const s of p.steps) {
    console.log(`\n$ ${s}`);
    const r = spawnSync(termux() ? 'bash' : process.env.SHELL || 'sh', ['-c', s], { stdio: 'inherit' });
    if (r.status) throw new Error(`That step failed (exit ${r.status}). Fix it and run "onnie setup ${id}" again.`);
  }
  if (p.shim) { const f = path.join(process.env.PREFIX, 'bin', id); writeFileSync(f, shim(id)); chmodSync(f, 0o755); }
  console.log(`\nInstalled. Now sign in with your own account: ${p.login}`);
  return 0;
}
