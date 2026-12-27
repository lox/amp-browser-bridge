// Lets Amp threads use Chrome tabs through a blind end-to-end encrypted reflector (relay/server.ts):
// tabs the user lends and, if the user allows it, background tabs Amp opens. Both are Amp tabs, in
// the window's green Amp group, and any thread may use any of them. Chrome generates a
// 256-bit root key on install and a fresh non-extractable P-256 ECDH keypair on every WebSocket
// connection, so the reflector sees only ciphertext and past sessions have forward secrecy.
// Everything that must survive a service worker restart lives in chrome.storage.session: each Amp
// tab with its access, each thread's latest snapshot refs on each tab and each tab's waiting
// handoff. A reload of the extension ends every Amp tab.
import "./crypto.js";
import {session} from "./store.js";
import {isWebStore, onLentSite} from "./scope.js";
import {frameSessions} from "./cdp.js";
import {allowMachine, denyMachine, getMachines, liveRequests, revokeMachine, setMachineAccess} from "./machines.js";
import {connect, ensureConfig, focusOrOpenSetup, lastError, ready, reconnect, setRelay, socket} from "./transport.js";
import {badge, childLeftSite, clearStaleGroups, closeIdleTabs, endTab, getAmpTabs, isAmpGroup, lend, lendChild, lendingParent, liveAmpTabs, looksAmp, openingMode, pending, setAccess, setOpeningAllowed, showTab, stop, syncAutofill} from "./amp-tabs.js";
import {continueHandoff, finishHandoff, getHandoffs, injectCard} from "./handoff.js";

// Creating an alarm again restarts its timer, and the worker starts often; create it once.
chrome.alarms.get("close-idle-agent-tabs").then((alarm) => alarm || chrome.alarms.create("close-idle-agent-tabs", {periodInMinutes: 1}));
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === "close-idle-agent-tabs") {
    closeIdleTabs();
    // A pairing request expiring clears PAIR.
    badge();
    if (!socket && !(await session.get("displaced"))) connect();
  } else if (alarm.name.startsWith("handoff-timeout:")) {
    finishHandoff(alarm.name.slice("handoff-timeout:".length), {error: "The user did not click Continue within 30 minutes."});
  }
});
self.addEventListener("online", async () => {
  if (!socket && !(await session.get("displaced"))) connect();
});

