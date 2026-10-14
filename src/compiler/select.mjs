import { EMPTY, join, raw, sql } from './sql.mjs';

/** One FROM entry: a table or derived table with an alias, plus LEFT JOINs attached to it. */
export class FromItem {
  constructor(source, alias) {
    this.source = source;
    this.alias = alias;
    this.joins = [];
  }

  /** LEFT JOIN `table` on this item's s/p/o columns; returns the joined alias. */
  leftJoinTriple(table, alias) {
    const own = this.alias;
    this.joins.push(
      raw(
        ` LEFT JOIN ${table} ${alias} ON ${alias}.s=${own}.s AND ${alias}.p=${own}.p AND ${alias}.o=${own}.o`,
      ),
    );
    return alias;
  }

  leftJoin(source, alias, condition) {
    this.joins.push(sql` LEFT JOIN ${source} ${raw(alias)} ON ${condition}`);
    return alias;
  }

  toSql() {
    return sql`${this.source} ${raw(this.alias)}${join(this.joins, '')}`;
  }
}

/** A SELECT statement assembled from parts and rendered once, after all parts are final. */
export class Select {
  constructor() {
    this.distinct = false;
    this.columns = []; // Sql, already aliased
    this.from = []; // FromItem
    this.where = []; // Sql
    this.groupBy = []; // Sql
    this.having = []; // Sql
    this.orderBy = []; // Sql
    this.limit = undefined;
    this.offset = 0;
  }

  toSql() {
    const columns = this.columns.length ? join(this.columns, ',') : raw('1 AS __unit');
    const from = this.from.length
      ? sql`FROM ${join(
          this.from.map(f => f.toSql()),
          ' CROSS JOIN ',
        )}\n`
      : EMPTY;
    const where = this.where.length
      ? sql`WHERE ${join(
          this.where.map(c => sql`(${c})`),
          ' AND ',
        )}\n`
      : EMPTY;
    const group = this.groupBy.length ? sql`GROUP BY ${join(this.groupBy, ',')}\n` : EMPTY;
    const having = this.having.length
      ? sql`HAVING ${join(
          this.having.map(c => sql`(${c})`),
          ' AND ',
        )}\n`
      : EMPTY;
    const order = this.orderBy.length ? sql`ORDER BY ${join(this.orderBy, ',')}\n` : EMPTY;
    const limit = this.limit === undefined ? EMPTY : raw(`LIMIT ${this.limit}\n`);
    const offset = this.offset ? raw(`OFFSET ${this.offset}\n`) : EMPTY;
    return sql`SELECT ${raw(this.distinct ? 'DISTINCT ' : '')}${columns}\n${from}${where}${group}${having}${order}${limit}${offset}`;
  }
}
