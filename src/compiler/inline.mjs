import { Factory as AlgebraFactory } from 'sparqlalgebrajs';
import { encodeTerm, factory } from '../terms.mjs';
import { unsupported } from './errors.mjs';
import { FromItem } from './select.mjs';
import { join, param, raw, sql } from './sql.mjs';

const AF = new AlgebraFactory();

// Inline relations that become part of a Block's statement: VALUES tables and property paths made of triple patterns.

/**
 * An inline VALUES table (e.g. the result of a federated SERVICE) joined into the statement. Each term is mapped to
 * its dictionary id by one hash join on `terms` (NULL if it is not in the dictionary: it then matches no triple),
 * and its encoded form travels along as `termSql` so that values the dictionary lacks (computed counts, say) can still
 * be returned. Such variables are marked `computed` once the block is complete and can only be projected.
 * UNDEF cells are left to Comunica.
 */
export function addValues(block, op) {
  const names = op.variables.map(v => v.value);
  if (!op.bindings.length) unsupported('Empty VALUES');
  const rows = op.bindings.map(binding =>
    names.map(name => {
      if (!binding['?' + name]) unsupported('VALUES with UNDEF');
      return param(encodeTerm(binding['?' + name]));
    }),
  );
  const alias = block.ctx.fresh('val');
  const column = i => raw(`${alias}r.k${i}`);
  const lexical = block.ctx.manifest.layout === 'lexical';
  const joins = names.map((_, i) => {
    const t = raw(`${alias}t${i}`);
    return lexical
      ? sql` LEFT JOIN (term_hash ${raw(`${alias}h${i}`)} JOIN terms ${t} ON ${t}.id=${raw(`${alias}h${i}`)}.id) ON ${raw(`${alias}h${i}`)}.h=md5_number_lower(${column(i)}) AND ${t}.term=${column(i)}`
      : sql` LEFT JOIN terms ${t} ON ${t}.h=md5_number_lower(${column(i)}) AND ${t}.term=${column(i)}`;
  });
  const select = join(
    names.flatMap((_, i) => [raw(`${alias}t${i}.id AS c${i}`), sql`${column(i)} AS ${raw(`k${i}`)}`]),
    ',',
  );
  const values = join(
    rows.map(row => sql`(${join(row, ',')})`),
    ',',
  );
  const columns = names.map((_, i) => 'k' + i).join(',');
  const table = sql`(SELECT ${select} FROM (VALUES ${values}) AS ${raw(`${alias}r(${columns})`)}${join(joins, '')})`;
  block.from.push(new FromItem(table, alias));
  names.forEach((name, i) => {
    const ref = { id: raw(`${alias}.c${i}`), kind: 'term', termSql: raw(`${alias}.k${i}`) };
    block.valuesRefs.set(name, ref);
    block.bind({ termType: 'Variable', value: name }, ref);
  });
}

/**
 * A property path made only of IRIs, sequences and inverses is a chain of triple patterns joined on fresh variables.
 * Alternatives and repetition (`|`, `*`, `+`, `?`) stay with Comunica.
 */
export function addPath(block, op) {
  const patterns = [];
  const expand = (subject, path, object) => {
    if (path.type === 'link') patterns.push(AF.createPattern(subject, path.iri, object, op.graph));
    else if (path.type === 'inv') expand(object, path.path, subject);
    else if (path.type === 'seq') {
      const ends = [
        subject,
        ...path.input.slice(1).map(() => factory.variable(block.ctx.fresh('__path'))),
        object,
      ];
      path.input.forEach((step, i) => expand(ends[i], step, ends[i + 1]));
    } else unsupported(`Property path: ${path.type}`);
  };
  expand(op.subject, op.predicate, op.object);
  patterns.forEach(p => block.addPattern(p));
}
