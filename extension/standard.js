// Standard lends use only the top document's isolated world. Never escalate to the debugger,
// including when Chrome refuses injection or the page ignores synthetic input.
import {requireStandardTab} from "./amp-tabs.js";
import {withChallenge} from "./bot-check.js";
import {CONTROLS} from "./hittest.js";
import {REFS_PER_TAB} from "./identity.js";
import {requireLoadable, requireOnSite} from "./scope.js";
import {SNAPSHOT_LIMIT} from "./snapshot.js";

// Pin the injection to the checked document, not whichever page happens to be in the tab later.
async function inject({tabId, thread}, lend, tool, args, effects) {
  const frame = await chrome.webNavigation.getFrame({tabId, frameId: 0});
  if (!frame?.documentId) throw new Error("No page loaded. Take a new snapshot once the page loads.");
  requireOnSite(lend, frame.url);
  requireLoadable(new URL(frame.url));
  const target = {tabId, documentIds: [frame.documentId]};
  await requireStandardTab(lend);
  if (tool === "snapshot" || tool === "wait_for") await chrome.scripting.executeScript({target, injectImmediately: true, files: ["controls.js"]});
  if (effects) effects.sent = true;
  const [reply] = await chrome.scripting.executeScript({target, injectImmediately: true, func: standardPage,
    args: [frame.url, `${thread}:${lend.lentAt}`, tool, args, CONTROLS, SNAPSHOT_LIMIT, REFS_PER_TAB]});
  const result = reply?.result;
  if (!result) throw new Error("The page stopped responding to Standard mode. Check the page.");
  if (result.error) {
    if (effects && !result.sent) effects.sent = false;
    throw new Error(result.error);
  }
  return result;
}

export async function standardCommand(target, lend, tool, args, effects) {
  if (tool === "snapshot") return withChallenge(lend, await inject(target, lend, tool, {}), 0);
  if (tool === "wait_for") return inject(target, lend, tool, args);
  if (tool === "scroll") return inject(target, lend, tool, {dy: Number(args.delta_y)}, effects);
  if (!["describe", "click", "fill", "type", "select"].includes(tool) || !args.ref || args.x != null || args.y != null || args.submit) {
    const next = lend.opened ? "The user can enable Advanced for new background tabs in Setup and status." : "Ask the user to stop lending and choose Advanced.";
    throw new Error(`Standard mode uses page controls by ref. Screenshots, coordinate clicks, key presses and submit need Advanced. ${next}`);
  }
  const value = String((tool === "type" ? args.text : args.value) ?? "");
  return inject(target, lend, tool, {ref: args.ref, value}, tool === "describe" ? null : effects);
}

