// Works out how a project proves itself (tests, types) and runs that.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { exec, shell, squeeze } from './util.js';

const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\/|(\.|_|-)(test|spec)\.\w+$|(^|\/)test_[^/]+\.py$|(^|\/)conftest\.py$/;
export const isTestFile = (f) => TEST_FILE.test(f);

export function detectChecks(root, files = []) {
  const has = (f) => existsSync(path.join(root, f));
  const read = (f) => { try { return readFileSync(path.join(root, f), 'utf8'); } catch { return ''; } };
  const out = [];
  if (has('package.json')) {
    let s = {}; try { s = JSON.parse(read('package.json')).scripts ?? {}; } catch {}
    const pm = has('bun.lock') || has('bun.lockb') ? 'bun' : has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : 'npm';
    for (const n of ['typecheck', 'type-check', 'check-types']) if (s[n]) { out.push(`${pm} run ${n}`); break; }
    if (s.test && !/no test specified/.test(s.test) && !/--watch\b/.test(s.test)) out.push(pm === 'npm' ? 'npm test --silent' : `${pm} run test`);
  }
  const py = files.some((f) => /(^|\/)(test_[^/]+|[^/]+_test)\.py$/.test(f));
  if (py) {
    const bin = ['.venv/bin/python', 'venv/bin/python'].find(has) ?? 'python3';
    const pytest = /pytest/.test(read('pyproject.toml') + read('setup.cfg') + read('requirements.txt') + read('requirements-dev.txt') + read('tox.ini')) || has('pytest.ini') || has('conftest.py') || has('tests/conftest.py');
    out.push(pytest ? `${bin} -m pytest -q -x --no-header` : `${bin} -m unittest discover -q${has('tests') && !has('tests/__init__.py') ? ' -s tests' : ''}`);
  }
  if (has('Cargo.toml')) out.push('cargo test --quiet');
  if (has('go.mod')) out.push('go vet ./... && go test ./...');
  if (!out.length && /^test:/m.test(read('Makefile'))) out.push('make -s test');
  return out;
}

/** Runs every check at once. Checks are independent commands, so waiting in line only costs time. */
export async function runChecks(root, checks, { env, signal, timeout = 600_000 } = {}) {
  return Promise.all(checks.map(async (cmd) => {
    const r = await exec(shell(), ['-c', cmd], { cwd: root, env: { ...env, CI: '1' }, timeout, signal });
    return { cmd, ok: r.code === 0, output: r.code === 0 ? '' : squeeze(r.all, 5000) + (r.timedOut ? `\n[timed out after ${timeout / 1000}s]` : `\n[exit ${r.code}]`) };
  }));
}
