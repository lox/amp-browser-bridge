// Snapshots: the page's accessibility tree as an outline with refs, including elements pages make
// clickable without a role, and the frames inside it.
import {scanGeneratedClasses} from "./page.js";
import {FRAME_DEPTH, cdp, frameDocument, frameTargets, world} from "./cdp.js";
import {documentID, saveRefs} from "./identity.js";

export const SNAPSHOT_LIMIT = 120_000;
// A <select> is a combobox too, but it holds options, not typed text; text comboboxes are editable.
const EDITABLE = new Set(["textbox", "searchbox", "spinbutton"]);

const SKIP = new Set(["none", "generic", "InlineTextBox", "LineBreak"]);
const INTERACTIVE = new Set(["button", "DisclosureTriangle", "link", "textbox", "searchbox", "combobox", "checkbox", "radio", "switch", "menuitem", "tab", "option", "slider", "spinbutton", "listbox", "menuitemcheckbox", "menuitemradio", "treeitem"]);

const isEditableNode = (node, role = node.role?.value || "") =>
  EDITABLE.has(role) || !!node.properties?.some((p) => p.name === "editable" && p.value?.value);

/**
 * Calls visit(node, role, name, depth) for each accessibility node a snapshot shows, never inside
 * fields: their text is what the user typed. Stops when visit returns false.
 */
export function walkTree(nodes, visit) {
  const byID = new Map(nodes.map((n) => [n.nodeId, n]));
  let stopped = false;
  const walk = (node, depth) => {
    if (stopped) return;
    const role = node.role?.value || "";
    const editable = isEditableNode(node, role);
    const name = (node.name?.value || "").replace(/\s+/g, " ").trim();
    const shown = node.clickable || (!node.ignored && (editable || !SKIP.has(role)) && !(role === "StaticText" && !name));
    if (shown && visit(node, editable && SKIP.has(role) ? "textbox" : role, name, depth) === false) {
      stopped = true;
      return;
    }
    if (editable) return;
    for (const id of node.childIds || []) {
      const child = byID.get(id);
      if (child) walk(child, shown ? depth + 1 : depth);
    }
  };
  const root = nodes.find((n) => !n.parentId);
  if (root) walk(root, 0);
}

const SKIP_TEXT = new Set(["input", "textarea", "select", "script", "style", "noscript", "template"]);

function isIconBox(bounds) {
  if (!bounds) return false;
  const [, , w, h] = bounds;
  return w >= 6 && h >= 6 && w <= 64 && h <= 64 && w <= h * 4 && h <= w * 4;
}

const GENERATED_BEM_SC = /__[a-z0-9_-]*-sc-[a-z0-9]{5,}(?:-\d+)?$/i;
const GENERATED_PREFIX = /(?:^|-)(?:css|sc|jsx|svelte)-([a-zA-Z0-9]{4,})(?:-\d+)?$/;

function cleanIconClass(cls, bounds, styleSheetGenerated) {
  // Unnamed sprites only count when icon-sized: full-pane masks, cards and long scrollbars aren't icons.
  if (!isIconBox(bounds)) return "";
  const hasHashEntropy = (id) => (/[a-z]/i.test(id) && /\d/.test(id)) || (/[a-z]/.test(id) && /[A-Z]/.test(id));
  const tokens = (cls || "").trim().split(/\s+/).filter((t) => {
    if (!t || styleSheetGenerated?.has(t) || GENERATED_BEM_SC.test(t)) return false;
    const m = GENERATED_PREFIX.exec(t);
    return !(m && hasHashEntropy(m[1]));
  });
  return tokens.join(" ").slice(0, 60);
}

/**
 * Elements a person can click that have no role saying so: elements with their own click/mouse
 * handler or a pointer cursor, icon toolbars under a shared pointer cursor, and generic elements in
 * the Tab order (tabindex >= 0). Returns their hints, tabbable set, DOM structure for elements
 * Chrome pruned from the accessibility tree, and `identity`, matching `clickableIdentity` in-page.
 */