// Runs as a single task. The page cannot read the isolated world's map, and another document
// cannot resolve its refs. A fresh snapshot replaces just this thread's entries.
function standardPage(url, key, tool, args, controls, limit, maxThreads) {
  if (window !== top || location.href !== url || origin === "null" || !document.body) return {error: "The page changed. Take a new snapshot."};
  if (tool === "scroll") {
    scrollBy({top: args.dy, behavior: "instant"});
    return {scrolled: args.dy};
  }
  const store = Symbol.for("amp.standard.refs");
  if (!globalThis[store]) {
    globalThis[store] = new Map();
    addEventListener("pagehide", () => globalThis[store].clear());
  }
  const threads = globalThis[store];
  const skip = "script,style,template,noscript,iframe,object,embed,[hidden],[aria-hidden=true],[inert],#__amp_handoff";
  const fields = "input,textarea,select,[contenteditable],[role=textbox],[role=searchbox],[role=spinbutton]";
  const visible = (e) => !e.closest(skip) && e.checkVisibility({checkOpacity: true, checkVisibilityCSS: true});
  const norm = (s) => s.replace(/\s+/g, " ").trim();
  // Never use a container's innerText as a name: a row or label may contain an editor.
  function textOf(root) {
    if (!root || root.closest(fields) || root.isContentEditable) return "";
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let text = "";
    for (let n; text.length < 200 && (n = walker.nextNode());) {
      const e = n.parentElement;
      if (!e.closest(fields) && !e.isContentEditable && visible(e)) text += ` ${n.data}`;
    }
    return norm(text).slice(0, 200);
  }
  function identify(e) {
    const roles = {BUTTON: "button", A: "link", TEXTAREA: "textbox", SELECT: "combobox", TR: "row", SUMMARY: "button"};
    const input = ["checkbox", "radio"].includes(e.type) ? e.type : ["button", "submit", "reset"].includes(e.type) ? "button" : "textbox";
    const role = e.getAttribute("role") || (e.tagName === "INPUT" ? input : roles[e.tagName]) || "clickable";
    const name = norm(e.getAttribute("aria-label") || textOf(e.labels?.[0]) || textOf(e) || e.title || e.placeholder || "").slice(0, 200);
    return {role, name, type: e.type, href: e.getAttribute("href"), secret: globalThis.BridgeControls.isSecret.call(e)};
  }
  if (tool === "snapshot" || tool === "wait_for") {
    const refs = new Map(), lines = [], words = [];
    let size = 0, matched = !args.role;
    // Give each snapshot its own numbers, so an old approval cannot select a new row by index.
    let id = crypto.getRandomValues(new BigUint64Array(1))[0];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (n) => {
      if (n.nodeType === Node.ELEMENT_NODE && n.matches(skip)) return NodeFilter.FILTER_REJECT;
      if (n.parentElement.closest(fields) || n.parentElement.isContentEditable) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    });
    for (let n; size < limit && (n = walker.nextNode());) {
      let line, role = "", name;
      if (n.nodeType === Node.TEXT_NODE) {
        name = norm(n.data);
        if (!name || !visible(n.parentElement)) continue;
        line = JSON.stringify(name);
      } else {
        if (!(n instanceof HTMLElement) || !visible(n)) continue;
        const actionable = n.matches(`${controls}, tr, [role=row], [onclick], [tabindex='0']`);
        if (!actionable && !n.matches("h1,h2,h3,h4,h5,h6,[role=heading]")) continue;
        const identity = identify(n);
        name = identity.name;
        role = actionable ? identity.role : "heading";
        line = `${role} ${JSON.stringify(name)}${n.checked || n.getAttribute("aria-checked") === "true" ? " (checked)" : ""}`;
        if (actionable && tool === "snapshot") {
          const ref = `e${++id}`;
          refs.set(ref, {node: new WeakRef(n), identity: JSON.stringify(identity)});
          line = `[${ref}] ${line}`;
        }
      }
      if (role === args.role && name.toLowerCase().includes(args.name)) matched = true;
      size += line.length + 1;
      if (size <= limit) {
        lines.push(line);
        words.push(name);
      }
    }
    if (tool === "wait_for") return {url, met: url.includes(args.url) && matched && words.join(" ").toLowerCase().includes(args.text)};
    threads.delete(key);
    threads.set(key, refs);
    if (threads.size > maxThreads) threads.delete(threads.keys().next().value);
    return {url, title: document.title, outline: lines.join("\n"), truncated: size >= limit};
  }

  const {ref, value} = args;
  const saved = threads.get(key)?.get(ref);
  const e = saved?.node.deref();
  const valid = () => e?.isConnected && e.getRootNode() === document && visible(e) && JSON.stringify(identify(e)) === saved.identity;
  if (!valid()) return {error: "Unknown or changed ref. Take a new snapshot."};
  if (tool === "describe") {
    const {role, name, secret} = identify(e);
    return {url, ref, role, name, secret};
  }
  if (e.matches(":disabled,[aria-disabled=true]")) return {error: `${ref} is disabled.`};
  e.scrollIntoView({block: "nearest", inline: "nearest", behavior: "instant"});
  const r = e.getBoundingClientRect();
  const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
  // Label fallback requires inspecting event listeners, which only Advanced can do.
  if (!hit || globalThis.BridgeControls.hitMatches.call(e, hit, true, controls) !== true) return {error: `${ref} is covered. Take a new snapshot.`};
  if (tool === "click") {
    e.click();
    return {clicked: ref, synthetic: true, note: "The page may ignore synthetic clicks. Check the result before continuing."};
  }
  if (tool === "select") {
    const option = globalThis.BridgeControls.chooseOption.call(e, value);
    return option.error ? {error: `${ref} ${option.error}.`} : {selected: ref, ...option};
  }
  if (!(e instanceof HTMLTextAreaElement || (e instanceof HTMLInputElement && ["text", "search", "password", "tel", "url", "email"].includes(e.type)))) return {error: "Standard mode needs a native text field."};
  const writable = () => !e.readOnly && !e.matches(":disabled") && (e.maxLength < 0 || value.length <= e.maxLength);
  if (!writable()) return {error: "The field is read only or the text is too long."};
  e.focus();
  if (!valid() || document.activeElement !== e || !writable()) return {error: "The field changed on focus.", sent: true};
  e.value = value;
  e.dispatchEvent(new InputEvent("input", {bubbles: true, composed: true, inputType: "insertReplacementText", data: value}));
  if (!e.isConnected || e.value !== value) return {error: "The field did not retain the text.", sent: true};
  return tool === "type" ? {typed: ref, submitted: false} : {filled: ref, submitted: false};
}
