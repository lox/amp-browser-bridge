// The Chrome DevTools Protocol layer: commands to a tab or a frame inside it, cross-site frame
// sessions, isolated worlds, and attaching, thawing and waking a tab.
import {originOf} from "./scope.js";

// A target is the tab, or a frame in it: a cross-site frame runs in its own process and is reached
// through its own session; `frameId` picks a frame within a process and isn't part of the address.
export const cdp = (target, method, params = {}) => chrome.debugger.sendCommand(target.sessionId ? {tabId: target.tabId, sessionId: target.sessionId} : {tabId: target.tabId}, method, params);

/** Sessions of each tab's cross-site frames: sessionId -> the session of the frame around it. */
export const frameSessions = new Map();
chrome.debugger.onEvent.addListener((source, method, params) => {
  const sessions = frameSessions.get(source.tabId);
  if (!sessions) return;
  if (method === "Target.attachedToTarget" && params.targetInfo?.type === "iframe") {
    sessions.set(params.sessionId, source.sessionId);
    // And the cross-site frames inside that one.
    cdp({tabId: source.tabId, sessionId: params.sessionId}, "Target.setAutoAttach", AUTO_ATTACH).catch(() => {});
  } else if (method === "Target.detachedFromTarget") sessions.delete(params.sessionId);
});
const AUTO_ATTACH = {autoAttach: true, waitForDebuggerOnStart: false, flatten: true};

/**
 * Every frame of the tab a snapshot reads, as targets, keyed by the <iframe> that holds it:
 * `${sessionId of that element} ${its backendNodeId}`. A frame in another process has `cross`, the
 * <iframe> it sits in and the target around it, as its coordinates start at that element's corner.
 */
export async function frameTargets(top) {
  if (!frameSessions.has(top.tabId)) {
    frameSessions.set(top.tabId, new Map());
    // Off and on again, so a restarted worker hears about the frames attached before it.
    await cdp(top, "Target.setAutoAttach", {...AUTO_ATTACH, autoAttach: false}).catch(() => {});
    await cdp(top, "Target.setAutoAttach", AUTO_ATTACH).catch(() => {});
  }
  const frames = new Map();
  // The frames within one process, from its root target down.
  const local = async (root) => {
    const {frameTree} = await cdp(root, "Page.getFrameTree");
    const walk = async (tree) => {
      for (const child of tree.childFrames || []) {
        const owner = await cdp(root, "DOM.getFrameOwner", {frameId: child.frame.id}).catch(() => null);
        if (owner) frames.set(`${root.sessionId ?? ""} ${owner.backendNodeId}`, {...root, frameId: child.frame.id, ad: isAd(child.frame)});
        await walk(child);
      }
    };
    await walk(frameTree);
    return frameTree.frame;
  };
  await local(top);
  const roots = new Map([[undefined, top]]);
  // Parents first: each session joined the map after the one around it.
  for (const [sessionId, parentId] of frameSessions.get(top.tabId)) {
    const parent = roots.get(parentId);
    if (!parent) continue;
    try {
      const target = {tabId: top.tabId, sessionId};
      const frame = await local(target);
      const owner = await cdp(parent, "DOM.getFrameOwner", {frameId: frame.id});
      const root = {...target, cross: {owner: owner.backendNodeId, parent}};
      roots.set(sessionId, root);
      frames.set(`${parentId ?? ""} ${owner.backendNodeId}`, {...root, ad: isAd(frame)});
      // The frames found inside it carry its crossing too.
      for (const [key, f] of frames) if (f.sessionId === sessionId && !f.cross) frames.set(key, {...f, cross: root.cross});
    } catch {
      // A frame that went away while it was read.
    }
  }
  return frames;
}

const isAd = (frame) => !!frame.adFrameStatus && frame.adFrameStatus.adFrameType !== "none";

