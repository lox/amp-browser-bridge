// Functions that run inside the page, through isolated() or Runtime.callFunctionOn, which send
// their source with fn.toString(). They must not use anything from module scope: each one has to
// work on its own, with only its arguments, `this` and the page's globals.
import "./controls.js";
export const {isSecret, hitMatches, chooseOption} = globalThis.BridgeControls;

export function scanGeneratedClasses() {
  const out = [];
  const seen = new Set();
  const visitRules = (rules, isStyled) => {
    for (const rule of rules || []) {
      const css = rule.cssText || "";
      if (isStyled) {
        for (const m of css.matchAll(/data-styled\.g\d+\[id="([^"]+)"\](?:\s*\{\s*content:\s*"([^"]*)"\s*;?\s*\})?/g)) {
          out.push(m[1]);
          if (m[2]) for (const dyn of m[2].split(",")) if (dyn.trim()) out.push(dyn.trim());
        }
      }
      const sel = rule.selectorText || "";
      for (const m of sel.matchAll(/(?:[a-zA-Z0-9_*)\]]|::?[a-zA-Z-]+)\.(svelte-[a-z0-9]{1,8})\b/g)) {
        out.push(m[1]);
      }
      if (rule.cssRules) visitRules(rule.cssRules, isStyled);
      if (rule.styleSheet) visitSheet(rule.styleSheet);
    }
  };
  const visitSheet = (sheet) => {
    if (!sheet || seen.has(sheet)) return;
    seen.add(sheet);
    let rules;
    try {
      rules = sheet.cssRules;
    } catch {
      return;
    }
    visitRules(rules, !!sheet.ownerNode?.hasAttribute?.("data-styled"));
  };
  const visitRoot = (root) => {
    for (const sheet of root.styleSheets || []) visitSheet(sheet);
    for (const sheet of root.adoptedStyleSheets || []) visitSheet(sheet);
    for (const el of root.querySelectorAll?.("*") || []) {
      if (el.shadowRoot) visitRoot(el.shadowRoot);
    }
  };
  visitRoot(document);
  return out;
}

/** What a clickable ref's label comes from, read in the page to match `clickables` at action time. */
export function clickableIdentity() {
  const SKIP = new Set(["input", "textarea", "select", "script", "style", "noscript", "template"]);
  const textOf = (n) => {
    if (n.nodeType === 3) return n.data;
    if (n.nodeType !== 1) return "";
    const ce = n.getAttribute("contenteditable");
    if (n.getAttribute("aria-hidden") === "true" || n.hasAttribute("hidden") || (ce !== null && ce.trim().toLowerCase() !== "false")) return "";
    const tag = (n.localName || "").toLowerCase();
    if (tag === "img") return n.getAttribute("alt") || "";
    return SKIP.has(tag) ? "" : [...n.childNodes].map(textOf).join(" ");
  };
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
  const own = norm(this.getAttribute("aria-label") || this.getAttribute("title"));
  const text = norm(textOf(this)).slice(0, 500);
  const cls = norm(this.getAttribute("class"));
  return JSON.stringify([own.slice(0, 200), text, cls]);
}

export function syntheticStillVisible() {
  if (!this.isConnected || this.closest?.("[inert], [aria-hidden='true'], [hidden]")) return false;
  const style = getComputedStyle(this);
  if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) <= 0 || style.pointerEvents === "none") return false;
  const r = this.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

