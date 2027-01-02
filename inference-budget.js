/** Count monotonic active time, retaining fractional milliseconds across holds. */
export function createInferenceTimer(ms, onExpire) {
  const started = performance.now();
  let pausedAt = null;
  let paused = 0;
  let done = false;
  let handle = setTimeout(expire, Math.ceil(ms));

  function expire() {
    if (done || pausedAt !== null) return;
    done = true;
    onExpire();
  }

  function setPaused(hold) {
    if (done || hold === (pausedAt !== null)) return;
    const now = performance.now();
    if (hold) {
      clearTimeout(handle);
      // A delayed event loop must not turn an expired request into a parked one.
      if (now - started - paused >= ms) return expire();
      pausedAt = now;
    } else {
      paused += now - pausedAt;
      pausedAt = null;
      handle = setTimeout(expire, Math.ceil(ms - (now - started - paused)));
    }
  }

  function clear() {
    if (done) return;
    done = true;
    clearTimeout(handle);
    if (pausedAt !== null) paused += performance.now() - pausedAt;
    pausedAt = null;
  }

  return {
    setPaused, clear,
    get pausedMs() { return paused + (pausedAt === null ? 0 : performance.now() - pausedAt); },
  };
}