/** A frame's URL and document ID now; a session that has gone throws. */
export async function frameDocument(target) {
  const {frameTree} = await cdp(target, "Page.getFrameTree");
  const find = (tree) => tree.frame.id === (target.frameId ?? frameTree.frame.id) ? tree.frame : (tree.childFrames || []).map(find).find(Boolean);
  const frame = find(frameTree);
  if (!frame) throw new Error("frame gone");
  // Only its origin, the site an action there is approved for: a frame's address often carries
  // tokens in its query or fragment. about:blank and srcdoc frames take the origin of the page
  // that made them; a sandboxed or data: frame has none, so no site approval can cover it.
  // Read from inside it: Chrome's frame tree reports "://" for every srcdoc frame, sandboxed or not.
  const {result} = await cdp(target, "Runtime.evaluate", {contextId: await world(target), expression: "self.origin", returnByValue: true});
  const origin = originOf(String(result.value ?? ""));
  const opaque = !/^https?:\/\//.test(origin);
  return {url: opaque ? "" : origin, opaque, loader: frame.loaderId};
}

/** An isolated world in a target's frame, where the page's own overrides (of focus, contains, ...) don't apply. */
export async function world(target) {
  const frameId = target.frameId ?? (await cdp(target, "Page.getFrameTree")).frameTree.frame.id;
  return (await cdp(target, "Page.createIsolatedWorld", {frameId, worldName: "amp-browser-bridge"})).executionContextId;
}

export const FRAME_DEPTH = 4;

/**
 * Runs `fn` on a node in an isolated world, where the page's own overrides (of focus, contains, ...)
 * don't apply. `arg` is passed to `fn`: another node as {node: backendNodeId}, or {value}.
 */
export async function isolated(target, backendNodeId, fn, arg) {
  const executionContextId = await world(target);
  const {object} = await cdp(target, "DOM.resolveNode", {backendNodeId, executionContextId});
  const args = [];
  if (arg?.node) args.push({objectId: (await cdp(target, "DOM.resolveNode", {backendNodeId: arg.node, executionContextId})).object.objectId});
  else if (arg) args.push({value: arg.value});
  const {result} = await cdp(target, "Runtime.callFunctionOn", {objectId: object.objectId, functionDeclaration: fn.toString(), arguments: args, returnByValue: true});
  return result.value;
}

/** Attaches the debugger to a tab unless it already is, and turns on what snapshots need. */
export async function attach(tabId) {
  try {
    await chrome.debugger.attach({tabId}, "1.3");
  } catch (error) {
    // Chrome refuses a tab holding another extension's frame, such as a password manager's menu.
    if (String(error.message).includes("chrome-extension:// URL of different extension")) {
      throw new Error("Another extension, such as a password manager, has a frame in this page, and Chrome doesn't let Amp use a tab with another extension's frame in it. Close that extension's menu or reload the page, then try again.");
    }
    if (!String(error.message).includes("Another debugger is already attached")) throw error;
  }
  await cdp({tabId}, "Page.enable");
  await cdp({tabId}, "Accessibility.enable");
}

/**
 * Chrome freezes background tabs, and Amp's sit hidden in a collapsed group. A frozen page runs no
 * injected script, timer or event handler until it's shown: the bot-check probe never answers, and
 * a click lands without the page reacting. So each command unfreezes a frozen tab first, and again
 * while it waits.
 */
export async function thaw(tabId) {
  if ((await chrome.tabs.get(tabId)).frozen) await cdp({tabId}, "Page.setWebLifecycleState", {state: "active"});
}

/**
 * Chrome drops input to a background tab it has never drawn, such as one Amp opened, though the
 * dispatch reports success. Capturing a single pixel draws the page first. A capture is invisible to
 * the page, unlike toggling focus emulation, which fires focus and blur in a tab the user lent.
 */
export async function wake(tabId) {
  if ((await chrome.tabs.get(tabId)).active) return;
  await cdp({tabId}, "Page.captureScreenshot", {format: "jpeg", quality: 10, clip: {x: 0, y: 0, width: 1, height: 1, scale: 1}});
}
