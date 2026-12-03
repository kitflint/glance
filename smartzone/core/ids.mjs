// Id rules (contract section 4). Every id is checked before it is used in a path, wherever it came from.
const sessionPattern = /^[0-9a-f-]{8,64}$/;
const handoverPattern = /^[0-9a-f]{32}$/;

export const validSessionId = (value) => typeof value === 'string' && sessionPattern.test(value);
export const validHandoverId = (value) => typeof value === 'string' && handoverPattern.test(value);

/** Returns the id, or throws before any path is built from it. */
export function sessionIdOrThrow(value) {
  if (!validSessionId(value)) throw new Error('refused: not a valid session id');
  return value;
}
