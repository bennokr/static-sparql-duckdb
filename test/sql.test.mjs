import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, param, raw, sql } from '../src/compiler/sql.mjs';
import { FromItem, Select } from '../src/compiler/select.mjs';

test('parameters follow the text order of the fragments that are actually used', () => {
  const a = sql`x=${param('first')}`;
  const dropped = sql`y=${param('never used')}`;
  const b = sql`z=${param('second')}`;
  const where = sql`${b} AND ${a} AND ${a}`;
  assert.equal(where.text, 'z=? AND x=? AND x=?');
  assert.deepEqual(where.params, ['second', 'first', 'first']);
  assert.ok(dropped.params.length === 1, 'an unused fragment contributes nothing to the final statement');
});

test('only SQL fragments can be interpolated, so values cannot be inlined by accident', () => {
  assert.throws(() => sql`a=${'1; DROP TABLE terms'}`, TypeError);
  assert.equal(join([raw('a'), raw('b')], ',').text, 'a,b');
});

test('Select renders parts in order, with typed joins attached to their FROM item', () => {
  const triples = new FromItem(raw('triples'), 't0');
  triples.leftJoinTriple('integer_values', 'v0');
  const select = new Select();
  select.distinct = true;
  select.columns = [sql`t0.s AS "c0"`, sql`v0.value AS "c1"`];
  select.from = [triples, new FromItem(sql`(SELECT ${param(7)} AS id)`, 's1')];
  select.where = [sql`v0.value>${param(5)}`];
  select.orderBy = [raw('"c1" DESC')];
  select.limit = 3;
  select.offset = 1;
  const { text, params } = select.toSql();
  assert.equal(
    text,
    'SELECT DISTINCT t0.s AS "c0",v0.value AS "c1"\n' +
      'FROM triples t0 LEFT JOIN integer_values v0 ON v0.s=t0.s AND v0.p=t0.p AND v0.o=t0.o CROSS JOIN (SELECT ? AS id) s1\n' +
      'WHERE (v0.value>?)\nORDER BY "c1" DESC\nLIMIT 3\nOFFSET 1\n',
  );
  assert.deepEqual(params, [7, 5]);
});
