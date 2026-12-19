// What an action was approved for, checked again before it runs: each thread's saved refs, the
// document a snapshot read, and the frame and element that hold focus.
import {serial, session} from "./store.js";
import {requireOnSite} from "./scope.js";
import {clickableIdentity, syntheticStillVisible} from "./page.js";
import {FRAME_DEPTH, cdp, documentKey, frameDocument, frameTargets, isolated, world} from "./cdp.js";
import {HIDDEN} from "./snapshot.js";

/**
 * Each thread's refs on a tab are its own, so one thread's snapshot never renumbers another's:
 * refs:<tabId> holds {[thread]: {doc, refs, at}}. Only the REFS_PER_TAB threads that took the latest
 * snapshots keep theirs, which bounds session storage however many threads use a tab; an older
 * thread is told to take a new snapshot.
 */
export const REFS_PER_TAB = 8;
export const forgetRefs = (tabId) => session.remove(`refs:${tabId}`);
const withRefsLock = serial();
export function saveRefs(tabId, thread, saved) {
  return withRefsLock(async () => {
    const all = (await session.get(`refs:${tabId}`)) ?? {};
    all[thread] = {...saved, at: Date.now()};
    const keep = Object.entries(all).sort(([, a], [, b]) => b.at - a.at).slice(0, REFS_PER_TAB);
    await session.set(`refs:${tabId}`, Object.fromEntries(keep));
  });
}

/** The current document's ID, refusing if the tab has left the lent site. */
export async function documentID(target, lend) {
  const {frameTree} = await cdp(target, "Page.getFrameTree");
  requireOnSite(lend, frameTree.frame.url);
  return frameTree.frame.loaderId;
}

// Refs come from the latest snapshot. Refuse to act once the page has navigated or the element no
// longer matches, so an action approved for one element never lands on another.
export async function resolveRef(target, lend, ref) {
  const saved = (await session.get(`refs:${target.tabId}`))?.[target.thread];
  const entry = saved?.refs[ref];
  if (!entry) throw new Error(`Unknown ref ${ref}. Take a new snapshot.`);
  if (await documentID(target, lend) !== saved.doc) throw new Error("The page changed since the snapshot. Take a new snapshot.");
  // In a frame, that frame must still hold the document the snapshot read.
  const at = entry.frame ? {tabId: target.tabId, sessionId: entry.frame.sessionId, frameId: entry.frame.frameId, cross: entry.frame.cross} : target;
  if (entry.frame && (await frameDocument(at).catch(() => null))?.loader !== entry.frame.loader) {
    throw new Error(`The frame holding ${ref} changed since the snapshot. Take a new snapshot.`);
  }
  if (entry.frame?.opaque) {
    throw new Error(`${ref} is in a sandboxed or data: frame, which has no site for the user to approve. Ask the user to do this step.`);
  }
  const {nodes} = await cdp(at, "Accessibility.getPartialAXTree", {backendNodeId: entry.backendNodeId, fetchRelatives: false});
  const node = nodes?.find((n) => n.backendDOMNodeId === entry.backendNodeId);
  if (entry.synthetic) {
    if (node?.ignoredReasons?.some((r) => HIDDEN.has(r.name)) || !await isolated(at, entry.backendNodeId, syntheticStillVisible).catch(() => false)) {
      throw new Error(`${ref} changed since the snapshot. Take a new snapshot.`);
    }
  } else if (!node || node.role?.value !== entry.role || (node.name?.value || "") !== entry.name) {
    throw new Error(`${ref} changed since the snapshot. Take a new snapshot.`);
  }
  // A clickable element has no role or name to check: its label came from its text, title and class.
  if (entry.identity !== undefined && await isolated(at, entry.backendNodeId, clickableIdentity) !== entry.identity) {
    throw new Error(`${ref} changed since the snapshot. Take a new snapshot.`);
  }
  return {...entry, at};
}

/** Deepest activeElement in `cur`, piercing both open and closed shadow roots via CDP. */
export async function activeNodeInFrame(cur) {
  const executionContextId = await world(cur);
  let rootObjectId = null;
  let last = null;
  for (let i = 0; i < 16; i++) {
    const {result, exceptionDetails} = rootObjectId
      ? await cdp(cur, "Runtime.callFunctionOn", {
          objectId: rootObjectId,
          // A null activeElement means the host itself only if it still holds focus.
          functionDeclaration: `function () {
            if (this.host.getRootNode().activeElement !== this.host) throw new Error("Focus moved");
            let a = this.activeElement;
            while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
            return a;
          }`,
        })
      : await cdp(cur, "Runtime.evaluate", {
          contextId: executionContextId,
          expression: "(() => { let a = document.activeElement; while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement; return a; })()",
        });
    if (exceptionDetails) throw new Error("Could not verify keyboard focus. Check the page before continuing.");
    if (!result.objectId) break;
    const {node} = await cdp(cur, "DOM.describeNode", {objectId: result.objectId, depth: 0, pierce: true});
    last = node;
    const closedShadow = node.shadowRoots?.[0];
    if (!closedShadow || closedShadow.shadowRootType === "user-agent") break;
    if (i === 15) throw new Error("Too many nested shadow roots to verify focus.");
    rootObjectId = (await cdp(cur, "DOM.resolveNode", {backendNodeId: closedShadow.backendNodeId, executionContextId})).object.objectId;
  }
  return last;
}

/**
 * The frame and element that currently hold keyboard focus, walking into same-site and cross-site
 * iframes (and shadow roots) so a key press without a ref is approved for the site that receives it.
 */
export async function focusedState(target, lend) {
  const {frameTree} = await cdp(target, "Page.getFrameTree");
  requireOnSite(lend, frameTree.frame.url);
  const frames = await frameTargets(target);
  let cur = target;
  let focused = 0;
  for (let depth = 0; ; depth++) {
    const node = await activeNodeInFrame(cur);
    if (!node) {
      focused = 0;
      break;
    }
    const child = frames.get(`${cur.sessionId ?? ""} ${node.backendNodeId}`);
    if (!child) {
      if (node.nodeName === "IFRAME" || node.nodeName === "FRAME") {
        throw new Error("Focus is in an unreachable frame, so no key was pressed. Ask the user to do this step.");
      }
      focused = node.backendNodeId;
      break;
    }
    if (depth >= FRAME_DEPTH) {
      throw new Error("Focus is nested too deeply in frames, so no key was pressed. Ask the user to do this step.");
    }
    cur = child;
  }
  if (cur === target) return {url: frameTree.frame.url, doc: documentKey(frameTree.frame.loaderId), focused};
  const info = await frameDocument(cur);
  if (info.opaque) {
    throw new Error("Focus is in a sandboxed or data: frame, which has no site for the user to approve. Ask the user to do this step.");
  }
  return {url: info.url, doc: documentKey(frameTree.frame.loaderId, {...cur, loader: info.loader}), focused};
}
