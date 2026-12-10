export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    return Promise.resolve();
  }
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timeout);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    }
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export async function runRateLimitedQueue<T>(
  tasks: readonly ((signal?: AbortSignal) => Promise<T>)[],
  options: { concurrency?: number; intervalMs?: number; signal?: AbortSignal; onProgress?: (completed: number, total: number) => void } = {},
): Promise<PromiseSettledResult<T>[]> {
  const { concurrency = 4, intervalMs = 50, signal, onProgress } = options;
  if (!Number.isInteger(concurrency) || concurrency < 1 || !Number.isFinite(intervalMs) || intervalMs < 0) {
    throw new RangeError('Invalid queue limits');
  }
  const total = tasks.length;
  if (total === 0) return [];

  const results = new Array<PromiseSettledResult<T>>(total);
  let nextIndex = 0;
  let completed = 0;

  if (intervalMs === 0) {
    async function fastWorker() {
      while (nextIndex < total) {
        const index = nextIndex++;
        try {
          signal?.throwIfAborted();
          results[index] = { status: 'fulfilled', value: await tasks[index](signal) };
        } catch (reason) {
          results[index] = { status: 'rejected', reason };
        }
        onProgress?.(++completed, total);
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, total) }, fastWorker));
    return results;
  }

  let nextStart = 0;
  let startGate = Promise.resolve();

  async function pacedWorker() {
    while (nextIndex < total) {
      const index = nextIndex++;
      let task: Promise<T> | undefined;
      const start = startGate.then(async () => {
        signal?.throwIfAborted();
        const delay = Math.ceil(nextStart - performance.now());
        if (delay > 0) await sleepWithAbort(delay, signal);
        signal?.throwIfAborted();
        nextStart = performance.now() + intervalMs;
        task = Promise.resolve(tasks[index](signal));
      });
      startGate = start.catch(() => {});
      try {
        await start;
        results[index] = { status: 'fulfilled', value: await task! };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
      onProgress?.(++completed, total);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, total) }, pacedWorker));
  return results;
}
