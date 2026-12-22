import { Router } from './router.js';
import { reply } from './reply.js';
export const app = new Router()
  .on('GET', '/', () => reply(200, 'home'))
  .on('GET', '/health', () => reply(200, 'ok'));
