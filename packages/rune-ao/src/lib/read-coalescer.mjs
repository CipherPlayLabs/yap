/** Share overlapping reads only. Completed responses are never cached. */
export function createReadCoalescer() {
  const pending = new Map();
  return {
    /** @template T @param {string} key @param {() => Promise<T>} load @returns {Promise<T>} */
    read(key, load) {
      if (pending.has(key)) return pending.get(key);
      const request = Promise.resolve().then(load).finally(() => {
        // An older request may finish after a write invalidated its entry.
        if (pending.get(key) === request) pending.delete(key);
      });
      pending.set(key, request);
      return request;
    },
    /** Prevent reads started before a write from serving readers after it. */
    clear() { pending.clear(); },
  };
}
