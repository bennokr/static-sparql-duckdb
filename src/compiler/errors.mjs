/** Thrown for algebra the compiler cannot push down; the query source then falls back to Comunica. */
export class UnsupportedAlgebraError extends Error {}

export function unsupported(message) {
  throw new UnsupportedAlgebraError(message);
}

/** A malformed or non-local SERVICE. Never falls back: Comunica would otherwise try to fetch the remote endpoint. */
export class UnsupportedServiceError extends UnsupportedAlgebraError {}

export function unsupportedService(message) {
  throw new UnsupportedServiceError(message);
}
