// Handoffs: the card that hands a tab to the user, and waiting until they click Continue.
import {session, withStateLock} from "./store.js";
import {showCard} from "./page.js";
import {thaw} from "./cdp.js";
import {policyFor} from "./commands.js";
import {badge, running, syncAutofill, tabInfo, updateAmpTabs} from "./amp-tabs.js";

const LONG_POLL_MAX_MS = 25_000;
const HANDOFF_HISTORY_TTL_MS = 10 * 60_000;
/** In-memory waiters for active long-polls (`GET /handoff/:id?wait=…`). */
const handoffWaiters = new Map();
/** Waiting handoffs, at most one per tab: {[tabId]: {id, thread, tabId, message, started}}. */
export const getHandoffs = async () => (await session.get("handoffs")) ?? {};

export async function injectCard(tabId) {
  const handoff = (await getHandoffs())[tabId];
  if (!handoff) return;
  if (handoff.mode === "standard") {
    if ((await chrome.tabs.get(tabId)).frozen) return;
  } else {
    await thaw(handoff.tabId).catch(() => {});
    await syncAutofill(tabId);
  }
  await chrome.scripting.executeScript({target: {tabId: handoff.tabId}, world: "ISOLATED", func: showCard, args: [handoff.message]}).catch(() => {});
}

async function removeCard(tabId) {
  await chrome.scripting.executeScript({target: {tabId}, world: "ISOLATED", func: () => document.getElementById("__amp_handoff")?.remove()}).catch(() => {});
}

const randomHex8 = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");

/** Shows the card on an Amp tab, and opens its group so the user finds it. */
export function beginHandoff(thread, message, tab, owner) {
  return withStateLock(async () => {
    let policy;
    try {
      policy = await policyFor(thread, tab);
    } catch (error) {
      return {error: `Nowhere to show the handoff: ${error.message}`};
    }
    const tabId = policy.tabId;
    const handoffs = await getHandoffs();
    const active = handoffs[tabId];
    if (active) {
      if (active.thread === thread && active.owner === owner) return {result: {handoff_id: active.id, resumed: true, message: active.message}};
      return {error: "A handoff is already waiting for the user on this tab."};
    }
    if (running.get(tabId) > 0) return {error: "Wait for the running browser command to finish before handing off."};
    const id = randomHex8();
    const started = Date.now();
    handoffs[tabId] = {id, thread, owner, tabId, message, started, mode: policy.mode};
    const latest = (await session.get("latestHandoff")) || {};
    latest[`${owner} ${thread}`] = {id, message, started};
    await chrome.storage.session.set({handoffs, latestHandoff: latest});
    chrome.alarms.create(`handoff-timeout:${id}`, {delayInMinutes: 30});
    const groupId = (await chrome.tabs.get(tabId).catch(() => null))?.groupId;
    if (groupId >= 0) await chrome.tabGroups.update(groupId, {collapsed: false}).catch(() => {});
    await injectCard(tabId);
    await badge();
    return {result: {handoff_id: id}};
  });
}

export function finishHandoff(id, outcome) {
  return withStateLock(async () => {
    const handoffs = await getHandoffs();
    const active = Object.values(handoffs).find((h) => h.id === id);
    if (!active) return;
    delete handoffs[active.tabId];
    const ended = Date.now();
    const history = (await session.get("handoffHistory")) || {};
    for (const [oldId, h] of Object.entries(history)) {
      if (ended - (h.ended || 0) > HANDOFF_HISTORY_TTL_MS) delete history[oldId];
    }
    history[active.id] = {id: active.id, thread: active.thread, owner: active.owner, tabId: active.tabId, ended, outcome};
    const latest = (await session.get("latestHandoff")) || {};
    latest[`${active.owner} ${active.thread}`] = {id: active.id, message: active.message, started: active.started, ended, outcome};
    // Single atomic update so no concurrent poll can see the handoff gone before `handoffHistory` is written.
    await chrome.storage.session.set({handoffs, handoffHistory: history, latestHandoff: latest});
    if (active.mode === "advanced") await syncAutofill(active.tabId);
    await chrome.alarms.clear(`handoff-timeout:${active.id}`).catch(() => {});
    await removeCard(active.tabId);
    await badge();
    const waiters = handoffWaiters.get(active.id);
    if (waiters) {
      handoffWaiters.delete(active.id);
      for (const w of waiters) w(outcome);
    }
  });
}

export async function waitHandoff(id, waitMs) {
  const {handoffs, handoffHistory: history} = await chrome.storage.session.get(["handoffs", "handoffHistory"]);
  if (history?.[id]?.outcome) return history[id].outcome;
  if (!Object.values(handoffs ?? {}).some((h) => h.id === id)) return {error: "Unknown handoff."};
  const limit = Math.min(Math.max(waitMs || 0, 0), LONG_POLL_MAX_MS);
  if (limit === 0) return {result: {waiting: true}};

  return new Promise((resolve) => {
    let settled = false;
    const done = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      handoffWaiters.get(id)?.delete(done);
      resolve(outcome);
    };
    const timer = setTimeout(() => done({result: {waiting: true}}), limit);
    let set = handoffWaiters.get(id);
    if (!set) {
      set = new Set();
      handoffWaiters.set(id, set);
    }
    set.add(done);
    // Re-check after registering so a Continue click during the read above cannot slip past.
    session.get("handoffHistory").then((h) => {
      if (h?.[id]?.outcome) done(h[id].outcome);
    });
  });
}

export async function continueHandoff(tabId) {
  const handoff = (await getHandoffs())[tabId];
  if (!handoff) return;
  // The user may have had the tab for longer than the idle limit; give the thread a fresh window.
  const rec = await updateAmpTabs((tabs) => {
    if (tabs[tabId]) tabs[tabId].touched = Date.now();
    return tabs[tabId] && {...tabs[tabId]};
  });
  await finishHandoff(handoff.id, {result: {continued: true, tab: rec ? await tabInfo(rec) : null}});
}
