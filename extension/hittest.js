// Hit testing: finding a point where an element is on top, through labels and across frames, and
// what is at a point a coordinate click names.
import {sleep} from "./store.js";
import {onLentSite} from "./scope.js";
import {hitInEditor, hitMatchesFallback, hitMatchesPrimary, inspectPointHit} from "./page.js";
import {FRAME_DEPTH, cdp, frameDocument, frameTargets, isolated, world} from "./cdp.js";

/** Whether a negative-tabindex container exempted by a label hit has its own click listener. */
async function labelFocusHasListeners(target, backendNodeId) {
  const objectGroup = `label-focus:${crypto.randomUUID()}`;
  try {
    const executionContextId = await world(target);
    const {object} = await cdp(target, "DOM.resolveNode", {backendNodeId, executionContextId, objectGroup});
    const {result} = await cdp(target, "Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration: function () {
        const nodes = [];
        for (let n = this; n; n = n.parentNode || n.host) {
          if (n.hasAttribute?.("tabindex") && n.tabIndex < 0) nodes.push(n);
        }
        return nodes;
      }.toString(),
      objectGroup,
    });
    const {result: items} = await cdp(target, "Runtime.getProperties", {objectId: result.objectId, ownProperties: true});
    for (const item of items) {
      if (!/^\d+$/.test(item.name)) continue;
      const {node} = await cdp(target, "DOM.describeNode", {objectId: item.value.objectId});
      // Resolve in the page's world to inspect its listeners, not only isolated-world listeners.
      const {object: pageNode} = await cdp(target, "DOM.resolveNode", {backendNodeId: node.backendNodeId, objectGroup});
      const {listeners} = await cdp(target, "DOMDebugger.getEventListeners", {objectId: pageNode.objectId});
      if (listeners.some((l) => l.type === "click")) return true;
    }
    return false;
  } finally {
    await cdp(target, "Runtime.releaseObjectGroup", {objectGroup}).catch(() => {});
  }
}

