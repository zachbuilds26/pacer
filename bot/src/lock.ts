/**
 * Per-user money lock: copy, sell and withdraw for the same user run
 * one at a time, so two flows can't race the same wallet balance or
 * blockhash. In-process only — Pacer runs as a single replica; the
 * database idempotency keys remain the cross-restart guard.
 */
const chains = new Map<string, Promise<unknown>>();

export function withUserMoneyLock<T>(
  userTelegramId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = chains.get(userTelegramId) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  // Keep the chain alive without leaking rejections or entries.
  const tracked = run.then(
    () => undefined,
    () => undefined,
  );
  chains.set(userTelegramId, tracked);
  void tracked.then(() => {
    if (chains.get(userTelegramId) === tracked) {
      chains.delete(userTelegramId);
    }
  });
  return run;
}

/** Wait briefly for in-flight money operations to finish (shutdown). */
export async function drainMoneyLocks(timeoutMs = 5_000): Promise<boolean> {
  const pending = [...chains.values()];
  if (pending.length === 0) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const drained = await Promise.race([
    Promise.allSettled(pending).then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  return drained;
}

export function pendingMoneyLocks(): number {
  return chains.size;
}
