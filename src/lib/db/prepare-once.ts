/**
 * A query that is built once, at its first use, and then only run. Building one takes drizzle and
 * SQLite much longer than reading a few rows by an index does, and saving a contact reads the same
 * few things many times. Not at module load: the tables may not be there yet. A query stays with the
 * `db` that its module was loaded with, which never changes. A test that counts `db.select` or
 * `prepare` doesn't see these runs.
 */
export function prepareOnce<T>(build: () => T): () => T {
  let query: T | undefined;
  return () => (query ??= build());
}
