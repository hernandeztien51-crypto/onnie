import test from 'node:test';
import assert from 'node:assert/strict';
import { Router } from './src/router.js';
import { reply } from './src/reply.js';
import { app } from './src/app.js';
const show = (tag) => (req, p) => reply(200, `${tag}:${JSON.stringify(p)}`);
const r = new Router()
  .on('GET', '/files/*', show('wild')).on('GET', '/users/:id', show('user')).on('GET', '/users/me', show('me'))
  .on('POST', '/users/:id', show('post')).on('DELETE', '/users/:id', show('del'))
  .on('GET', '/a/:x/c', show('axc')).on('GET', '/a/b/*', show('ab*')).on('GET', '/a/b/d', show('abd')).on('PUT', '/users/me', show('putme'));
const go = (method, url) => r.handle({ method, url });
test('param', async () => assert.equal((await go('GET', '/users/a%20b')).body, 'user:{"id":"a b"}'));
test('encoded slash stays in one param', async () => assert.equal((await go('GET', '/users/a%2Fb')).body, 'user:{"id":"a/b"}'));
test('static wins', async () => assert.equal((await go('GET', '/users/me')).body, 'me:{}'));
test('wildcard', async () => assert.equal((await go('GET', '/files/x/y.txt?z=1')).body, 'wild:{"rest":"x/y.txt"}'));
test('static segment first, even into a wildcard', async () => assert.equal((await go('GET', '/a/b/c')).body, 'ab*:{"rest":"c"}'));
test('backtracks', async () => assert.equal((await go('GET', '/a/z/c')).body, 'axc:{"x":"z"}'));
test('405', async () => { const x = await go('PATCH', '/users/7'); assert.equal(x.status, 405); assert.equal(x.headers.allow.replace(/\s/g, '').replace(',HEAD', ''), 'DELETE,GET,POST'); });
test('method falls through to a less specific route', async () => assert.equal((await go('POST', '/users/me')).body, 'post:{"id":"me"}'));
test('404', async () => assert.equal((await go('GET', '/users/1/2')).status, 404));
test('400', async () => assert.equal((await go('GET', '/users/%zz')).status, 400));
test('HEAD', async () => { const x = await go('HEAD', '/users/me'); assert.equal(x.status, 200); assert.equal(x.body, ''); });
test('trailing slash and query', async () => assert.equal((await go('GET', '/users/me/?a=/b')).body, 'me:{}'));
test('app still works', async () => { assert.equal((await app.handle({ method: 'GET', url: '/' })).body, 'home'); assert.equal((await app.handle({ method: 'GET', url: '/health/' })).body, 'ok'); });
test('prototype names are plain segments', async () => assert.equal((await go('GET', '/constructor')).status, 404));
