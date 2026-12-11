const LOG = Symbol('query log');

/** Record queries at the executor boundary, including term resolution queries. */
export function recordQueries(executor, calls) {
  if (executor[LOG] === calls) return executor;
  return new Proxy(executor, {
    get(target, property) {
      if (property === LOG) return calls;
      if (property === 'query') return (sql, params = [], details = {}) => query(target, calls, { sql, params, details });
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

async function query(executor, calls, { sql, params, details }) {
  const call = { ...details, sql, params, started: performance.now() };
  calls.push(call);
  try {
    const rows = await executor.query(sql, params);
    call.rows = rows.length;
    return rows;
  } catch (error) {
    call.error = error.message;
    throw error;
  } finally {
    call.elapsedMs = performance.now() - call.started;
  }
}
