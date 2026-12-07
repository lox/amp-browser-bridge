// Session storage and the one-at-a-time lock that handoffs and Amp group records share.

export const session = {
  get: async (key) => (await chrome.storage.session.get(key))[key] ?? null,
  set: (key, value) => chrome.storage.session.set({[key]: value}),
  remove: (key) => chrome.storage.session.remove(key),
};

let stateLock = Promise.resolve();
export function withStateLock(fn) {
  const next = stateLock.then(fn);
  stateLock = next.catch(() => {});
  return next;
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