async function clickables(target) {
  const {documents, strings} = await cdp(target, "DOMSnapshot.captureSnapshot", {
    computedStyles: ["cursor", "visibility", "opacity", "pointer-events"],
    includeDOMRects: true,
  });
  // A process snapshots all of its frames; documents[0] is its root.
  const {nodes, layout} = (target.frameId && documents.find((d) => strings[d.frameId] === target.frameId)) || documents[0];
  const str = (idx) => (idx >= 0 ? strings[idx] ?? "" : "");
  const tagOf = (i) => str(nodes.nodeName[i]).toLowerCase();
  const attr = (i, name) => {
    const attrs = nodes.attributes[i] || [];
    for (let a = 0; a < attrs.length; a += 2) if (str(attrs[a]).toLowerCase() === name) return str(attrs[a + 1]);
    return "";
  };
  const hasAttr = (i, name) => {
    const attrs = nodes.attributes[i] || [];
    for (let a = 0; a < attrs.length; a += 2) if (str(attrs[a]).toLowerCase() === name) return true;
    return false;
  };
  const layoutMap = new Map();
  layout.nodeIndex.forEach((n, k) => {
    const [cIdx, vIdx, oIdx, peIdx] = layout.styles[k];
    const bounds = layout.bounds?.[k] || [0, 0, 0, 0];
    const visible = str(vIdx) !== "hidden" && Number(str(oIdx) || "1") > 0 && str(peIdx) !== "none" && bounds[2] > 0 && bounds[3] > 0;
    layoutMap.set(n, {cursor: str(cIdx), visible, bounds});
  });
  const hiddenMemo = new Map();
  const hiddenSubtree = (i) => {
    if (i < 0) return false;
    if (hiddenMemo.has(i)) return hiddenMemo.get(i);
    const hidden = (nodes.nodeType[i] === 1 && (attr(i, "aria-hidden") === "true" || hasAttr(i, "inert") || hasAttr(i, "hidden"))) ||
      hiddenSubtree(nodes.parentIndex[i]);
    hiddenMemo.set(i, hidden);
    return hidden;
  };
  const kids = new Map();
  nodes.parentIndex.forEach((p, i) => { if (p >= 0) kids.has(p) ? kids.get(p).push(i) : kids.set(p, [i]); });
  const pseudo = new Set(nodes.pseudoType?.index || []);
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
  // Exact component IDs from CSS-in-JS metadata (including CSSOM-injected `data-styled` rules and
  // external Svelte compound selectors), never standalone author selectors like `.svelte-button`.
  const generatedList = await cdp(target, "Runtime.evaluate", {
    contextId: await world(target),
    expression: `(${scanGeneratedClasses})()`,
    returnByValue: true,
  }).then((r) => r.result?.value || [], () => []);
  const styleSheetGenerated = new Set(generatedList);
  // Also scan <style> nodes in DOMSnapshot (which includes open and closed shadow roots).
  nodes.nodeName.forEach((_, i) => {
    if (tagOf(i) !== "style") return;
    const emotion = attr(i, "data-emotion").trim();
    if (emotion) {
      const [key, ...ids] = emotion.split(/\s+/);
      for (const id of ids) if (key && id) styleSheetGenerated.add(`${key}-${id}`);
    }
    const styleId = attr(i, "id");
    if (styleId.startsWith("__jsx-")) styleSheetGenerated.add(`jsx-${styleId.slice(6)}`);
    if (/^svelte-[a-z0-9]{1,8}$/.test(styleId)) styleSheetGenerated.add(styleId);
    const css = (kids.get(i) || []).filter((k) => nodes.nodeType[k] === 3).map((k) => str(nodes.nodeValue[k])).join(" ");
    if (hasAttr(i, "data-styled")) {
      for (const m of css.matchAll(/data-styled\.g\d+\[id="([^"]+)"\](?:\s*\{\s*content:\s*"([^"]*)"\s*;?\s*\})?|sc-component-id:\s*([a-zA-Z0-9_-]+)/g)) {
        styleSheetGenerated.add(m[1] || m[3]);
        if (m[2]) for (const dyn of m[2].split(",")) if (dyn.trim()) styleSheetGenerated.add(dyn.trim());
      }
    }
    for (const m of css.matchAll(/(?:[a-zA-Z0-9_*)\]]|::?[a-zA-Z-]+)\.(svelte-[a-z0-9]{1,8})\b/g)) {
      styleSheetGenerated.add(m[1]);
    }
  });
  const textCache = new Map();
  const textOf = (i) => {
    if (textCache.has(i)) return textCache.get(i);
    let out = "";
    if (nodes.nodeType[i] === 3) out = str(nodes.nodeValue[i]);
    else if (nodes.nodeType[i] === 1 && !pseudo.has(i)) {
      const tag = tagOf(i);
      const ce = attr(i, "contenteditable").trim().toLowerCase();
      if (attr(i, "aria-hidden") === "true" || hasAttr(i, "hidden") || (hasAttr(i, "contenteditable") && ce !== "false")) out = "";
      else if (tag === "img") out = attr(i, "alt");
      else if (!SKIP_TEXT.has(tag)) {
        out = (kids.get(i) || []).filter((k) => nodes.nodeType[k] === 3 || (nodes.nodeType[k] === 1 && !pseudo.has(k))).map(textOf).join(" ");
      }
    }
    textCache.set(i, out);
    return out;
  };
  const infoCache = new Map();
  const infoOf = (i) => {
    if (infoCache.has(i)) return infoCache.get(i);
    const own = norm(attr(i, "aria-label") || attr(i, "title"));
    const text = norm(textOf(i)).slice(0, 500);
    const cls = norm(attr(i, "class"));
    const label = (own || text).slice(0, 200);
    const res = {label, key: JSON.stringify([own.slice(0, 200), text, cls])};
    infoCache.set(i, res);
    return res;
  };
  const hasGraphicLabel = (i) => {
    if (nodes.nodeType[i] !== 1 || pseudo.has(i) || attr(i, "aria-hidden") === "true" || hasAttr(i, "hidden")) return false;
    const tag = tagOf(i);
    if (tag === "img" && norm(attr(i, "alt"))) return true;
    if (tag === "svg" && (kids.get(i) || []).some((k) => tagOf(k) === "title" && norm(textOf(k)))) return true;
    return (kids.get(i) || []).some(hasGraphicLabel);
  };
  const hasOwnDirectText = (i) => (kids.get(i) || []).some((k) => nodes.nodeType[k] === 3 && norm(str(nodes.nodeValue[k])));
  const isToolbarIcon = (k) => {
    const lay = layoutMap.get(k);
    if (!isIconBox(lay?.bounds)) return false;
    if (norm(attr(k, "aria-label") || attr(k, "title")) || hasGraphicLabel(k)) return true;
    return !norm(textOf(k)) && !!cleanIconClass(attr(k, "class"), lay.bounds, styleSheetGenerated);
  };
  const isClickableSet = new Set(nodes.isClickable?.index || []);
  const tabbable = new Set();
  nodes.attributes.forEach((_, i) => {
    if (!layoutMap.get(i)?.visible || hiddenSubtree(i)) return;
    const ti = attr(i, "tabindex").trim();
    if (ti !== "" && Number(ti) >= 0) tabbable.add(nodes.backendNodeId[i]);
  });
  const rawFound = new Set();
  for (const [i, lay] of layoutMap) {
    if (!lay.visible || hiddenSubtree(i) || /resize|move|grab/.test(lay.cursor) || tagOf(i) === "label") continue;
    const parentCursor = layoutMap.get(nodes.parentIndex[i])?.cursor;
    if (isClickableSet.has(i) || (lay.cursor === "pointer" && parentCursor !== "pointer")) {
      rawFound.add(i);
    }
  }
  const hasChildAction = (k) =>
    isClickableSet.has(k) || tabbable.has(nodes.backendNodeId[k]) || INTERACTIVE.has(norm(attr(k, "role")).toLowerCase());
  const arePeerButtons = (items) => {
    // Peer buttons in a delegated bar aren't bare content <img> tags or tiny decorative status dots (< 10px),
    // and share comparable dimensions rather than an avatar paired with a badge.
    if (items.some((k) => tagOf(k) === "img")) return false;
    const sizes = items.map((k) => layoutMap.get(k)?.bounds || [0, 0, 0, 0]);
    if (sizes.some(([, , w, h]) => w < 10 || h < 10)) return false;
    const ws = sizes.map((b) => b[2]), hs = sizes.map((b) => b[3]);
    return Math.max(...ws) <= Math.min(...ws) * 2 && Math.max(...hs) <= Math.min(...hs) * 2;
  };
  // Split a shared-cursor or delegated bar into its icon children when it is an explicit toolbar/menubar,
  // its children carry independent action signals, or a delegated parent wraps peer-sized icon buttons;
  // a card/chip with an avatar and a decorative dot stays one control.
  const found = new Set();
  for (const i of rawFound) {
    const ownAttr = norm(attr(i, "aria-label") || attr(i, "title"));
    const roleAttr = norm(attr(i, "role")).toLowerCase();
    const isToolbar = roleAttr === "toolbar" || roleAttr === "menubar";
    const direct = !ownAttr && !hasOwnDirectText(i)
      ? (kids.get(i) || []).filter((k) => nodes.nodeType[k] === 1 && !pseudo.has(k) && layoutMap.get(k)?.visible && !hiddenSubtree(k) && tagOf(k) !== "label")
      : [];
    if (direct.length >= 2 && direct.every(isToolbarIcon) && (isToolbar || direct.every(hasChildAction) || (isClickableSet.has(i) && arePeerButtons(direct)))) {
      for (const k of direct) found.add(k);
    } else {
      found.add(i);
    }
  }
  const hints = new Map();
  for (const i of found) {
    hints.set(nodes.backendNodeId[i], cleanIconClass(attr(i, "class"), layoutMap.get(i)?.bounds, styleSheetGenerated));
  }
  const index = new Map(nodes.backendNodeId.map((b, i) => [b, i]));
  const identity = (backendNodeId) => {
    const i = index.get(backendNodeId);
    return i === undefined ? {label: "", key: ""} : infoOf(i);
  };
  return {hints, tabbable, identity, nodes, index, kids, pseudo};
}