// In the extension's isolated world. Keep the actual attribute node so we never remove a
// replacement supplied by the site, even if it too has an empty value.
export function suppressAutofill() {
  const hint = "data-1p-ignore";
  if (globalThis.ampAutofill) return;
  const runtime = globalThis.chrome.runtime;
  const owned = new Map();
  const mark = (field) => {
    if (field.hasAttribute(hint) || !document.contains(field)) return;
    const attr = document.createAttribute(hint);
    field.setAttributeNode(attr);
    owned.set(field, attr);
  };
  const unmark = (field) => {
    const attr = owned.get(field);
    if (attr?.ownerElement === field && attr.value === "") field.removeAttributeNode(attr);
    owned.delete(field);
  };
  const fields = "input, textarea";
  const apply = () => document.querySelectorAll(fields).forEach(mark);
  const clear = () => owned.forEach((_, field) => unmark(field));
  // Mark new forms in this microtask. Even a short timer can lose to Universal Sign-In.
  const observer = new MutationObserver((records) => {
    for (const {addedNodes, removedNodes} of records) {
      for (const node of removedNodes) {
        if (node.nodeType !== 1 || document.contains(node)) continue;
        unmark(node);
        node.querySelectorAll(fields).forEach(unmark);
      }
      for (const node of addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.matches(fields)) mark(node);
        node.querySelectorAll(fields).forEach(mark);
      }
    }
  });
  let resume;
  const beforeCache = () => {
    clear();
    clearTimeout(resume);
    // Turbo schedules its clone on the next tick. Resume one tick later even without a render.
    resume = setTimeout(() => { resume = setTimeout(apply, 0); }, 0);
  };
  const onMessage = (message, sender, reply) => {
    if (message !== "restoreAutofill") return;
    restore();
    reply(true);
  };
  const restore = () => {
    observer.disconnect();
    clearInterval(timer);
    window.removeEventListener("pagehide", restore);
    clearTimeout(resume);
    document.removeEventListener("turbo:before-cache", beforeCache);
    document.removeEventListener("turbo:render", apply);
    delete globalThis.ampAutofill;
    clear();
    if (runtime.id) runtime.onMessage.removeListener(onMessage);
  };
  // Reloading the extension invalidates the isolated world without sending Stop.
  const timer = setInterval(() => { if (!runtime.id) restore(); }, 1000);
  globalThis.ampAutofill = true;
  runtime.onMessage.addListener(onMessage);
  window.addEventListener("pagehide", restore);
  // Turbo clones the current body for Back, and can render without replacing the body.
  document.addEventListener("turbo:before-cache", beforeCache);
  document.addEventListener("turbo:render", apply);
  observer.observe(document, {childList: true, subtree: true});
  apply();
}

export function focusField(select) {
  // Chrome detaches the debugger if 1Password opens its inline frame. Removing the hint
  // while the field still has focus can open it too, so wait for the field's own blur.
  const hint = "data-1p-ignore";
  const added = select && (this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement) && !this.hasAttribute(hint);
  if (added) this.setAttribute(hint, "");
  this.focus();
  if (select && typeof this.select === "function") this.select();
  else if (select && this.isContentEditable) {
    const range = document.createRange();
    range.selectNodeContents(this);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  }
  if (added) {
    const restore = () => {
      if (this.getAttribute(hint) === "") this.removeAttribute(hint);
    };
    if (this.getRootNode().activeElement === this) this.addEventListener("blur", restore, {once: true});
    else restore(); // Focus was refused or redirected.
  }
}

/** What a coordinate click would hit, for its approval prompt; `controls` is CONTROLS from hittest.js. */
export function inspectPointHit(controls) {
  for (let n = this; n; n = n.parentNode || n.host) {
    if (n.id === "__amp_handoff") return {handoff: true};
  }
  const el = this.nodeType === 1 ? this : this.parentElement;
  if (!el) return {empty: true};
  const elTag = (el.localName || "").toLowerCase();
  if (elTag === "iframe" || elTag === "frame") return {unreachableFrame: true};
  let ctrl = el;
  for (let n = el; n; n = n.parentNode || n.host) {
    if (n.matches?.(controls)) {
      ctrl = n;
      break;
    }
  }
  const SKIP = new Set(["input", "textarea", "select", "script", "style", "noscript", "template"]);
  const safeText = (n) => {
    if (n.nodeType === 3) return n.data;
    if (n.nodeType !== 1) return "";
    const ce = n.getAttribute("contenteditable");
    if (n.getAttribute("aria-hidden") === "true" || n.hasAttribute("hidden") || (ce !== null && ce.trim().toLowerCase() !== "false")) return "";
    const t = (n.localName || "").toLowerCase();
    if (t === "img") return n.getAttribute("alt") || "";
    return SKIP.has(t) ? "" : [...n.childNodes].map(safeText).join(" ");
  };
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
  const cTag = (ctrl.localName || "").toLowerCase();
  const explicitRole = norm(ctrl.getAttribute("role"));
  let role = explicitRole;
  if (!role) {
    if (cTag === "button" || cTag === "summary") role = "button";
    else if (cTag === "a" && ctrl.hasAttribute("href")) role = "link";
    else if (cTag === "select") role = "combobox";
    else if (cTag === "textarea") role = "textbox";
    else if (cTag === "input") {
      const type = (ctrl.type || "text").toLowerCase();
      role = type === "checkbox" ? "checkbox" : type === "radio" ? "radio" : ["button", "submit", "reset"].includes(type) ? "button" : "textbox";
    } else {
      const ce = ctrl.getAttribute("contenteditable");
      if (ce !== null && ce.trim().toLowerCase() !== "false") role = "textbox";
      else {
        const id = ctrl.id ? `#${ctrl.id.slice(0, 32)}` : "";
        const cls = !id && typeof ctrl.className === "string" && ctrl.className.trim()
          ? `.${ctrl.className.trim().split(/\s+/).slice(0, 2).join(".").slice(0, 40)}`
          : "";
        role = `<${cTag}${id || cls}>`;
      }
    }
  }
  let name = norm(ctrl.getAttribute("aria-label") || ctrl.getAttribute("title"));
  if (!name) {
    if (["input", "textarea", "select"].includes(cTag)) {
      if (cTag === "input" && ["button", "submit", "reset"].includes((ctrl.type || "").toLowerCase())) {
        name = norm(ctrl.value);
      } else {
        name = norm(ctrl.labels?.[0] ? safeText(ctrl.labels[0]) : "") || norm(ctrl.getAttribute("placeholder"));
      }
    } else {
      name = norm(safeText(ctrl));
    }
  }
  name = name.slice(0, 120);
  const identity = JSON.stringify([cTag, ctrl.id || "", norm(ctrl.getAttribute("class")).slice(0, 120), role, name]);
  return {role, name, identity};
}