chrome.debugger.onDetach.addListener(async ({tabId}, reason) => {
  // Its frames' sessions went with it.
  frameSessions.delete(tabId);
  const rec = (await getAmpTabs())[tabId];
  // A lent tab is attached once, so any detach ends it. A tab Amp opened attaches again on its next
  // command, unless the user clicked Cancel on Chrome's "started debugging" bar.
  if (rec && rec.mode !== "standard" && (!rec.opened || reason === "canceled_by_user")) await endTab(tabId, {reason: "Chrome stopped Amp's access to the tab.", detachReason: reason});
});
// A renamed or recoloured Amp group is the user's, and so are its tabs.
chrome.tabGroups.onUpdated.addListener(async (group) => {
  // The event may be from before the extension named a group it just made, so read it again.
  if (looksAmp(group) || looksAmp(await chrome.tabGroups.get(group.id).catch(() => null))) return;
  for (const rec of Object.values(await getAmpTabs())) {
    if (rec.groupId === group.id && !pending.has(rec.tabId)) await endTab(rec.tabId, {ungroup: false, reason: "The user took the tab back."});
  }
});
// Unlike openerTabId this also identifies noopener links. Follow only the first main-frame
// navigation, checking the destination after any redirects. Losing a pending event lends nothing.
const children = new Map();
chrome.webNavigation.onCreatedNavigationTarget.addListener((event) => {
  children.set(event.tabId, lendingParent(event).catch(() => null));
});
function finishChild({tabId, frameId, url, error}) {
  if (frameId !== 0 || !children.has(tabId)) return;
  const parent = children.get(tabId);
  children.delete(tabId);
  parent.then((rec) => lendChild(tabId, error ? null : rec, url)).catch(() => {});
}
chrome.webNavigation.onCommitted.addListener(finishChild);
chrome.webNavigation.onCommitted.addListener(async ({tabId, frameId}) => {
  if (frameId === 0 && (await getAmpTabs())[tabId]?.mode === "advanced") await syncAutofill(tabId);
});
chrome.webNavigation.onErrorOccurred.addListener(finishChild);
chrome.tabs.onRemoved.addListener(async (tabId) => {
  children.delete(tabId);
  if ((await getAmpTabs())[tabId]) await endTab(tabId, {ungroup: false, reason: "The tab was closed or taken back by the user."});
});
chrome.tabs.onUpdated.addListener(async (tabId, change) => {
  if (change.status === "complete" && (await getHandoffs())[tabId]) await injectCard(tabId);
  if (change.url) {
    const rec = (await getAmpTabs())[tabId];
    if (childLeftSite(rec, change.url) || (rec?.mode === "standard" && !rec.opened && isWebStore(new URL(change.url)))) return endTab(tabId);
  }
  if (!("groupId" in change) || pending.has(tabId)) return;
  const rec = (await getAmpTabs())[tabId];
  // Dragged out of the Amp group: the tab is the user's at once, even mid-command.
  if (rec) {
    // Checked against the tab as it is now, since this event may predate the lend that grouped it.
    const now = await chrome.tabs.get(tabId).catch(() => null);
    if (rec.groupId != null && now && now.groupId !== rec.groupId) await endTab(tabId, {ungroup: false, reason: "The user took the tab back."});
  } else if (change.groupId >= 0) {
    // Dragged into it: the user lends the tab, if it is still there and the group is the Amp group.
    const now = await chrome.tabs.get(tabId).catch(() => null);
    if (now?.groupId === change.groupId && (await isAmpGroup(change.groupId))) await lend(tabId, {adopt: change.groupId}).catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  (async () => {
    if (message.action === "continue") {
      // From the card on the tab that shows it, or a Continue button in the popup, which names the tab.
      await continueHandoff(sender.tab ? sender.tab.id : Number(message.tabId));
      return {};
    }
    // Everything else comes only from the extension's own pages (the popup and setup.html), never
    // from the card's isolated world on the lent tab.
    if (sender.tab && !sender.url?.startsWith(chrome.runtime.getURL(""))) return {};
    if (message.action === "address") {
      const cfg = await ensureConfig();
      return {address: BridgeCrypto.formatAddress(cfg.addr, cfg.identity, cfg.relay)};
    }
    if (message.action === "orbsKey") {
      const cfg = await ensureConfig();
      const {orbs} = await getMachines();
      return {orbsKey: BridgeCrypto.formatOrbsKey(cfg.addr, cfg.identity, cfg.relay, orbs.key)};
    }
    // The old shared key, only while this browser still accepts it.
    if (message.action === "setupKey") {
      const cfg = await ensureConfig();
      if (!(await getMachines()).legacy) throw new Error("This browser no longer accepts the old shared setup key.");
      return {setupKey: BridgeCrypto.formatKey(cfg.secret, cfg.relay)};
    }
    if (message.action === "allowMachine") await allowMachine(String(message.id), message.access);
    if (message.action === "denyMachine") await denyMachine(String(message.id));
    if (message.action === "revokeMachine") await revokeMachine(String(message.id));
    if (message.action === "machineAccess") await setMachineAccess(String(message.id), message.access);
    if (message.action === "setRelay") {
      await setRelay(message.relay);
      return {};
    }
    if (message.action === "reconnect") {
      await reconnect();
      return {};
    }
    if (message.action === "lend") await lend(message.tabId, {keep: !!message.keep, mode: message.mode});
    if (message.action === "stop") await stop(Number(message.tabId));
    if (message.action === "access") await setAccess(Number(message.tabId), message.access);
    if (message.action === "openTabs") await setOpeningAllowed(!!message.enabled, message.advanced === true);
    if (message.action === "showTab") await showTab(message.tabId);
    return {};
  })().then(
    async (extra) => reply({ok: true, ...(await state()), ...(extra || {})}),
    async (error) => reply({ok: false, error: String(error.message || error), ...(await state())}),
  );
  return true;
});

async function state() {
  const cfg = await ensureConfig();
  const now = Date.now();
  const tabs = (await liveAmpTabs()).map(({rec, info}) => ({tabId: rec.tabId, mode: rec.mode, title: info.title, url: info.url, site: rec.site, access: rec.access, opened: !!rec.opened, lastUsedBy: info.last_used_by, onSite: onLentSite({...rec, anyOrigin: rec.access === "any"}, info.url)}));
  return {
    connected: ready,
    relay: cfg.relay,
    defaultRelay: BridgeCrypto.DEFAULT_RELAY,
    everUsed: cfg.everUsed,
    bridgeError: lastError,
    // Amp tabs, newest first, each with the thread that used it last.
    tabs,
    // Waiting handoffs, oldest first.
    handoffs: Object.values(await getHandoffs()).sort((a, b) => a.started - b.started).map((h) => ({tabId: h.tabId, message: h.message})),
    openingMode: await openingMode(),
    // Machines the user allowed, the orbs entry and the old shared key first, then the most recently used.
    machines: Object.values(await getMachines())
      .sort((a, b) => (b.kind === "orbs") - (a.kind === "orbs") || (b.kind === "legacy") - (a.kind === "legacy") || (b.lastUsed ?? 0) - (a.lastUsed ?? 0))
      .map(({id, kind, name, access, lastUsed, pairedAt}) => ({id, kind, name, access, lastUsed, pairedAt})),
    // Machines asking to pair, newest first, with the code their thread shows.
    pairRequests: liveRequests(await session.get("pairRequests"), now).sort((a, b) => b.at - a.at).map(({id, name, code, at}) => ({id, name, code, at})),
  };
}

chrome.runtime.onInstalled.addListener(({reason}) => {
  if (reason === "install") focusOrOpenSetup();
});

connect();
clearStaleGroups();
// Earlier versions set the badge for every tab; clear that before showing the per-tab one.
chrome.action.setBadgeText({text: ""}).then(badge);
