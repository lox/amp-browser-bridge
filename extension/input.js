// The tools themselves: describe, click, type, fill, press, select, wait_for, navigate, scroll and
// screenshot.
import {sleep} from "./store.js";
import {WEB_STORE, isWebStore, onLentSite} from "./scope.js";
import {acceptsText, editorText, hasFocus, isSecret} from "./page.js";
import {cdp, frameTargets, isolated, thaw, world} from "./cdp.js";
import {documentID, focusedState, resolveRef} from "./identity.js";
import {walkTree} from "./snapshot.js";
import {pointState, uncovered} from "./hittest.js";
import {CHALLENGE_WAIT_MS, withChallenge} from "./bot-check.js";

const WAIT_LIMIT_MS = 20_000;
// A navigation waits this long for the page to load, then this long for a bot check that clears by
// itself, which keeps the whole command well inside the reflector's timeouts.
const LOAD_WAIT_MS = 10_000;

export async function describe(target, lend, tab, ref, x, y) {
  if (ref != null && (x != null || y != null)) {
    throw new Error("Pass either ref (from browser_snapshot) or finite x and y viewport coordinates (from browser_screenshot), not both.");
  }
  if (x != null || y != null) {
    return pointState(target, lend, tab, x, y, true);
  }
  // Without a ref or coordinates (a key pressed on whatever has focus) the focused frame and element
  // are what get approved, so press can refuse if focus, the frame, or the page changes meanwhile.
  if (!ref) return focusedState(target, lend);
  const entry = await resolveRef(target, lend, ref);
  // In a frame, its address: the user approves an action on the site it goes to.
  return {ref, role: entry.label === undefined ? (entry.shownRole || entry.role) : "clickable", name: entry.label ?? entry.name, url: entry.frame?.url ?? tab.url, secret: await isolated(entry.at, entry.backendNodeId, isSecret)};
}

export async function click(target, lend, ref, rawX, rawY, token, effects) {
  const hasRef = ref != null;
  const hasXY = rawX != null || rawY != null;
  if (hasRef === hasXY) {
    throw new Error("Pass either ref (from browser_snapshot) or finite x and y viewport coordinates (from browser_screenshot), not both.");
  }
  let x, y, cross = false;
  if (hasXY) {
    const tab = await chrome.tabs.get(lend.tabId);
    const now = await pointState(target, lend, tab, rawX, rawY, false);
    if (token != null && now.token !== token) {
      throw new Error("The element or scroll position at those coordinates changed since the click was approved, so nothing was clicked. Take a new screenshot.");
    }
    x = now.x;
    y = now.y;
    cross = now.cross;
  } else {
    const {backendNodeId, at} = await resolveRef(target, lend, ref);
    // The point is the tab's own, so the mouse goes to the tab, which hands it to the frame.
    ({x, y} = await uncovered(at, backendNodeId, ref, true));
    cross = !!at.cross;
  }
  // Chrome sends input to a frame in another process by where it was last drawn: after a scroll,
  // wait for the page to draw again, or the input lands on the page around the frame. A tab in
  // the background never draws, so not forever.
  if (cross) {
    await cdp(target, "Runtime.evaluate", {contextId: await world(target), awaitPromise: true,
      expression: "new Promise((done) => { requestAnimationFrame(() => requestAnimationFrame(done)); setTimeout(done, 100); })"});
  }
  await effects.admit();
  effects.sent = true;
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
    await cdp(target, "Input.dispatchMouseEvent", {type, x, y, button: type === "mouseMoved" ? "none" : "left", clickCount: 1});
  }
  return hasXY ? {clicked_at: {x: Math.round(x), y: Math.round(y)}} : {clicked: ref};
}

/**
 * Code editors (CodeMirror 5, Monaco, Ace) take keys through an input of their own that they hide,
 * clipped to almost nothing or transparent, and draw the text over it. Returns the box around such
 * an input, the editor a person sees and clicks, or 0 for an ordinary field.
 */
