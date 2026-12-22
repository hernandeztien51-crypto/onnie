/** Run async task functions, at most `limit` at a time. Resolves to their results. */
export function pool(tasks, { limit = 4 } = {}) {
  return new Promise((resolve) => {
    const results = [];
    let next = 0, running = 0;
    const start = () => {
      while (running <= limit && next < tasks.length) {
        const task = tasks[next++];
        running++;
        task().then((value) => {
          results.push(value);
          running--;
          if (results.length === tasks.length) resolve(results);
          else start();
        });
      }
    };
    start();
  });
}
