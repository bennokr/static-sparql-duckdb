import { DuckDBInstance } from '@duckdb/node-api';
export async function openNative(path = ':memory:', readOnly = false, options = {}) {
  const instance = await DuckDBInstance.create(path, {
    threads: '1',
    ...options,
    ...(readOnly ? { access_mode: 'READ_ONLY' } : {}),
  });
  const connection = await instance.connect();
  return {
    instance,
    connection,
    async query(sql, params = []) {
      const reader = await connection.runAndReadAll(sql, params);
      return reader.getRowObjectsJson();
    },
    interrupt() {
      connection.interrupt();
    },
    async exec(sql) {
      await connection.run(sql);
    },
    close() {
      connection.closeSync();
      instance.closeSync();
    },
  };
}
