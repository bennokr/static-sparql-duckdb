/**
 * Runs statements one at a time on a single connection and lets `interrupt()` drop everything that was submitted
 * before it. Comunica starts several statements at once; a database connection executes them in turn, and
 * interrupting only the running one lets the queued ones run to completion after the deadline.
 * `run(sql, params)` executes one statement, `cancel()` stops the running one.
 */
export function interruptible(run, cancel) {
  let generation = 0;
  let tail = Promise.resolve();
  return {
    query(sql, params = []) {
      const submitted = generation;
      const result = tail.then(() => {
        if (submitted !== generation) throw new Error('Query interrupted');
        return run(sql, params);
      });
      tail = result.catch(() => {});
      return result;
    },
    interrupt() {
      generation++;
      cancel();
    },
  };
}
