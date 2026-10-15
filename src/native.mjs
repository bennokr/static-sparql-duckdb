import { DuckDBInstance } from '@duckdb/node-api';
import { interruptible } from './interruptible.mjs';

export async function openNative(path = ':memory:', readOnly = false, options = {}) {
  const instance = await DuckDBInstance.create(path, {
    threads: '1',
    ...options,
    ...(readOnly ? { access_mode: 'READ_ONLY' } : {}),
  });
  const connection = await instance.connect();
  const { query, interrupt } = interruptible(
    async (sql, params) => (await connection.runAndReadAll(sql, params)).getRowObjectsJson(),
    () => connection.interrupt(),
  );
  return {
    instance,
    connection,
    query,
    interrupt,
    async exec(sql) {
      await connection.run(sql);
    },
    close() {
      connection.closeSync();
      instance.closeSync();
    },
  };
}
