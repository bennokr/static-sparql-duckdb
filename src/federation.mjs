import { Factory as AlgebraFactory } from 'sparqlalgebrajs';

const AF = new AlgebraFactory();

/** Names of the SERVICE operations in an algebra tree (any object carrying a `type` is an operation). */
export function serviceNames(node, found = []) {
  if (Array.isArray(node)) node.forEach(item => serviceNames(item, found));
  else if (node?.type) {
    if (node.type === 'service') found.push(node.name?.value);
    Object.values(node).forEach(value => typeof value === 'object' && serviceNames(value, found));
  }
  return found;
}

/**
 * A copy of the tree without Comunica's `metadata` (source assignments of the query it came from) and without GRAPH
 * wrappers: the static files hold a default graph only, so a SERVICE body's GRAPH <g> { ... } reads that graph.
 */
export function withoutSourceAnnotations(node) {
  if (Array.isArray(node)) return node.map(withoutSourceAnnotations);
  if (node?.type === 'graph') return withoutSourceAnnotations(node.input);
  if (node?.type === 'pattern') return AF.createPattern(node.subject, node.predicate, node.object);
  if (!node?.type || node.termType) return node;
  return Object.fromEntries(
    Object.entries(node)
      .filter(([key]) => key !== 'metadata')
      .map(([key, value]) => [key, typeof value === 'object' ? withoutSourceAnnotations(value) : value]),
  );
}

/**
 * Names of the variables a SERVICE result is observed through: those mentioned outside every SERVICE, and those
 * the SERVICE bodies share (a join between two SERVICE clauses).
 */
export function variablesOutsideServices(operation) {
  const outside = new Set();
  const inServices = [];
  const walk = (node, into) => {
    if (Array.isArray(node)) return node.forEach(item => walk(item, into));
    if (!node || typeof node !== 'object') return;
    if (node.termType === 'Variable') return into.add(node.value);
    if (node.type === 'service') {
      const names = new Set();
      walk(node.input, names);
      return inServices.push(names);
    }
    Object.entries(node).forEach(([key, value]) => key !== 'metadata' && walk(value, into));
  };
  walk(operation, outside);
  const counts = new Map();
  inServices.forEach(names => names.forEach(name => counts.set(name, (counts.get(name) ?? 0) + 1)));
  counts.forEach((count, name) => count > 1 && outside.add(name));
  return outside;
}

/** Whether a SERVICE operation occurs in the tree. */
const hasService = node =>
  Array.isArray(node)
    ? node.some(hasService)
    : !!node?.type &&
      (node.type === 'service' || Object.values(node).some(v => typeof v === 'object' && hasService(v)));

/**
 * Rebuilds the tree with each top-level SERVICE operation replaced by `await replace(service)`. Subtrees without a
 * SERVICE are kept as they are (RDF/JS quads are class instances that must not be copied).
 */
export async function replaceServices(node, replace) {
  if (!hasService(node)) return node;
  if (Array.isArray(node)) return Promise.all(node.map(item => replaceServices(item, replace)));
  if (node.type === 'service') return replace(node);
  const copy = { ...node };
  for (const [key, value] of Object.entries(node)) {
    if (typeof value === 'object') copy[key] = await replaceServices(value, replace);
  }
  return copy;
}

/** True if every SERVICE in the operation is mapped to a source; an unmapped one would be fetched over the network. */
export function coversServices(operation, services) {
  return !!services && serviceNames(operation).every(name => name && services[name]);
}