/** Return false for a non-writable target, or the limit Chrome would truncate at. */
export function acceptsText(singleLineLength, multilineLength) {
  if (this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement) {
    if (this.matches(":disabled") || this.readOnly) return false;
    if (["checkbox", "radio", "button", "submit", "reset", "file", "image", "range", "color", "hidden"].includes(this.type)) return false;
    if (this.maxLength >= 0) {
      if (this instanceof HTMLTextAreaElement && multilineLength > this.maxLength) return this.maxLength;
      if (["text", "search", "tel", "url", "email", "password"].includes(this.type) && singleLineLength > this.maxLength) return this.maxLength;
    }
    return true;
  }
  return this.isContentEditable || !!this.editContext;
}

export function keptText(expected, end) {
  if (this instanceof HTMLTextAreaElement) return this.value === expected;
  if (!(this instanceof HTMLInputElement)) return true;
  const line = expected.slice(0, end).replace(/\n/g, " ");
  if (this.type !== "email") return this.value === line;
  const email = document.createElement("input");
  email.type = "email";
  email.multiple = this.multiple;
  email.value = line;
  if (this.value === email.value) return true;
  // Assignment trims addresses, but only live edits encode international domains.
  // Never let URL parsing drop a path, port or other part of the requested address.
  const encoded = email.value.split(",").map((address) => {
    const [local, domain, extra] = address.split("@");
    if (!local || !domain || extra !== undefined || !/\P{ASCII}/u.test(domain)) return address;
    if (!/^[\p{L}\p{M}\p{N}.\-]+$/u.test(domain)) return address;
    try {
      // A fixed suffix keeps the URL parser from treating numeric labels as IPv4.
      const host = new URL(`https://${domain}.invalid`).hostname;
      return `${local}@${host.slice(0, -".invalid".length)}`;
    } catch {
      return address;
    }
  });
  return this.value === encoded.join(",");
}

/** An editor box's text, ignoring whitespace, which editors redraw. */
export function editorText() {
  return this.textContent.replace(/\s+/g, "");
}

/** Whether a point's hit is inside an editor's box, and not on a dialog or another control in it. */
export function hitInEditor(h) {
  const OTHER = "dialog, [role='dialog'], [role='alertdialog'], [aria-modal='true'], a[href], button, input, select, [role='button'], [role='link'], [role='menu'], [role='listbox']";
  for (let n = h; n; n = n.parentNode || n.host) {
    if (n === this) return true;
    if (n.matches?.(OTHER)) return false;
  }
  return false;
}