async function editorBox(target, backendNodeId) {
  const objectGroup = `editor:${crypto.randomUUID()}`;
  try {
    const {object} = await cdp(target, "DOM.resolveNode", {backendNodeId, executionContextId: await world(target), objectGroup});
    const {result} = await cdp(target, "Runtime.callFunctionOn", {objectId: object.objectId, objectGroup, functionDeclaration: function () {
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
    }.toString()});
    if (!result.objectId) return 0;
    return (await cdp(target, "DOM.describeNode", {objectId: result.objectId})).node.backendNodeId;
  } finally {
    await cdp(target, "Runtime.releaseObjectGroup", {objectGroup}).catch(() => {});
  }
}

/** Replaces a field's contents; browser_type and browser_fill differ only in what they report. */
async function replaceText(target, lend, ref, text, effects) {
  const {backendNodeId, at} = await resolveRef(target, lend, ref);
  // A code editor's hidden input sits under the text the editor draws: then the editor must be on
  // top, which also refuses a dialog over it or inside it.
  const box = await editorBox(at, backendNodeId);
  await uncovered(at, box || backendNodeId, ref, false, !!box);
  const before = box && await isolated(at, box, editorText);
  if (!await isolated(at, backendNodeId, acceptsText)) {
    throw new Error(`${ref} doesn't take typing (it is read only, disabled or not a text field), so nothing was typed. Take a new snapshot and use its textbox.`);
  }
  // Focus and select in an isolated world, without bringing the tab to the front, and check that
  // the field really has focus: the page can't redirect it there, but its own handlers could.
  // focus() runs the page's own handlers, so from here a failure leaves the outcome unknown.
  await effects.admit();
  effects.sent = true;
  const focused = await isolated(at, backendNodeId, function () {
    this.focus();
    if (typeof this.select === "function") this.select();
    else if (this.isContentEditable) {
      const range = document.createRange();
      range.selectNodeContents(this);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    }
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return active === this;
  });
  if (!focused) throw new Error(`${ref} did not take focus. Take a new snapshot.`);
  // The editor holds its text itself, so selecting its input selects nothing: select all as a
  // person does, with the keys the editor's own keymap reads on this platform.
  if (box) {
    const mac = (await chrome.runtime.getPlatformInfo()).os === "mac";
    await sendKey(target, {key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: mac ? MODIFIERS.Meta : MODIFIERS.Control, commands: ["selectAll"]});
    if (!await isolated(at, backendNodeId, hasFocus)) throw new Error(`Focus moved away from ${ref} before typing; check the page.`);
  }
  // Editors indent typed lines and close brackets as they go, but take pasted text as it is: so
  // paste into one, and type only if nothing on the page handled the paste. Clearing one is Delete.
  if (box && !text) await sendKey(target, parseKey("Delete"));
  const pasted = box && (!text || await isolated(at, backendNodeId, function (text) {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", text);
    return !this.dispatchEvent(new ClipboardEvent("paste", {clipboardData, bubbles: true, cancelable: true, composed: true}));
  }, {value: text}));
  if (!pasted) {
    // The page could move focus in a paste handler without taking the paste.
    if (box && !await isolated(at, backendNodeId, hasFocus)) throw new Error(`Focus moved away from ${ref} before typing; check the page.`);
    await cdp(target, "Input.insertText", {text});
  }
  // The page could still move focus between the check and the insert; then the outcome is unknown.
  if (!await isolated(at, backendNodeId, hasFocus)) throw new Error(`Focus moved away from ${ref} while typing; check where the text went.`);
  // An editor can drop input it doesn't understand: say so rather than report success. Its text
  // must change and end with the new last line. Some draw on the next frame.
  if (box) {
    // It may already have held the text, which then shows unchanged.
    const last = text.split("\n").map((l) => l.replace(/\s+/g, "")).filter(Boolean).at(-1)?.slice(-40) ?? "";
    const held = text.replace(/\s+/g, "") ? before.includes(text.replace(/\s+/g, "")) : !before;
    let shown = false;
    for (let i = 0; i < 15 && !shown; i++) {
      if (i) await sleep(100);
      const now = await isolated(at, box, editorText);
      shown = (now !== before || held) && now.includes(last);
    }
    if (!shown) throw new Error(`The editor at ${ref} doesn't show the new text; it may have ignored it. Take a screenshot to check.`);
  }
  return {backendNodeId, at};
}