const ROWS = new Set(["row", "LayoutTableRow", "listitem"]);
// Why Chrome leaves out a node the user can't see or reach: a closed menu, aria-hidden, a page behind a modal.
export const HIDDEN = new Set(["notRendered", "notVisible", "ariaHiddenElement", "ariaHiddenSubtree", "inertElement", "inertSubtree", "activeModalDialog"]);
const CELLS = new Set(["cell", "gridcell", "columnheader", "rowheader", "LayoutTableCell"]);

/**
 * Chrome's AX tree omits unlabelled empty `<span>`/`<i>`/`<svg>` icons. Attach any clickable DOM
 * leaf missing from `nodes` under its nearest AX ancestor so `markClickable` and `walkTree` see it.
 */
function attachPrunedControls(nodes, snap) {
  const axByBackend = new Map();
  for (const n of nodes) {
    if (n.backendDOMNodeId && (!axByBackend.has(n.backendDOMNodeId) || !n.ignored)) axByBackend.set(n.backendDOMNodeId, n);
  }
  const hasInnerControl = (i) => (snap.kids.get(i) || []).some((k) => {
    if (snap.pseudo.has(k) || snap.nodes.nodeType[k] !== 1) return false;
    const b = snap.nodes.backendNodeId[k];
    const ax = axByBackend.get(b);
    return snap.hints.has(b) || (ax && !ax.ignored && INTERACTIVE.has(ax.role?.value)) || hasInnerControl(k);
  });
  for (const [backendId, hint] of snap.hints) {
    if (axByBackend.has(backendId)) continue;
    const i = snap.index.get(backendId);
    if (i === undefined || (!snap.identity(backendId).label && !hint) || hasInnerControl(i)) continue;
    let nearest = null, blocked = false;
    for (let p = snap.nodes.parentIndex[i]; p >= 0; p = snap.nodes.parentIndex[p]) {
      const ax = axByBackend.get(snap.nodes.backendNodeId[p]);
      if (!ax) continue;
      const role = ax.role?.value || "";
      if (INTERACTIVE.has(role) || EDITABLE.has(role) || ax.ignoredReasons?.some((r) => HIDDEN.has(r.name))) {
        blocked = true;
        break;
      }
      nearest ??= ax;
    }
    if (blocked || !nearest) continue;
    const syn = {nodeId: `dom:${backendId}`, parentId: nearest.nodeId, backendDOMNodeId: backendId, role: {value: "generic"}, synthetic: true, childIds: []};
    nodes.push(syn);
    nearest.childIds = [...(nearest.childIds || []), syn.nodeId];
    axByBackend.set(backendId, syn);
  }
}