/** A zero-sized anchor at the mouse hotspot. Keep only the latest click in this isolated world. */
export function showClick(x, y) {
  const key = Symbol.for("amp-browser-bridge.cursor");
  globalThis[key]?.remove();
  const host = document.createElement("div");
  host.inert = true;
  // Join the top layer above native dialogs without closing the page's own popovers.
  host.popover = "manual";
  host.setAttribute("data-amp-cursor", "");
  host.style.cssText = `all:initial!important;position:fixed!important;left:${x}px!important;top:${y}px!important;width:0!important;height:0!important;pointer-events:none!important`;
  const root = host.attachShadow({mode: "closed"});
  // A page can style every backdrop and disallow inline <style> elements.
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(":host::backdrop{display:none!important}");
  root.adoptedStyleSheets = [sheet];
  // Build nodes directly: pages enforcing Trusted Types reject innerHTML even in this world.
  const cursor = document.createElement("div");
  cursor.style.filter = "drop-shadow(0 1px 2px #0005)";
  const ring = document.createElement("div");
  ring.style.cssText = "position:absolute;left:-18px;top:-18px;width:32px;height:32px;border:2px solid #10b981;border-radius:50%;box-shadow:0 0 0 1px white";
  const arrow = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  arrow.style.cssText = "position:absolute;overflow:visible;width:24px;height:26px";
  const path = document.createElementNS(arrow.namespaceURI, "path");
  path.setAttribute("d", "M0 0 L5 21 L10 14 L16 23 L20 20 L14 12 L22 11 Z");
  path.style.cssText = "fill:#047857;stroke:white;stroke-width:2;stroke-linejoin:round";
  arrow.append(path);
  const label = document.createElement("span");
  label.style.cssText = "position:absolute;left:19px;top:18px;font:600 11px/18px system-ui;color:white;background:#047857;padding:0 6px;border-radius:9px";
  label.textContent = "Amp";
  cursor.append(ring, arrow, label);
  root.append(cursor);
  ring.animate([{transform: "scale(.25)"}, {transform: "scale(1.3)", opacity: 0}], {duration: 450, easing: "ease-out", fill: "forwards"});
  cursor.animate([{opacity: 1, offset: 0.6}, {opacity: 0}], 900).onfinish = () => {
    host.remove();
    if (globalThis[key] === host) delete globalThis[key];
  };
  document.documentElement.append(host);
  host.showPopover();
  globalThis[key] = host;
}

// ---- Handoff ----
// The card lives in the extension's isolated world inside a closed shadow root, and only a trusted
// click counts, so the page can neither read the card nor fake the user's answer.

export function showCard(message) {
  document.getElementById("__amp_handoff")?.remove();
  const host = document.createElement("div");
  host.id = "__amp_handoff";
  // A closed shadow root still reaches the accessibility tree; keep the card out of snapshots.
  host.setAttribute("aria-hidden", "true");
  host.style.cssText = "position:fixed;z-index:2147483647;right:16px;bottom:16px;";
  const root = host.attachShadow({mode: "closed"});
  root.innerHTML = `<div style="font:14px system-ui;background:#111827;color:#f9fafb;padding:14px 16px;border-radius:10px;box-shadow:0 8px 24px #0006;max-width:320px">
    <div style="font-weight:600;margin-bottom:6px">Amp needs you</div><div class="m" style="margin-bottom:10px"></div>
    <button style="font:inherit;background:#22c55e;border:0;border-radius:6px;padding:6px 12px;cursor:pointer">Continue</button></div>`;
  root.querySelector(".m").textContent = message;
  root.querySelector("button").addEventListener("click", (event) => {
    if (!event.isTrusted) return;
    chrome.runtime.sendMessage({action: "continue"});
    host.remove();
  });
  document.documentElement.append(host);
}

/** An <iframe>'s content size, the size of the page inside it: its client box less padding. */
export function contentSize() {
  const style = getComputedStyle(this);
  return [this.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
    this.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)];
}

/** The node's ancestors, through shadow hosts, that hold a negative tabindex. */
export function negativeTabindexAncestors() {
  const nodes = [];
  for (let n = this; n; n = n.parentNode || n.host) {
    if (n.hasAttribute?.("tabindex") && n.tabIndex < 0) nodes.push(n);
  }
  return nodes;
}

/** A checkbox's or radio button's labels; none for other elements. */
export function checkableLabels() {
  return this.type === "checkbox" || this.type === "radio" ? [...this.labels] : [];
}

/**
 * Code editors (CodeMirror 5, Monaco, Ace) take keys through an input of their own that they hide,
 * clipped to almost nothing or transparent, and draw the text over it. Returns the box around such
 * an input, the editor a person sees and clicks, or null for an ordinary field.
 */
export function editorBoxOf() {
  // Their input is a textarea, contenteditable or EditContext, never an <input>: a transparent
  // <input> is an ordinary field drawn some other way, such as one-time-code slots.
  if (this instanceof HTMLInputElement) return null;
  let {left, top, right, bottom} = this.getBoundingClientRect();
  for (let n = this.parentElement; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
    const b = n.getBoundingClientRect();
    if (b.width >= 40 && b.height >= 12) {
      const hidden = getComputedStyle(this).opacity === "0" || right - left < 4 || bottom - top < 4;
      return hidden ? n : null;
    }
    if (getComputedStyle(n).overflow !== "visible") {
      left = Math.max(left, b.left), top = Math.max(top, b.top), right = Math.min(right, b.right), bottom = Math.min(bottom, b.bottom);
    }
  }
  return null;
}