/** Presses Enter to submit, only while the field just typed into still has focus. */
async function submitFrom(target, at, backendNodeId, ref) {
  if (!await isolated(at, backendNodeId, hasFocus)) throw new Error(`Focus moved away from ${ref} after typing, so Enter wasn't pressed; check the page.`);
  await sendKey(target, parseKey("Enter"));
}

export async function type(target, lend, ref, text, submit, effects) {
  const {backendNodeId, at} = await replaceText(target, lend, ref, text, effects);
  if (submit) await submitFrom(target, at, backendNodeId, ref);
  return {typed: ref, submitted: submit};
}

export async function fill(target, lend, ref, value, submit, approvedSecret, effects) {
  // Checked before the value goes in too, so a page that turns a password field into a text field
  // as you type can't make the result show it.
  // approvedSecret: the approval prompt hid the value, so the result does too, even if the user
  // has since shown the password.
  const resolved = approvedSecret || await resolveRef(target, lend, ref);
  const before = approvedSecret || await isolated(resolved.at, resolved.backendNodeId, isSecret);
  const {backendNodeId, at} = await replaceText(target, lend, ref, value, effects);
  const secret = before || await isolated(at, backendNodeId, isSecret);
  // Enter last: a submit can navigate, and then the field is gone.
  if (submit) await submitFrom(target, at, backendNodeId, ref);
  return {filled: ref, value: secret ? `(hidden: ${[...value].length} characters)` : value.slice(0, 80), submitted: submit};
}

const NAMED_KEYS = {
  Enter: [13, "\r"], Tab: [9], Escape: [27], Backspace: [8], Delete: [46], Space: [32, " "],
  ArrowUp: [38], ArrowDown: [40], ArrowLeft: [37], ArrowRight: [39], Home: [36], End: [35], PageUp: [33], PageDown: [34],
};
const MODIFIERS = {Alt: 1, Control: 2, Meta: 4, Shift: 8};

/** "Enter", "Shift+Tab", "Control+a" or "x" as CDP key event fields. */
function parseKey(raw) {
  const parts = String(raw ?? "").split("+");
  let key = parts.pop();
  if (key === "" && parts.at(-1) === "") key = parts.pop() + "+";
  if (key === " ") key = "Space";
  let modifiers = 0;
  for (const m of parts) {
    if (!MODIFIERS[m]) throw new Error(`Unknown modifier ${m}. Use Shift, Control, Alt or Meta.`);
    modifiers |= MODIFIERS[m];
  }
  let event;
  if (NAMED_KEYS[key]) {
    const [code, text] = NAMED_KEYS[key];
    event = {key: key === "Space" ? " " : key, code: key, windowsVirtualKeyCode: code, text};
  } else if ([...key].length === 1 && key > " ") {
    const upper = key.toUpperCase();
    // One ASCII letter: ß upper-cases to "SS", which is two keys, not one.
    const letter = /^[A-Z]$/.test(upper);
    const digit = /^[0-9]$/.test(key);
    if (modifiers & MODIFIERS.Shift && !letter) throw new Error(`Shift+${key} depends on the keyboard layout. Pass the character it should type instead, such as ! for Shift+1.`);
    const code = letter ? `Key${upper}` : digit ? `Digit${key}` : "";
    const shown = modifiers & MODIFIERS.Shift ? upper : key;
    event = {key: shown, code, windowsVirtualKeyCode: letter || digit ? upper.charCodeAt(0) : 0, text: shown};
  } else {
    throw new Error(`Unknown key ${JSON.stringify(String(raw ?? ""))}. Use a name such as Enter, Escape, Tab, Backspace, ArrowDown or PageDown, or one character, optionally after Shift+, Control+, Alt+ or Meta+.`);
  }
  // Shortcuts send no text: Control+a selects, it doesn't type an "a".
  if (modifiers & (MODIFIERS.Alt | MODIFIERS.Control | MODIFIERS.Meta)) delete event.text;
  return {...event, modifiers};
}

