import test from 'node:test';
import assert from 'node:assert/strict';
import { app } from '../src/app.js';
test('static routes', async () => {
  assert.equal((await app.handle({ method: 'GET', url: '/' })).body, 'home');
  assert.equal((await app.handle({ method: 'GET', url: '/nope' })).status, 404);
});
