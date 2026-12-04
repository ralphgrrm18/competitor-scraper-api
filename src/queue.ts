// Serializes Playwright jobs so only one Chromium runs at a time —
// two at once would exceed Render's 512MB free-tier memory.
let tail: Promise<unknown> = Promise.resolve();

export function runExclusive<T>(job: () => Promise<T>): Promise<T> {
  const result = tail.then(job, job);
  tail = result.catch(() => undefined);
  return result;
}
