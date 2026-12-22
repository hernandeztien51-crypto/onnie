/** Run async task functions, at most `limit` at a time. Resolves to their results, in order. */
export function pool(tasks, { limit = 4, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const results = new Array(tasks.length);
    let next = 0, running = 0, done = 0, stopped = false;
    const finish = (fn, v) => {
      if (stopped) return;
      stopped = true;
      signal?.removeEventListener('abort', onAbort);
      fn(v);
    };
    const onAbort = () => finish(reject, signal.reason);
    signal?.addEventListener('abort', onAbort);
    const start = () => {
      if (done === tasks.length) return finish(resolve, results);
      while (!stopped && running < limit && next < tasks.length) {
        const i = next++;
        running++;
        new Promise((r) => r(tasks[i]())).then((v) => { results[i] = v; running--; done++; start(); }, (e) => finish(reject, e));
      }
    };
    start();
  });
}
