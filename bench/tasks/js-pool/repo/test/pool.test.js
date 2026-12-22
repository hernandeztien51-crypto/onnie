import test from 'node:test';
import assert from 'node:assert/strict';
import { pool } from '../src/index.js';
test('returns results', async () => assert.deepEqual(await pool([async () => 1, async () => 2]), [1, 2]));
