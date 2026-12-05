// Tracks which keyed records changed since the last successful persist so a
// flush writes only those rows. Values are the live in-memory records, read at
// flush time, so later in-place edits to a tracked record are written as well.
export type ChangeSet<T> = {
  readonly upserts: ReadonlyMap<string, T>;
  readonly deletes: ReadonlyMap<string, T>;
  upsert: (key: string, value: T) => void;
  remove: (key: string, value: T) => void;
  clear: () => void;
};

export const createChangeSet = <T>(): ChangeSet<T> => {
  const upserts = new Map<string, T>();
  const deletes = new Map<string, T>();
  return {
    upserts,
    deletes,
    upsert: (key, value) => {
      deletes.delete(key);
      upserts.set(key, value);
    },
    remove: (key, value) => {
      upserts.delete(key);
      deletes.set(key, value);
    },
    clear: () => {
      upserts.clear();
      deletes.clear();
    },
  };
};