async function describeNodeBrief(frame, backendNodeId) {
  if (!backendNodeId) return "";
  return await isolated(frame, backendNodeId, function () {
    const el = this.nodeType === 1 ? this : this.parentElement;
    if (!el) return "";
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute("role");
    const id = el.id ? `#${el.id.slice(0, 32)}` : "";
    const cls = !id && typeof el.className === "string" && el.className.trim()
      ? `.${el.className.trim().split(/\s+/).slice(0, 2).join(".").slice(0, 40)}`
      : "";
    const label = (el.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim().slice(0, 40);
    return `<${tag}${id || cls}${role ? ` role="${role.slice(0, 24)}"` : ""}${label ? ` "${label}"` : ""}>`;
  }).catch(() => "");
}

/** Candidate viewport points inside `node`: true quad centres (`primary: true`), then visible-clipped fallbacks. */
async function candidatePoints(target, node, view) {
  let {quads} = await cdp(target, "DOM.getContentQuads", {backendNodeId: node}).catch(() => ({quads: []}));
  if (!quads?.length) {
    const model = await cdp(target, "DOM.getBoxModel", {backendNodeId: node}).then((r) => r.model, () => null);
    quads = model?.content ? [model.content] : [];
  }
  const pts = [];
  const push = (x, y, primary) => {
    if (Number.isFinite(x) && Number.isFinite(y) && !pts.some((p) => Math.hypot(p.x - x, p.y - y) < 1)) pts.push({x, y, primary});
  };
  for (const q of quads) {
    if (!q || q.length < 8) continue;
    const cx = (q[0] + q[2] + q[4] + q[6]) / 4;
    const cy = (q[1] + q[3] + q[5] + q[7]) / 4;
    const minX = Math.min(q[0], q[2], q[4], q[6]), maxX = Math.max(q[0], q[2], q[4], q[6]);
    const minY = Math.min(q[1], q[3], q[5], q[7]), maxY = Math.max(q[1], q[3], q[5], q[7]);
    const l = Math.max(0, minX), r = Math.min(view.clientWidth, maxX);
    const t = Math.max(0, minY), b = Math.min(view.clientHeight, maxY);
    if (r > l && b > t) {
      if (cx >= l && cx <= r && cy >= t && cy <= b) push(cx, cy, true);
      push((l + r) / 2, (t + b) / 2, false);
      if (r - l >= 8 && b - t >= 8) {
        for (const [fx, fy] of [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]) {
          push(l + (r - l) * fx, t + (b - t) * fy, false);
        }
      }
    } else if (maxX > minX && maxY > minY) {
      push(cx, cy, true);
    }
  }
  return pts;
}

/**
 * Scrolls a node into view and returns an uncovered point in it, retrying briefly so closing dialogs
 * or transitions can finish. Refuses unless what is on top is the node itself (or its plain label),
 * naming the covering element so the agent knows what is in the way. Only mouse clicks need the
 * additional label-listener guard; other callers focus or update the resolved control directly.
 */
export async function uncovered(target, backendNodeId, ref, forClick = false, editor = false) {
  let blocker = "";
  // A frame in another process measures from its own corner, where its <iframe> is in the page
  // around it; that <iframe> must be on top there too, or the input lands on whatever covers it.
  const outward = async (frame, x, y, recordBlocker) => {
    for (; frame.cross; frame = frame.cross.parent) {
      const {owner, parent} = frame.cross;
      // The frame's own pixels map onto its <iframe>'s content box, which CSS may have scaled.
      // Scale along with it; a rotated, skewed or perspective-tilted one has no simple mapping.
      const q = (await cdp(parent, "DOM.getBoxModel", {backendNodeId: owner})).model.content;
      const level = (a, b) => Math.abs(q[a] - q[b]) <= 0.5;
      if (!(level(1, 3) && level(5, 7) && level(0, 6) && level(2, 4))) {
        if (recordBlocker && !blocker) blocker = `A CSS transform on its iframe covers or distorts ${ref}`;
        return false;
      }
      const [w, h] = await isolated(parent, owner, function () {
        const style = getComputedStyle(this);
        return [this.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
          this.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)];
      });
      if (!(w > 0 && h > 0)) return false;
      x = q[0] + x * (q[2] - q[0]) / w;
      y = q[1] + y * (q[7] - q[1]) / h;
      const {cssVisualViewport: view} = await cdp(parent, "Page.getLayoutMetrics");
      const hit = await cdp(parent, "DOM.getNodeForLocation", {x: Math.round(x + view.pageX), y: Math.round(y + view.pageY), includeUserAgentShadowDOM: false, ignorePointerEventsNone: false}).catch(() => null);
      if (hit?.backendNodeId !== owner) {
        if (recordBlocker && !blocker) {
          const who = await describeNodeBrief(parent, hit?.backendNodeId);
          blocker = `${who || "Something else"} covers ${ref} at (${Math.round(x)}, ${Math.round(y)}) (a dialog or banner?)`;
        }
        return false;
      }
    }
    // The hit test reads the whole page, but input only reaches what's in the window.
    const {cssVisualViewport: view} = await cdp(frame, "Page.getLayoutMetrics");
    if (x < 0 || y < 0 || x > view.clientWidth || y > view.clientHeight) {
      if (recordBlocker && !blocker) blocker = `${ref} is outside the viewport (something covers or clips it)`;
      return false;
    }
    return {x, y};
  };
  const onTop = async (node, recordBlocker) => {
    await cdp(target, "DOM.scrollIntoViewIfNeeded", {backendNodeId: node});
    // The box is relative to the visual viewport, but getNodeForLocation takes document coordinates:
    // add where that viewport is, or on a scrolled or pinch-zoomed page the check looks elsewhere.
    const {cssVisualViewport: view} = await cdp(target, "Page.getLayoutMetrics");
    const points = await candidatePoints(target, node, view);
    if (!points.length) {
      if (recordBlocker && !blocker) blocker = `Nothing visible is at ${ref} (something covers or hides it)`;
      return false;
    }
    for (const {x, y, primary} of points) {
      const hit = await cdp(target, "DOM.getNodeForLocation", {x: Math.round(x + view.pageX), y: Math.round(y + view.pageY), includeUserAgentShadowDOM: false, ignorePointerEventsNone: false}).catch(() => null);
      if (!hit?.backendNodeId) continue;
      // What's on top may be in another frame, such as a dialog over this one: then it isn't the node.
      let ok = await isolated(target, backendNodeId, editor ? hitInEditor : primary && node === backendNodeId ? hitMatchesPrimary : hitMatchesFallback, {node: hit.backendNodeId}).catch(() => false);
      // Native input hits don't redirect activation through a label's potentially different ancestors.
      if (forClick && ok === "label") ok = !await labelFocusHasListeners(target, hit.backendNodeId).catch(() => true);
      if (!ok) {
        if (recordBlocker && !blocker) {
          const who = await describeNodeBrief(target, hit.backendNodeId);
          blocker = `${who || "Something else"} covers ${ref} at (${Math.round(x)}, ${Math.round(y)}) (a dialog or banner?)`;
        }
        continue;
      }
      const mapped = await outward(target, x, y, recordBlocker);
      if (mapped) return mapped;
    }
    return false;
  };
  // Scrolling inside a frame in another process scrolls the page around it later, after this has
  // measured: so bring each <iframe> into view in its own page first, outermost first.
  const reveal = async (frame) => {
    if (!frame.cross) return;
    await reveal(frame.cross.parent);
    await cdp(frame.cross.parent, "DOM.scrollIntoViewIfNeeded", {backendNodeId: frame.cross.owner});
  };
  let labels = null;
  for (let attempt = 0; attempt <= HIT_RETRIES; attempt++) {
    if (attempt > 0) {
      blocker = "";
      await sleep(HIT_RETRY_MS);
    }
    await reveal(target);
    const at = await onTop(backendNodeId, true);
    if (at) return at;
    // Custom checkboxes and radios often draw a picture of the box over the real one, which nothing
    // can tell apart from an overlay. Their label is the other place a person clicks them.
    labels ??= await labelsOf(target, backendNodeId);
    for (const label of labels) {
      const viaLabel = await onTop(label, false).catch(() => false);
      if (viaLabel) return viaLabel;
    }
  }
  throw new Error(`${blocker || `Something else covers ${ref} (a dialog or banner?)`}. Take a new snapshot.`);
}

