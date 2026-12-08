// Session storage, and serial(), the one way to run read-modify-writes one at a time.

export const session = {
  get: async (key) => (await chrome.storage.session.get(key))[key] ?? null,
  set: (key, value) => chrome.storage.session.set({[key]: value}),
  remove: (key) => chrome.storage.session.remove(key),
};

/**
 * A lock: returns run(fn), which runs each fn after the one before it has settled, so concurrent
 * read-modify-writes of the same state never lose each other's changes. A failure reaches only its
 * own caller.
 */
export function serial() {
  let tail = Promise.resolve();
  return (fn) => {
    const next = tail.then(fn);
    tail = next.catch(() => {});
    return next;
  };
}

/** Handoffs and the Amp group records in local storage, which change together. */
export const withStateLock = serial();

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