async function sendKey(target, event) {
  await cdp(target, "Input.dispatchKeyEvent", {...event, type: event.text ? "keyDown" : "rawKeyDown"});
  const {text, ...up} = event;
  await cdp(target, "Input.dispatchKeyEvent", {...up, type: "keyUp"});
}

export async function press(target, lend, ref, key, doc, url, focused, effects) {
  const event = parseKey(key);
  if (!ref) {
    // Re-check the focused frame and element: a dialog or cross-site frame may have taken focus
    // while the user decided, and sandboxed frames have no site to approve.
    const now = await focusedState(target, lend);
    if (doc != null && (now.doc !== doc || now.url !== url || now.focused !== focused)) {
      throw new Error("The page changed since this key press was approved, so no key was pressed. Take a new snapshot.");
    }
  }
  if (ref) {
    const {backendNodeId, at} = await resolveRef(target, lend, ref);
    await uncovered(at, backendNodeId, ref);
    // focus() runs the page's own handlers, so from here a failure leaves the outcome unknown.
    await effects.admit();
    effects.sent = true;
    if (!await isolated(at, backendNodeId, function () {
      this.focus();
      let active = document.activeElement;
      while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
      return active === this;
    })) throw new Error(`${ref} did not take focus, so no key was pressed. Take a new snapshot.`);
  }
  await effects.admit();
  effects.sent = true;
  await sendKey(target, event);
  return {pressed: key, ...(ref ? {ref} : {})};
}

export async function select(target, lend, ref, value, effects) {
  const {backendNodeId, at} = await resolveRef(target, lend, ref);
  await uncovered(at, backendNodeId, ref);
  // Matched, checked and changed in one step in the page, so it can't disable the option in between.
  // Set as a person would pick it: the page hears input and change, and like a plain click only this
  // option stays selected, in a multi-select too.
  await effects.admit();
  effects.sent = true;
  const found = await isolated(at, backendNodeId, function (wanted) {
    if (!(this instanceof HTMLSelectElement)) return {error: "is not a <select>. For a custom dropdown, click it, then click the option"};
    if (this.disabled) return {error: "is disabled"};
    const norm = (s) => s.replace(/\s+/g, " ").trim();
    const options = [...this.options];
    const option = options.find((o) => o.value === wanted) || options.find((o) => norm(o.label) === norm(wanted)) ||
      options.find((o) => norm(o.label).toLowerCase() === norm(wanted).toLowerCase());
    if (!option) return {error: `has no option ${JSON.stringify(wanted)}. Its options: ${options.slice(0, 50).map((o) => JSON.stringify(norm(o.label))).join(", ")}`};
    if (option.disabled || option.parentElement?.disabled) return {error: `has option ${JSON.stringify(norm(option.label))} disabled`};
    this.selectedIndex = option.index;
    this.dispatchEvent(new Event("input", {bubbles: true, composed: true}));
    this.dispatchEvent(new Event("change", {bubbles: true}));
    return {value: option.value, label: norm(option.label)};
  }, {value});
  if (found.error) {
    // Refused before anything changed.
    effects.sent = false;
    throw new Error(`${ref} ${found.error}.`);
  }
  return {selected: ref, value: found.value, label: found.label};
}

