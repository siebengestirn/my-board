/** Small deterministic helpers shared by the board's bounded work queues. */

/** Return the exclusive end index for a bounded batch. */
export function batchEnd(cursor: number, total: number, batchSize: number): number {
  if (!Number.isFinite(cursor) || !Number.isFinite(total) || !Number.isFinite(batchSize)) {
    throw new TypeError('Batch bounds must be finite numbers');
  }
  const safeTotal = Math.max(0, Math.trunc(total));
  const safeCursor = Math.min(safeTotal, Math.max(0, Math.trunc(cursor)));
  const safeSize = Math.max(1, Math.trunc(batchSize));
  return Math.min(safeTotal, safeCursor + safeSize);
}

/** Yield after a fixed amount of work, including when callers process errors/no-ops. */
export function shouldYield(processed: number, interval: number): boolean {
  if (!Number.isFinite(processed) || !Number.isFinite(interval) || interval < 1) return false;
  const count = Math.trunc(processed);
  const every = Math.trunc(interval);
  return count > 0 && count % every === 0;
}

/** Yield a task turn so long vault batches do not monopolize the UI thread. */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window !== 'undefined') window.setTimeout(resolve, 0);
    else setTimeout(resolve, 0);
  });
}
