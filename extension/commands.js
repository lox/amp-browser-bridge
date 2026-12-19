// Runs one tool call on an Amp tab: the tab's policy, the per-command bookkeeping, a timeout, and
// the dispatch to each tool.
import {WEB_STORE, isWebStore, requireOnSite} from "./scope.js";
import {attach, thaw, wake} from "./cdp.js";
import {MUTATING} from "./machines.js";
import {badge, closeAmpTab, getAmpTabs, openTab, running, stillAmp, updateAmpTabs} from "./amp-tabs.js";
import {getHandoffs} from "./handoff.js";
import {snapshot} from "./snapshot.js";
import {click, describe, fill, navigate, press, screenshot, scroll, select, type, waitFor, waitForLoad} from "./input.js";
import {withChallenge} from "./bot-check.js";
import {standardCommand} from "./standard.js";

const COMMAND_TIMEOUT_MS = 60_000;

export function runCommandWithTimeout(thread, tool, args, admit) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve({error: `The extension did not answer within ${COMMAND_TIMEOUT_MS / 1000}s; the outcome is unknown.`, unknown: true});
    }, COMMAND_TIMEOUT_MS);
    runCommand(thread, tool, args, admit).then(
      (outcome) => {
        clearTimeout(timer);
        resolve(outcome);
      },
      (error) => {
        clearTimeout(timer);
        resolve({error: String(error?.message || error), unknown: true});
      },
    );
  });
}

async function runCommand(thread, tool, rawArgs, admit) {
  const args = rawArgs || {};
  // Set once input may have reached the page: a failure after that leaves the outcome unknown.
  // admit checks the machine's grant again; each tool calls it right before its first browser effect.
  const effects = {sent: false, admit: admit ?? (async () => {})};
  let tabId = null;
  try {
    if (tool === "open_tab") {
      return {result: await openTab(thread, args.url, effects)};
    }
    const policy = await policyFor(thread, args.tab, true);
    tabId = policy.tabId;
    // A reload of the extension detaches the debugger; attach again on first use. Closing needs
    // no debugger, so it works on a tab Chrome won't let it attach to, such as the Web Store.
    if (tool !== "close_tab" && policy.mode !== "standard") {
      if (policy.opened) await attach(tabId);
      await thaw(tabId);
      if (INPUT.has(tool)) await wake(tabId);
    }
    await badge();
    if (tool === "close_tab" && (await getHandoffs())[tabId]) throw new Error("The user has the tab for a handoff. Wait for browser_handoff to return.");
    if (tool === "close_tab" && !policy.opened) throw new Error(`The user lent tab ${tabId}; only they can stop lending it.`);
    // Reading tools need a grant too; tools that change the page check it again at their effect.
    await effects.admit();
    const result = tool === "close_tab" ? await closeAmpTab(tabId, effects.admit) : await execute(thread, policy, tool, args, effects);
    return {result};
  } catch (error) {
    // Chrome refuses, or detaches from, a tab once it reaches the Web Store (by a redirect, or the
    // user went there). Whatever failed, the tab is there: say so. A navigation's outcome is then
    // known; input that may have reached the page before it left stays unknown.
    // Chrome detaches as the tab commits there, before tab.url changes: wait for the load first.
    if (tabId != null && String(error?.message).includes("Detached while handling command")) await waitForLoad(tabId).catch(() => {});
    // No URL in the message: a lent tab that left its site keeps where it went to itself.
    const url = tabId != null && (await chrome.tabs.get(tabId).catch(() => null))?.url;
    if (url && isWebStore(new URL(url))) {
      return {error: `The tab is on the Chrome Web Store. ${WEB_STORE}`, unknown: tool !== "navigate" && effects.sent};
    }
    return {error: String(error?.message || error).slice(0, 1000), unknown: effects.sent};
  } finally {
    if (tabId != null) {
      // A tab the user closed, or turned Amp's tabs off for, while this ran closes now.
      const close = await updateAmpTabs((tabs) => {
        running.set(tabId, running.get(tabId) - 1);
        if (tabs[tabId]) tabs[tabId].touched = Date.now();
        return !!tabs[tabId]?.closing && !(running.get(tabId) > 0);
      });
      if (close) await closeAmpTab(tabId).catch(() => {});
      await badge();
    }
  }
}

