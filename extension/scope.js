// Site and origin scope: which URLs a lent tab may be on, and the Chrome Web Store, which no
// extension may control. Pure functions, no chrome.* calls.

// Chrome never lets an extension script or debug its Web Store, and no setting changes that.
export const WEB_STORE = "Chrome never lets extensions control Chrome Web Store pages (chromewebstore.google.com and chrome.google.com/webstore), so Amp can't open or use this page, now or on a retry. Ask the user to do this step in Chrome by hand.";
export const isWebStore = (url) => url.hostname === "chromewebstore.google.com" || (url.hostname === "chrome.google.com" && /^\/webstore(\/|$)/.test(url.pathname));

export function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

/**
 * Whether a URL is on the site the tab was lent on, or the user allowed any site. A site is a scheme
 * and registrable domain, so support.example.com is on https://example.com, while two github.io
 * blogs are different sites. IP addresses and localhost have no registrable domain: only the exact
 * origin counts.
 */
export function onLentSite(lend, raw) {
  if (lend.anyOrigin) return true;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (!lend.domain) return url.origin === lend.site;
  return url.protocol === new URL(lend.site).protocol && (url.hostname === lend.domain || url.hostname.endsWith(`.${lend.domain}`));
}

/** Refuses unless the tab's page is on the site it was lent on; every read and action checks this first. */
export function requireOnSite(lend, raw) {
  if (!onLentSite(lend, raw)) throw new Error(`The tab has left ${lend.site}, the site it was lent on. Ask the user to go back or to allow any site.`);
}

/**
 * Refuses a URL Amp may not load: one that isn't HTTP(S), a Chrome Web Store page, or, given the
 * tab's lend, a page off the site the tab is limited to.
 */
export function requireLoadable(url, lend = null) {
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Only HTTP(S) URLs.");
  if (isWebStore(url)) throw new Error(WEB_STORE);
  if (lend && !onLentSite(lend, url.href)) throw new Error(`This tab is limited to ${lend.site}. Ask the user to allow any site in the extension popup.`);
}
