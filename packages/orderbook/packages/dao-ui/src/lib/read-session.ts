/** One mounted view's published reads. A newer request supersedes older replies. */
export function readSession<T>(read: () => Promise<T>, accept: (value: T) => void, reject: (reason: unknown) => void) {
  let active = true;
  let latest = 0;
  let pending = 0;
  return {
    get pending() { return pending > 0; },
    async refresh() {
      if (!active) return;
      const request = ++latest;
      pending++;
      try {
        const value = await read();
        if (active && request === latest) accept(value);
      } catch (reason) {
        if (active && request === latest) reject(reason);
      } finally { pending--; }
    },
    dispose() { active = false; },
  };
}