/**
 * Marks the accessibility nodes of clickable elements that a snapshot would otherwise show as plain
 * text (or omit). One that holds a control or another clickable element is a container listening
 * for its children's clicks; those children get the refs. So does a table or list with its own
 * click listener: each row gets a ref, or each cell when it has a single row, such as a header.
 */
async function markClickable(target, nodes, snap) {
  const {hints, tabbable, identity} = snap;
  const byID = new Map(nodes.map((n) => [n.nodeId, n]));
  const children = (node) => (node.childIds || []).map((id) => byID.get(id)).filter(Boolean);
  const mark = (node, fallbackText, hint) => {
    const dom = identity(node.backendDOMNodeId);
    const label = (node.name?.value || dom.label || fallbackText || "").replace(/\s+/g, " ").trim().slice(0, 200);
    // With no label and no icon hint there is nothing to tell the agent or user what it does.
    if (node.backendDOMNodeId && (label || hint)) node.clickable = {text: label, hint};
  };
  // The outermost nodes with one of `roles` under `node`.
  const find = (node, roles, out = []) => {
    for (const child of children(node)) roles.has(child.role?.value) ? out.push(child) : find(child, roles, out);
    return out;
  };
  // A window or a page's root also listens for the mouse, to come to the front or for a framework,
  // without its rows doing anything when clicked; only a click listener of its own says they do.
  const listensForClicks = async (node) => {
    const {object} = await cdp(target, "DOM.resolveNode", {backendNodeId: node.backendDOMNodeId});
    const {listeners} = await cdp(target, "DOMDebugger.getEventListeners", {objectId: object.objectId});
    return listeners.some((l) => l.type === "click");
  };
  // Returns whether `node` holds a semantic control (`native`) or something marked clickable (`marked`).
  const visit = async (node) => {
    const role = node.role?.value || "";
    const editable = isEditableNode(node, role);
    let text = node.role?.value === "StaticText" ? (node.name?.value || "") : "";
    let native = false, marked = false;
    if (!editable) {
      for (const child of children(node)) {
        const r = await visit(child);
        text += (text && r.text ? " " : "") + r.text;
        native ||= r.native;
        marked ||= r.marked;
      }
    }
    if (text.length > 400) text = text.slice(0, 400);
    node.text = text;
    // Ignored nodes, such as a grid's hidden focus anchor, aren't controls a snapshot shows.
    const self = !node.ignored && (INTERACTIVE.has(role) || editable);
    const hidden = !!node.ignoredReasons?.some((r) => HIDDEN.has(r.name));
    // A generic element put in the Tab order (tabindex >= 0) with no controls inside is a custom
    // control; structural and cell roles (gridcell, group, application) use tabindex for focus management.
    if (!self && !native && !marked && !hidden && SKIP.has(role) && tabbable.has(node.backendDOMNodeId)) {
      mark(node, text, "");
      marked = !!node.clickable;
    }
    if (!self && !native && !hidden && hints.has(node.backendDOMNodeId) && !["RootWebArea", "StaticText"].includes(role)) {
      const rows = find(node, ROWS).filter((r) => r.text && !r.marked);
      const cells = rows.length === 1 ? find(rows[0], CELLS).filter((c) => c.text) : [];
      if ((rows.length > 1 || cells.length > 1) && await listensForClicks(node).catch(() => false)) {
        for (const row of rows.length > 1 ? rows : cells) mark(row, row.text, "");
        marked = true;
      } else if (!marked && rows.length < 2) {
        // A container of several rows that doesn't listen for clicks is a layout, not one control.
        mark(node, text, hints.get(node.backendDOMNodeId));
        marked = !!node.clickable;
      }
    }
    node.marked = marked || !!node.clickable;
    return {text, native: native || self, marked: node.marked};
  };
  const root = nodes.find((n) => !n.parentId);
  if (root) await visit(root);
}