const HIT_RETRIES = 3;
const HIT_RETRY_MS = 120;

/** Backend node IDs of a checkbox's or radio button's labels, read in an isolated world; none for other elements. */
async function labelsOf(target, backendNodeId) {
  const executionContextId = await world(target);
  const {object} = await cdp(target, "DOM.resolveNode", {backendNodeId, executionContextId});
  const {result} = await cdp(target, "Runtime.callFunctionOn", {objectId: object.objectId, functionDeclaration: "function () { return this.type === 'checkbox' || this.type === 'radio' ? [...this.labels] : []; }"});
  const {result: items} = await cdp(target, "Runtime.getProperties", {objectId: result.objectId, ownProperties: true});
  const ids = [];
  for (const item of items) {
    if (/^\d+$/.test(item.name)) ids.push((await cdp(target, "DOM.describeNode", {objectId: item.value.objectId})).node.backendNodeId);
  }
  return ids;
}

async function capturePointCrop(target, topView, x, y) {
  try {
    const cw = 240, ch = 160;
    const vx = Math.max(0, Math.min(Math.max(0, Math.round(topView.clientWidth) - cw), Math.round(x - cw / 2)));
    const vy = Math.max(0, Math.min(Math.max(0, Math.round(topView.clientHeight) - ch), Math.round(y - ch / 2)));
    const w = Math.max(1, Math.min(cw, Math.round(topView.clientWidth) - vx));
    const h = Math.max(1, Math.min(ch, Math.round(topView.clientHeight) - vy));
    const {data} = await cdp(target, "Page.captureScreenshot", {
      format: "jpeg",
      quality: 75,
      clip: {x: vx + topView.pageX, y: vy + topView.pageY, width: w, height: h, scale: 1},
    });
    if (typeof OffscreenCanvas === "undefined" || typeof createImageBitmap === "undefined") return data;
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const bmp = await createImageBitmap(new Blob([bytes], {type: "image/jpeg"}));
    const bw = bmp.width, bh = bmp.height;
    const canvas = new OffscreenCanvas(bw, bh);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(bmp, 0, 0);
    bmp.close?.();
    const sx = bw / w, sy = bh / h;
    const cx = (x - vx) * sx, cy = (y - vy) * sy;
    const r = 10 * Math.max(sx, sy);
    ctx.save();
    for (const [stroke, width] of [["#ffffff", 4], ["#ef4444", 2]]) {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = width * Math.max(sx, sy);
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.moveTo(cx - r * 1.6, cy);
      ctx.lineTo(cx + r * 1.6, cy);
      ctx.moveTo(cx, cy - r * 1.6);
      ctx.lineTo(cx, cy + r * 1.6);
      ctx.stroke();
    }
    ctx.restore();
    const out = new Uint8Array(await (await canvas.convertToBlob({type: "image/jpeg", quality: 0.82})).arrayBuffer());
    let bin = "";
    for (let i = 0; i < out.length; i++) bin += String.fromCharCode(out[i]);
    return btoa(bin);
  } catch {
    return undefined;
  }
}

/**
 * Hit-tests viewport CSS coordinates `(rawX, rawY)` through same-site and cross-site iframes so a
 * coordinate click is scoped to the frame origin it lands in, refuses sandboxed frames and the
 * handoff card, and locks the hit element and scroll state between approval and execution.
 */
