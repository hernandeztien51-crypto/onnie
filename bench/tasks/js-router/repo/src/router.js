import { reply } from './reply.js';

export class Router {
  #routes = new Map();

  on(method, path, handler) {
    this.#routes.set(`${method} ${path}`, handler);
    return this;
  }

  /** req: { method, url }. Handlers get (req, params) and return a reply. */
  async handle(req) {
    const handler = this.#routes.get(`${req.method} ${req.url}`);
    return handler ? handler(req, {}) : reply(404, 'not found');
  }
}
