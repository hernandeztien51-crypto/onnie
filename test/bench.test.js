import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, rmSync } from 'node:fs';
import path from 'node:path';
import { grade, loadTasks, setup } from '../src/bench.js';

for (const t of loadTasks()) {
  test(`bench task ${t.name}: starts failing, and is solvable`, async () => {
    const root = await setup(t);
    try {
      assert.equal((await grade(t, root)).ok, false, 'should fail before any work');
      cpSync(path.join(t.dir, 'solution'), root, { recursive: true });
      const g = await grade(t, root);
      assert.ok(g.ok, g.output);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}
