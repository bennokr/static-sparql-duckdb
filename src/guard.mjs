import { ActionContextKey } from '@comunica/core';

/** Thrown when a query runs past its deadline. */
export class QueryTimeoutError extends Error {
  constructor(timeoutMs) {
    super(`Query exceeded its ${timeoutMs} ms deadline`);
    this.name = 'QueryTimeoutError';
  }
}

/** The per-query Guard, carried through Comunica's context to every source call. */
export const GUARD = new ActionContextKey('urn:static-rdf:guard');

/**
 * A per-query deadline. A query the compiler cannot push down is evaluated by Comunica over many small SQL
 * statements, and a long recursion or a native call can run for minutes without producing a row. The guard
 *  - rejects planning and destroys the result stream with QueryTimeoutError once the deadline passes,
 *  - makes the source refuse further statements and interrupts the one that is running,
 *  - holds the event loop open while the query runs, so Node cannot exit silently on a pending native call.
 * `timeoutMs` of 0 (or undefined) disables it.
 */
export class Guard {
  constructor(timeoutMs, interrupt) {
    this.timeoutMs = timeoutMs;
    this.interrupt = interrupt;
    this.expired = false;
  }

  /** Called by the source before each statement. */
  check() {
    if (this.expired) throw new QueryTimeoutError(this.timeoutMs);
  }

  async run(start) {
    if (!this.timeoutMs) return start();
    this.keepAlive = setInterval(() => {}, 1 << 30);
    const expiry = new Promise((_, reject) => {
      this.timer = setTimeout(() => {
        this.expired = true;
        this.interrupt?.();
        const error = new QueryTimeoutError(this.timeoutMs);
        this.stream?.destroy(error);
        reject(error);
      }, this.timeoutMs);
    });
    expiry.catch(() => {}); // rejected only while planning; afterwards the stream carries the error
    try {
      const stream = await Promise.race([start(), expiry]);
      this.stream = stream;
      for (const event of ['end', 'close', 'error']) stream.on(event, () => this.dispose());
      return stream;
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  dispose() {
    clearTimeout(this.timer);
    clearInterval(this.keepAlive);
  }
}
