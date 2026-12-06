/**
 * Minimal typed pub/sub event bus for decoupled module communication.
 */
export function createEventBus() {
  /** @type {Map<string, Set<Function>>} */
  const listeners = new Map();

  /**
   * @param {string} event
   * @param {(payload?: any) => void} fn
   * @returns {() => void} unsubscribe function
   */
  function on(event, fn) {
    let set = listeners.get(event);
    if (!set) {
      set = new Set();
      listeners.set(event, set);
    }
    set.add(fn);
    return () => off(event, fn);
  }

  /**
   * @param {string} event
   * @param {(payload?: any) => void} fn
   */
  function off(event, fn) {
    const set = listeners.get(event);
    if (!set) return;
    set.delete(fn);
    if (set.size === 0) {
      listeners.delete(event);
    }
  }

  /**
   * @param {string} event
   * @param {any} [payload]
   */
  function emit(event, payload) {
    const set = listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      fn(payload);
    }
  }

  return { on, off, emit };
}
