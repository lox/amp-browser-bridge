// Bot challenges: after a navigation, and with each snapshot, the page is checked for a bot check
// or block page (challenge.js), so the agent hands it to the user instead of retrying.
import {PROBE_SELECTORS, classifyChallenge, probePage} from "./challenge.js";
import {sleep} from "./store.js";
import {onLentSite} from "./scope.js";
import {cdp, thaw} from "./cdp.js";
import {requireStandardTab} from "./amp-tabs.js";

export const CHALLENGE_WAIT_MS = 12_000;

// ---- Bot challenges ----
// After a navigation, and with each snapshot, the page is checked for a bot challenge or block page
// (challenge.js), so the agent hands it to the user instead of retrying. Nothing here ever answers one.

/** Adds `challenge` to a result when the lent tab shows a bot check that waiting `waitMs` did not clear. */
export async function withChallenge(lend, result, waitMs) {
  const challenge = await detectChallenge(lend, waitMs);
  return challenge ? {...result, challenge} : result;
}

/**
 * Reads the page in an isolated world, invisible to its scripts. Null mid-navigation or off the lent
 * site. Through the debugger, which answers even if Chrome has frozen the tab again since thaw().
 */
async function probeChallenge(lend) {
  const target = {tabId: lend.tabId};
  if (lend.mode === "standard") {
    const frames = await chrome.webNavigation.getAllFrames(target);
    const top = frames?.find((f) => f.frameId === 0);
    if (!top || !onLentSite(lend, top.url)) return null;
    await requireStandardTab(lend);
    const [reply] = await chrome.scripting.executeScript({target: {...target, documentIds: [top.documentId]}, injectImmediately: true, func: probePage, args: [PROBE_SELECTORS]}).catch(() => []);
    const probe = reply?.result;
    if (!probe || !onLentSite(lend, probe.url)) return null;
    return {...probe, frameUrls: [...probe.frameUrls, ...frames.filter((f) => f.frameId).map((f) => f.url)].slice(0, 50)};
  }
  const {frameTree} = await cdp(target, "Page.getFrameTree").catch(() => ({}));
  if (!frameTree) return null;
  const probe = await cdp(target, "Page.createIsolatedWorld", {frameId: frameTree.frame.id, worldName: "amp-browser-bridge"})
    .then(({executionContextId}) => cdp(target, "Runtime.evaluate", {contextId: executionContextId, expression: `(${probePage})(${JSON.stringify(PROBE_SELECTORS)})`, returnByValue: true}))
    .then(({result, exceptionDetails}) => exceptionDetails ? null : result.value, () => null);
  if (!probe || !onLentSite(lend, probe.url)) return null;
  // Turnstile puts its iframe in a closed shadow root, out of querySelector's reach; the frame tree has it.
  const frames = [];
  const collect = (node) => {
    for (const child of node?.childFrames || []) {
      frames.push(child.frame.url);
      collect(child);
    }
  };
  collect(frameTree);
  return {...probe, frameUrls: [...new Set([...probe.frameUrls, ...frames])].slice(0, 50)};
}

/**
 * {vendor, kind, signal, url, waited_ms} for a challenge on the lent tab, or null. A check the browser
 * clears by itself ("non-interactive") is polled for up to `waitMs` and is null once it has gone.
 */
async function detectChallenge(lend, waitMs) {
  const first = await probeChallenge(lend);
  let found = first && classifyChallenge(first);
  if (!found) return null;
  let url = first.url;
  const started = Date.now();
  while (found.kind === "non-interactive" && Date.now() - started < waitMs) {
    await sleep(1000);
    // Only a running page clears its challenge.
    if (lend.mode !== "standard") await thaw(lend.tabId).catch(() => {});
    // A challenge often clears by navigating; a page that can't be read yet counts as still waiting.
    const probe = await probeChallenge(lend);
    if (!probe) continue;
    const next = classifyChallenge(probe);
    if (!next) return null;
    found = next;
    url = probe.url;
  }
  return {...found, url, waited_ms: Date.now() - started};
}
