/**
 * A signal that aborts when the caller's does or after `ms`, whichever comes first. A caller's signal is for cancelling,
 * not a replacement for the deadline, so a background call handed one still can't hang forever.
 */
export function withTimeout(
  signal: AbortSignal | undefined,
  ms: number,
): AbortSignal {
  const controller = new AbortController();
  if (signal?.aborted) {
    controller.abort(signal.reason);
    return controller.signal;
  }
  const onCallerAbort = () => {
    clearTimeout(timer);
    controller.abort(signal?.reason);
  };
  const timer = setTimeout(() => {
    signal?.removeEventListener("abort", onCallerAbort);
    controller.abort(
      new DOMException(
        "The operation was aborted due to timeout",
        "TimeoutError",
      ),
    );
  }, ms);
  if (ms >= 5_000) timer.unref();
  signal?.addEventListener("abort", onCallerAbort, { once: true });
  return controller.signal;
}

/** Waits for `work`, or until `signal` aborts. */
export async function untilAborted(
  work: Promise<unknown> | undefined,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (!work || !signal) return void (await work);
  if (signal.aborted) return;

  let stop = () => {};

  const stopped = new Promise<void>((resolve) => {
    stop = resolve;
    signal.addEventListener("abort", stop, { once: true });
  });

  try {
    await Promise.race([work, stopped]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}