export async function snapshot(target, lend, tab) {
  const doc = await documentID(target, lend);
  const frames = await frameTargets(target);
  const items = await outline(target, 0, frames);
  // Numbered in the order shown, across frames.
  const refs = {};
  let count = 0;
  const lines = [];
  let size = 0;
  let truncated = false;
  for (const {depth, text, entry} of items) {
    let line = "  ".repeat(depth);
    if (entry) {
      const ref = `e${++count}`;
      refs[ref] = entry;
      line += `[${ref}] `;
    }
    line += text;
    size += line.length + 1;
    if (size > SNAPSHOT_LIMIT) {
      truncated = true;
      break;
    }
    lines.push(line);
  }
  // The origin was checked before the read; a navigation during it would mix in another page.
  if (await documentID(target, lend) !== doc) throw new Error("The page navigated while it was read. Take a new snapshot.");
  await saveRefs(target.tabId, target.thread, {doc, refs});
  return {title: tab.title, url: tab.url, truncated, outline: lines.join("\n")};
}

/**
 * One frame's lines, each {depth, text, entry} with `entry` the ref's record for an element a ref
 * goes to, and those of the frames inside it under their <iframe>, from `frames` (frameTargets).
 */
async function outline(target, base, frames, nesting = 0) {
  const top = !target.sessionId && !target.frameId;
  // Refs in a frame record which one, and its document then, so an action goes there or nowhere.
  const where = top ? null : {sessionId: target.sessionId, frameId: target.frameId, cross: target.cross, ...await frameDocument(target)};
  const {nodes} = await cdp(target, "Accessibility.getFullAXTree", target.frameId ? {frameId: target.frameId} : {});
  const snap = await clickables(target);
  attachPrunedControls(nodes, snap);
  await markClickable(target, nodes, snap);
  const items = [];
  walkTree(nodes, (node, role, name, depth) => {
    depth += base;
    let entry = null, text;
    if (node.backendDOMNodeId && ((!node.ignored && INTERACTIVE.has(role)) || node.clickable)) {
      entry = {backendNodeId: node.backendDOMNodeId, role: node.role?.value || "", shownRole: role, name: node.name?.value || "", ...(node.synthetic && {synthetic: true}), ...(where && {frame: where})};
    }
    if (node.clickable) {
      // Shown, and named in approval prompts, by its text or title: it has no role of its own.
      // An accessible name is checked again before acting; otherwise the label comes from the same
      // DOM read as the identity checked then, so what the user approves is what gets clicked.
      const {hint} = node.clickable;
      const dom = snap.identity(node.backendDOMNodeId);
      const label = (name || dom.label).slice(0, 200);
      entry.label = label || (hint ? `.${hint}` : "");
      entry.identity = dom.key;
      text = `clickable${label ? ` ${JSON.stringify(label)}` : hint ? ` (class ${JSON.stringify(hint)})` : ""}`;
    } else {
      name = name.slice(0, 200);
      text = role === "StaticText" ? JSON.stringify(name) : `${role}${name ? ` ${JSON.stringify(name)}` : ""}`;
    }
    // Snapshots leave out what's typed in fields; the agent sees the field, not its contents.
    for (const p of node.properties || []) {
      // Chrome's tristates are strings. An unpressed toggle is distinct from an ordinary button.
      if (p.name === "checked" || p.name === "pressed") {
        const state = p.value?.value;
        if (state === "true") text += ` (${p.name})`;
        else if (state === "mixed") text += " (mixed)";
        else if (state === "false" && p.name === "pressed") text += " (not pressed)";
      } else if (["disabled", "expanded", "selected"].includes(p.name) && p.value?.value) text += ` (${p.name})`;
    }
    const frame = role === "Iframe" && frames.get(`${target.sessionId ?? ""} ${node.backendDOMNodeId}`);
    // Ads are left out: they'd crowd the page with things nobody asked about.
    if (frame?.ad) text += " (ad, not read)";
    items.push({depth, text, entry});
    if (frame && !frame.ad && nesting < FRAME_DEPTH) items.push({depth: depth + 1, frame});
  });
  const out = [];
  for (const item of items) {
    if (!item.frame) {
      out.push(item);
      continue;
    }
    // A frame that went away while the page was read shows as empty.
    const inner = await outline(item.frame, item.depth, frames, nesting + 1).catch(() => []);
    if (inner.length) {
      // Its address, as an action inside it is approved for that site.
      const parent = out.at(-1);
      parent.text += inner.url ? ` ${JSON.stringify(inner.url)}` : " (no origin)";
      out.push(...inner);
    }
  }
  if (where) out.url = where.url;
  return out;
}