export async function pointState(target, lend, tab, rawX, rawY, withCrop) {
  if (!Number.isFinite(Number(rawX)) || !Number.isFinite(Number(rawY))) {
    throw new Error("x and y must be finite viewport pixel numbers.");
  }
  // Canonicalize once to integer viewport CSS pixels so hit-testing, crop, prompt and dispatch match.
  const x = Math.round(Number(rawX)), y = Math.round(Number(rawY));
  const {frameTree} = await cdp(target, "Page.getFrameTree");
  if (!onLentSite(lend, frameTree.frame.url)) {
    throw new Error(`The tab has left ${lend.site}, the site it was lent on. Ask the user to go back or to allow any site.`);
  }
  const topMainFrameId = frameTree.frame.id;
  const {cssVisualViewport: topView} = await cdp(target, "Page.getLayoutMetrics");
  if (x < 0 || y < 0 || x > topView.clientWidth || y > topView.clientHeight) {
    throw new Error(`Coordinates (${x}, ${y}) are outside the ${Math.round(topView.clientWidth)}x${Math.round(topView.clientHeight)} viewport.`);
  }
  const frames = await frameTargets(target);
  let cur = target;
  let lx = x, ly = y;
  let hit = null, leafView = topView;
  for (let depth = 0; ; depth++) {
    const {cssVisualViewport: view} = cur === target ? {cssVisualViewport: topView} : await cdp(cur, "Page.getLayoutMetrics");
    leafView = view;
    hit = await cdp(cur, "DOM.getNodeForLocation", {
      x: Math.round(lx + view.pageX),
      y: Math.round(ly + view.pageY),
      includeUserAgentShadowDOM: false,
      ignorePointerEventsNone: false,
    }).catch(() => null);
    if (!hit?.backendNodeId) throw new Error(`Nothing is at (${Math.round(x)}, ${Math.round(y)}).`);
    const child = frames.get(`${cur.sessionId ?? ""} ${hit.backendNodeId}`);
    if (!child) break;
    if (depth >= FRAME_DEPTH) throw new Error("The frame at those coordinates is nested too deeply.");
    const q = (await cdp(cur, "DOM.getBoxModel", {backendNodeId: hit.backendNodeId})).model.content;
    const level = (a, b) => Math.abs(q[a] - q[b]) <= 0.5;
    if (!(level(1, 3) && level(5, 7) && level(0, 6) && level(2, 4))) {
      throw new Error(`A CSS transform on the iframe at (${Math.round(x)}, ${Math.round(y)}) distorts coordinates.`);
    }
    const [w, h] = await isolated(cur, hit.backendNodeId, function () {
      const style = getComputedStyle(this);
      return [this.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
        this.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)];
    });
    if (!(w > 0 && h > 0) || !(q[2] > q[0] && q[7] > q[1])) {
      throw new Error(`The frame at (${Math.round(x)}, ${Math.round(y)}) has no visible content box.`);
    }
    lx = (lx - q[0]) * w / (q[2] - q[0]);
    ly = (ly - q[1]) * h / (q[7] - q[1]);
    if (lx < 0 || ly < 0 || lx > w || ly > h) {
      throw new Error(`Coordinates (${Math.round(x)}, ${Math.round(y)}) hit the border of a frame, not its contents.`);
    }
    cur = child;
  }
  const inChildFrame = !!cur.sessionId || !!(hit.frameId && hit.frameId !== topMainFrameId);
  const leaf = inChildFrame ? {...cur, ...(hit.frameId && {frameId: hit.frameId})} : target;
  let url = frameTree.frame.url;
  let frameDoc = "";
  if (inChildFrame) {
    const info = await frameDocument(leaf);
    if (info.opaque) {
      throw new Error(`The element at (${Math.round(x)}, ${Math.round(y)}) is in a sandboxed or data: frame, which has no site for the user to approve. Ask the user to do this step.`);
    }
    url = info.url;
    frameDoc = `${leaf.sessionId ?? ""}:${leaf.frameId ?? ""}:${info.loader}`;
  }
  const inspected = await isolated(leaf, hit.backendNodeId, inspectPointHit);
  if (inspected?.handoff) throw new Error("The user has the tab for a handoff.");
  if (inspected?.unreachableFrame) throw new Error(`The frame at (${Math.round(x)}, ${Math.round(y)}) is unreachable.`);
  if (!inspected || inspected.empty) throw new Error(`Nothing is at (${Math.round(x)}, ${Math.round(y)}).`);
  const token = JSON.stringify([
    x,
    y,
    url,
    frameTree.frame.loaderId,
    frameDoc,
    Math.round(topView.pageX),
    Math.round(topView.pageY),
    Math.round(leafView.pageX),
    Math.round(leafView.pageY),
    hit.backendNodeId,
    inspected.identity,
  ]);
  const crop = withCrop ? await capturePointCrop(target, topView, x, y) : undefined;
  return {role: inspected.role, name: inspected.name, url, x, y, token, ...(crop && {crop}), cross: !!cur.sessionId};
}