/** Waits until every given condition holds: text on the page, a URL substring, an element by role and name. */
export async function waitFor(target, lend, args) {
  const norm = (s) => String(s).replace(/\s+/g, " ").trim().toLowerCase();
  const text = args.text == null ? "" : norm(args.text);
  const url = args.url == null ? "" : String(args.url);
  const role = args.role == null ? "" : String(args.role);
  const name = args.name == null ? "" : norm(args.name);
  if (!text && !url && !role) throw new Error("wait_for needs text, url or role.");
  if (name && !role) throw new Error("name needs a role, such as button or heading.");
  const limit = Math.min(Math.max(Number(args.timeout_ms ?? 10_000) || 0, 0), WAIT_LIMIT_MS);
  const started = Date.now();
  const wanted = [text && `text ${JSON.stringify(args.text)}`, url && `a URL containing ${JSON.stringify(url)}`, role && `${role}${name ? ` ${JSON.stringify(args.name)}` : ""}`].filter(Boolean).join(" and ");
  for (;;) {
    // Chrome may freeze the tab again while it waits, and a frozen page never changes.
    await thaw(target.tabId);
    // Refuses once the tab leaves the lent site, like every other read.
    const doc = await documentID(target, lend);
    const current = (await chrome.tabs.get(target.tabId)).url || "";
    let met = !url || current.includes(url);
    if (met && (text || role)) {
      // Read the page as a snapshot does, so a wait never finds what's typed in a field.
      // In its frames too, as a snapshot shows them, but not ads.
      const frames = [target, ...[...(await frameTargets(target).catch(() => new Map())).values()].filter((f) => !f.ad)];
      let seen = "";
      let found = !role;
      for (const frame of frames) {
        const {nodes} = await cdp(frame, "Accessibility.getFullAXTree", frame.frameId ? {frameId: frame.frameId} : {}).catch(() => ({nodes: []}));
        walkTree(nodes, (node, r, n) => {
          if (text) seen += ` ${n.toLowerCase()}`;
          if (!found && r === role && (!name || n.toLowerCase().includes(name))) found = true;
        });
      }
      met = found && (!text || seen.replace(/\s+/g, " ").includes(text));
    }
    // Every condition must hold on one document: if the page moved during the read, read again.
    if (met && (await documentID(target, lend) !== doc || ((await chrome.tabs.get(target.tabId)).url || "") !== current)) met = false;
    const waited = Date.now() - started;
    if (met) return {matched: wanted, waited_ms: waited, url: current};
    if (waited >= limit) throw new Error(`Timed out after ${Math.round(limit / 1000)}s waiting for ${wanted}. The tab is at ${current}.`);
    await new Promise((resolve) => setTimeout(resolve, Math.min(250, limit - waited)));
  }
}

export async function navigate(target, lend, raw, effects) {
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Only HTTP(S) URLs.");
  if (isWebStore(url)) throw new Error(WEB_STORE);
  if (!onLentSite(lend, url.href)) throw new Error(`This tab is limited to ${lend.site}. Ask the user to allow any site in the extension popup.`);
  await effects.admit();
  effects.sent = true;
  const result = await cdp(target, "Page.navigate", {url: url.toString()});
  // A download ends the navigation with net::ERR_ABORTED, but it went ahead; the tab stays where it was.
  if (result.isDownload) {
    const tab = await chrome.tabs.get(target.tabId);
    return {download: url.toString(), url: tab.url, title: tab.title};
  }
  if (result.errorText) throw new Error(result.errorText);
  await waitForLoad(target.tabId);
  const tab = await chrome.tabs.get(target.tabId);
  // A redirect into the Web Store: run() reports where the tab is.
  if (tab.url && isWebStore(new URL(tab.url))) throw new Error(WEB_STORE);
  return withChallenge(lend, {url: tab.url, title: tab.title}, CHALLENGE_WAIT_MS);
}

/** Waits until the tab has loaded, or LOAD_WAIT_MS has passed; a slow page is not an error. */
export async function waitForLoad(tabId) {
  for (const started = Date.now(); Date.now() - started < LOAD_WAIT_MS; await sleep(250)) {
    if ((await chrome.tabs.get(tabId)).status === "complete") return;
  }
}

export async function scroll(target, dy, effects) {
  if (!Number.isFinite(dy) || Math.abs(dy) > 10_000) throw new Error("delta_y must be between -10000 and 10000.");
  await effects.admit();
  effects.sent = true;
  // Instant, or on a page with scroll-behavior: smooth the scroll has barely started when this returns.
  await cdp(target, "Runtime.evaluate", {expression: `window.scrollBy({top: ${dy}, behavior: "instant"})`});
  return {scrolled: dy};
}

export async function screenshot(target, lend) {
  const doc = await documentID(target, lend);
  const {cssVisualViewport: view} = await cdp(target, "Page.getLayoutMetrics");
  const {data} = await cdp(target, "Page.captureScreenshot", {format: "jpeg", quality: 70});
  if (await documentID(target, lend) !== doc) throw new Error("The page navigated during the screenshot. Try again.");
  return {mime_type: "image/jpeg", data, width: Math.round(view.clientWidth), height: Math.round(view.clientHeight)};
}