/**
 * What a command may do to its tab, an Amp tab any thread may use: what the user's access setting
 * for it allows. The plugin also asks the user once whether each thread may read, and act.
 */
export async function policyFor(thread, tab, count = false) {
  const rec = Number.isInteger(tab) ? (await getAmpTabs())[tab] : null;
  if (!rec || !await stillAmp(rec)) throw new Error(`Tab ${tab} isn't an Amp tab. browser_status lists the tabs the user lent and the tabs Amp opened; ask the user to lend the page, or open it with browser_open_tab.`);
  const now = Date.now();
  // Under the same lock as closing, so a tab is never claimed for closing as a command starts on it.
  const usable = await updateAmpTabs((tabs) => {
    const r = tabs[tab];
    if (!r || r.closing) return null;
    r.lastUsed = {thread, at: now};
    r.touched = now;
    if (count) running.set(tab, (running.get(tab) || 0) + 1);
    return {...r};
  });
  if (!usable) throw new Error(`Tab ${tab} is closing. Open another with browser_open_tab.`);
  return {...usable, allowActions: usable.access !== "read", anyOrigin: usable.access === "any"};
}

async function execute(thread, lend, tool, args, effects) {
  // The thread rides along so snapshot and resolveRef keep its refs apart from other threads'.
  const target = {tabId: lend.tabId, thread};
  if (MUTATING.has(tool) && !lend.allowActions) {
    throw new Error("This tab is read only. Ask the user to let Amp act on it in the extension popup.");
  }
  // During a handoff the tab belongs to the user: no reading (they may be typing a 2FA code) and
  // no input, which could also land on the card's Continue button as a trusted click.
  if ((await getHandoffs())[lend.tabId]) throw new Error("The user has the tab for a handoff. Wait for browser_handoff to return, or call it again if it failed; browser_status shows whether the user continued.");
  const tab = await chrome.tabs.get(lend.tabId);
  requireOnSite(lend, tab.url);
  if (lend.mode === "standard") lend.admit = effects.admit;
  if (tool === "scroll" && !(Math.abs(Number(args.delta_y)) <= 10_000)) throw new Error("delta_y must be between -10000 and 10000.");
  if (lend.mode === "standard" && tool !== "navigate" && tool !== "wait_for") return standardCommand(target, lend, tool, args, effects);
  switch (tool) {
    case "snapshot": return withChallenge(lend, await snapshot(target, lend, tab), 0);
    case "describe": return describe(target, lend, tab, args.ref, args.x, args.y);
    case "screenshot": return screenshot(target, lend);
    case "scroll": return scroll(target, Number(args.delta_y), effects);
    case "wait_for": return waitFor(target, lend, args);
    case "click": return click(target, lend, args.ref, args.x, args.y, args.token, effects);
    case "type": return type(target, lend, args.ref, String(args.text ?? ""), args.submit === true, effects);
    case "fill": return fill(target, lend, args.ref, String(args.value ?? ""), args.submit === true, args.secret === true, effects);
    case "press": return press(target, lend, args.ref, args.key, args.doc, args.url, args.focused, effects);
    case "select": return select(target, lend, args.ref, String(args.value ?? ""), effects);
    case "navigate": return navigate(target, lend, args.url, effects);
    default: throw new Error(`Unknown tool: ${tool}`);
  }
}

/** Tools that send mouse or key input, which Chrome drops in a tab it has never shown. */
const INPUT = new Set(["click", "type", "fill", "press", "select"]);
