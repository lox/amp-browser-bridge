// Amp tabs: the tabs the user lent and the tabs Amp opened, their records, the green Amp group,
// lending, opening, closing and ending them, and the toolbar badge.
import {serial, session, sleep, withStateLock} from "./store.js";
import {WEB_STORE, isWebStore, requireLoadable, onLentSite} from "./scope.js";
import {attach, cdp, thaw} from "./cdp.js";
import {liveRequests} from "./machines.js";
import {finishHandoff, getHandoffs} from "./handoff.js";
import {forgetRefs} from "./identity.js";
import {suppressAutofill} from "./page.js";
import {CHALLENGE_WAIT_MS, withChallenge} from "./bot-check.js";

/** Tabs Amp opened close after this long without a command. */
const AGENT_TAB_IDLE_MS = 10 * 60_000;
/** Commands running per tab, for the RUN badge and so an idle sweep never closes a busy tab. */
export const running = new Map();

/**
 * Amp tabs: the tabs the user lent and the tabs Amp opened, all in the window's green Amp group.
 * {[tabId]: {tabId, parentId?, opened, mode, access, site, domain, lentAt, lastUsed, touched, groupId, previousGroup,
 * closing}}. Any thread may use any Amp tab. access is "read", "site" (see onLentSite) or "any";
 * lastUsed {thread, at} names the thread that used it last; a tab Amp opened closes after
 * AGENT_TAB_IDLE_MS untouched.
 */
export const getAmpTabs = async () => (await session.get("ampTabs")) ?? {};

// Pin the hint to the checked main document. Read the current grant and handoff together
// just before dispatch, so a late navigation event can't undo Stop or a handoff.
export async function syncAutofill(tabId) {
  try {
    const frame = await chrome.webNavigation.getFrame({tabId, frameId: 0});
    if (!frame?.documentId) return;
    requireLoadable(new URL(frame.url));
    const {ampTabs, handoffs} = await chrome.storage.session.get(["ampTabs", "handoffs"]);
    const rec = ampTabs?.[tabId];
    const suppress = rec?.mode === "advanced" && rec.access !== "read" && !handoffs?.[tabId] && onLentSite({...rec, anyOrigin: rec.access === "any"}, frame.url);
    // After revocation only notify an existing script. Never inject into an off-site page.
    const update = suppress
      ? chrome.scripting.executeScript({target: {tabId, documentIds: [frame.documentId]}, injectImmediately: true, func: suppressAutofill})
      : chrome.tabs.sendMessage(tabId, "restoreAutofill", {documentId: frame.documentId});
    // A frozen renderer processes the queued update on thaw. Don't hold up Stop or handoff.
    await Promise.race([update, sleep(300)]);
  } catch {
    // Best effort: Chrome may already have replaced the page or closed the tab.
  }
}

const withAmpTabsLock = serial();
/** Read-modify-write of the Amp tabs, one at a time, so concurrent changes don't lose each other. */
export function updateAmpTabs(change) {
  return withAmpTabsLock(async () => {
    const tabs = await getAmpTabs();
    const result = await change(tabs);
    await session.set("ampTabs", tabs);
    return result;
  });
}
/** Tabs being lent or opened right now, whose moves into the Amp group are the extension's own. */
export const pending = new Set();
// Existing installs with only allowAgentTabs set also start in Standard.
export async function openingMode() {
  const {allowAgentTabs, advancedTabs} = await chrome.storage.local.get(["allowAgentTabs", "advancedTabs"]);
  if (!allowAgentTabs) return null;
  return advancedTabs ? "advanced" : "standard";
}

/** Amp tabs, the most recently lent or opened first. */
const byLentAt = (tabs) => Object.values(tabs).sort((a, b) => b.lentAt - a.lentAt);

/** Every Amp tab still in its Amp group, newest first, as {rec, info}; ends the records of tabs that left. */
export async function liveAmpTabs() {
  const now = Date.now();
  const out = [];
  for (const rec of byLentAt(await getAmpTabs())) {
    const info = (await stillAmp(rec)) && (await tabInfo(rec, now));
    if (info) out.push({rec, info});
  }
  return out;
}

// Don't expose the title or URL of an off-site child while its release is in flight.
export function childLeftSite(rec, url) {
  return rec?.parentId != null && rec.access !== "any" && !onLentSite(rec, url);
}

/** What Amp sees of an Amp tab, or null when the tab is gone. */
export async function tabInfo(rec, now = Date.now()) {
  const tab = await chrome.tabs.get(rec.tabId).catch(() => null);
  if (!tab || childLeftSite(rec, tab.url)) return null;
  return {
    mode: rec.mode,
    tab: rec.tabId, title: tab.title || "", url: tab.url || "", access: rec.access, site: rec.site, domain: rec.domain || "", opened_by_amp: !!rec.opened,
    last_used_by: rec.lastUsed?.thread ?? null, ...(rec.lastUsed ? {idle_seconds: Math.round((now - rec.lastUsed.at) / 1000)} : {}),
  };
}

/**
 * The tab behind a record, if it is still an Amp tab: open, and in the green Amp group it was put
 * in. A tab dragged out of the group, or in a group the user renamed or recoloured, is the user's
 * again, so its record ends without moving or closing the tab.
 */
export async function stillAmp(rec) {
  const tab = await chrome.tabs.get(rec.tabId).catch(() => null);
  if (tab && (rec.groupId == null || (tab.groupId === rec.groupId && looksAmp(await chrome.tabGroups.get(tab.groupId).catch(() => null))))) {
    // A drag can invalidate the parent before the group-change listener releases its children.
    if (rec.parentId == null) return tab;
    const parent = (await getAmpTabs())[rec.parentId];
    return parent && await stillAmp(parent) ? tab : null;
  }
  // Not awaited: callers such as beginHandoff hold the state lock that endTab needs.
  if (!pending.has(rec.tabId)) endTab(rec.tabId, {ungroup: false, reason: "The user took the tab back."}).catch(() => {});
  return null;
}

// Unlike a debugger session, scripting access survives Stop. Check again before each injection.
export async function requireStandardTab(lend) {
  const current = (await getAmpTabs())[lend.tabId];
  const tab = current && await stillAmp(current);
  if (!tab || current.lentAt !== lend.lentAt || current.access !== lend.access || current.mode !== "standard") throw new Error("The lend changed. Check browser_status.");
  if (tab.frozen) throw new Error("Chrome froze the tab. Ask the user to show it first.");
  await lend.admit();
}

export async function badge() {
  const [tabs, handoffs] = await Promise.all([getAmpTabs(), getHandoffs()]);
  // A handoff may be in a tab you aren't looking at, so every tab shows WAIT while one waits.
  const waiting = Object.keys(handoffs).length > 0;
  // Otherwise the badge shows only on Amp tabs, so ON never marks the wrong one.
  for (const tabId of Object.keys(tabs).map(Number)) {
    const busy = running.get(tabId) > 0;
    await chrome.action.setBadgeText({tabId, text: waiting ? "WAIT" : busy ? "RUN" : "ON"}).catch(() => {});
    // The icon's orange asks for you, the setup page's blue is busy, the icon's navy is in use and idle.
    await chrome.action.setBadgeBackgroundColor({tabId, color: waiting ? "#ea580c" : busy ? "#1d4ed8" : "#111827"}).catch(() => {});
    await chrome.action.setBadgeTextColor({tabId, color: "#ffffff"}).catch(() => {});
  }
  // A machine asking to pair waits on you too, in the popup.
  const pairing = !waiting && liveRequests(await session.get("pairRequests")).length > 0;
  await chrome.action.setBadgeText({text: waiting ? "WAIT" : pairing ? "PAIR" : ""});
  if (waiting || pairing) await chrome.action.setBadgeBackgroundColor({color: "#ea580c"});
}

// ---- Amp tabs ----
// A tab is an Amp tab while it sits in its window's green "Amp" group. Lending moves a tab in,
// and so does dragging it in; Stop lending, or dragging it out, makes it the user's again. With
// "Let Amp open tabs" on, a thread can open background tabs there too, which close after
// AGENT_TAB_IDLE_MS untouched.

const GROUP_TITLE = "Amp";
export const looksAmp = (group) => group?.title === GROUP_TITLE && group.color === "green";

/** Whether a group is the Amp group: green, named Amp, and holding Amp tabs, so a group the user made never counts. */
export async function isAmpGroup(groupId) {
  if (!(groupId >= 0) || !looksAmp(await chrome.tabGroups.get(groupId).catch(() => null))) return false;
  return Object.values(await getAmpTabs()).some((r) => r.groupId === groupId);
}

/** The Amp group each window got, as soon as it is made, before any tab record names it. */
const groupOfWindow = new Map();
const withGroupLock = serial();
/**
 * Puts a tab in its window's Amp group, starting one (collapsed, if asked) when the window has none.
 * One at a time, so two tabs lent or opened at once never start two groups in one window.
 */
function joinAmpGroup(tab, collapsed) {
  return withGroupLock(async () => {
    const ids = [groupOfWindow.get(tab.windowId), ...Object.values(await getAmpTabs()).filter((r) => r.tabId !== tab.id).map((r) => r.groupId)];
    for (const id of ids) {
      const group = id >= 0 ? await chrome.tabGroups.get(id).catch(() => null) : null;
      if (group?.windowId !== tab.windowId || !looksAmp(group)) continue;
      await chrome.tabs.group({tabIds: [tab.id], groupId: group.id});
      if (!collapsed) await chrome.tabGroups.update(group.id, {collapsed: false});
      return group.id;
    }
    const groupId = await chrome.tabs.group({tabIds: [tab.id], createProperties: {windowId: tab.windowId}});
    await chrome.tabGroups.update(groupId, {title: GROUP_TITLE, color: "green", collapsed});
    groupOfWindow.set(tab.windowId, groupId);
    return groupId;
  });
}

/** The site a tab is on: its scheme and registrable domain, by Chrome's own public suffix list, or its origin. */
async function siteOf(tabId, mode, url) {
  // Only the debugger supplies Chrome's registrable domain. Never guess it from the hostname.
  if (mode === "standard") return {site: new URL(url).origin, domain: ""};
  const {frameTree} = await cdp({tabId}, "Page.getFrameTree");
  const domain = frameTree.frame.domainAndRegistry || "";
  const page = new URL(frameTree.frame.url);
  return {site: domain ? `${page.protocol}//${domain}` : page.origin, domain};
}

// Capture consent when Chrome creates the target, not when a slow navigation finally commits.
export async function lendingParent({sourceTabId, sourceFrameId, url, timeStamp}) {
  const {ampTabs, handoffs} = await chrome.storage.session.get(["ampTabs", "handoffs"]);
  const parent = ampTabs?.[sourceTabId];
  if (!parent || parent.opened || sourceFrameId !== 0 || parent.lentAt > timeStamp || handoffs?.[sourceTabId]) return null;
  const scope = {...parent, anyOrigin: parent.access === "any"};
  requireLoadable(new URL(url), scope);
  const source = await stillAmp(parent);
  return source && onLentSite(scope, source.url) ? scope : null;
}

export async function lendChild(tabId, parent, url) {
  try {
    if (!parent || pending.has(tabId) || (await getAmpTabs())[tabId]) return;
    requireLoadable(new URL(url), parent);
    const tab = await chrome.tabs.get(tabId);
    // Chrome groups link tabs at birth. Never pull a tab back after a drag out.
    const source = await stillAmp(parent);
    if (!source || !onLentSite(parent, source.url)) return;
    const expectedGroup = source.windowId === tab.windowId ? parent.groupId : null;
    if (tab.groupId !== (expectedGroup ?? -1)) return;
    await lend(tabId, {parent, adopt: tab.groupId >= 0 ? tab.groupId : null});
  } finally {
    // Even private links can start inside the green group. Don't leave them looking lent.
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab?.groupId >= 0 && !pending.has(tabId) && !(await getAmpTabs())[tabId] && await isAmpGroup(tab.groupId)) await chrome.tabs.ungroup(tabId);
  }
}

/**
 * Lends a tab: moves it into its window's Amp group, or with adopt, takes a tab the user dragged
 * into that group as it is, if it is still there.
 */
export async function lend(tabId, {adopt = null, keep = false, parent = null, mode} = {}) {
  const tab = await chrome.tabs.get(tabId);
  if (parent) requireLoadable(new URL(tab.url), parent);
  if (!/^https?:/.test(tab.url || "")) throw new Error("Chrome only lets extensions control normal web pages, not browser pages or the Web Store.");
  if (running.get(tabId) > 0) throw new Error("Amp is using this tab right now. Try again in a moment.");
  // Keep this tab only keeps a tab Amp opened; on any other tab it does nothing at all. Checked on
  // the record the grouping below goes by, so a tab taken back meanwhile is never regrouped, and
  // before pending, so a drag into the group meanwhile still lends it.
  const previous = (await getAmpTabs())[tabId];
  if (keep && !previous?.opened) return;
  if (pending.has(tabId)) throw new Error("The tab is already being lent.");
  // A new mode requires Stop lending first. Links inherit their parent's mode, including on Any site.
  mode = previous?.mode ?? parent?.mode ?? (mode === "advanced" ? "advanced" : "standard");
  const standard = mode === "standard";
  if (standard) requireLoadable(new URL(tab.url));
  pending.add(tabId);
  let {groupId = null, previousGroup = null} = previous ?? {};
  try {
    if (!standard) await attach(tabId);
    const {site, domain} = parent && !parent.anyOrigin ? parent : await siteOf(tabId, mode, tab.url);
    if (adopt != null) {
      groupId = adopt;
      // The user may have dragged it out again while the debugger attached.
      if ((await chrome.tabs.get(tabId).catch(() => null))?.groupId !== adopt) {
        if (!standard) await chrome.debugger.detach({tabId}).catch(() => {});
        throw new Error("The tab left the Amp group.");
      }
    } else if (!previous) {
      // Chrome deletes a group when its last tab leaves, so remember enough to recreate it. A tab
      // dragged into the Amp group has no earlier group to go back to, and neither has one left in a
      // green Amp group after an earlier lend ended: going back there would look lent with nothing lent.
      const before = tab.groupId >= 0 ? await chrome.tabGroups.get(tab.groupId).catch(() => null) : null;
      if (before && !looksAmp(before)) previousGroup = {id: before.id, title: before.title, color: before.color, windowId: before.windowId};
      // Popup windows have no tab strip. Don't silently lend an unmarked normal window.
      groupId = await joinAmpGroup(tab, false).catch(() => null);
      if (parent && groupId == null && (await chrome.windows.get(tab.windowId)).type !== "popup") return;
    }
    const now = Date.now();
    // Actions start allowed on this site, since the plugin asks before a thread first acts. Lending a tab
    // again keeps its access, on the site it is on now, and counts as the newest. Lending a tab Amp
    // opened keeps it open once Amp is done with it, with a lent tab's access.
    // Decided on the record as it is now, under its lock, so overlapping requests see each other.
    const kept = await updateAmpTabs(async (tabs) => {
      const cur = tabs[tabId];
      if (parent) {
        const live = tabs[parent.tabId];
        if (cur || live?.lentAt !== parent.lentAt || live.access !== parent.access || live.site !== parent.site || (await getHandoffs())[parent.tabId]) return false;
        requireLoadable(new URL((await chrome.tabs.get(tabId)).url), parent);
      }
      // Checked again under the lock: an overlapping Keep may have kept it meanwhile, and only
      // Lend on this site moves a lent tab's site.
      if (keep && !cur?.opened) return false;
      tabs[tabId] = {
        tabId, opened: false, mode,
        // Keeping a tab Amp opened never widens it: a limited one keeps its access and its site.
        access: parent?.access ?? (!cur ? "site" : !cur.opened || cur.access === "read" ? cur.access : "site"),
        ...(parent && {parentId: parent.tabId}),
        ...(cur?.opened && cur.access !== "any" ? {site: cur.site, domain: cur.domain} : {site, domain}),
        lentAt: now, lastUsed: cur?.lastUsed ?? null, touched: now, groupId, previousGroup,
      };
      return true;
    });
    if (!kept) return;
    // Session storage dies with a reload; this local record lets startup undo exactly this grouping.
    if (groupId != null) await updateAmpGroups((groups) => void (groups[tabId] = {tabId, groupId, previousGroup}));
  } finally {
    pending.delete(tabId);
    if (parent && !(await getAmpTabs())[tabId]) {
      if (!standard) await chrome.debugger.detach({tabId}).catch(() => {});
      if (adopt == null) await ungroupTab({tabId, groupId, previousGroup});
    }
  }
  await forgetRefs(tabId);
  // A move out of the group while lending was ignored as the extension's own; check for one now.
  const rec = (await getAmpTabs())[tabId];
  if (rec?.groupId != null && (await chrome.tabs.get(tabId).catch(() => null))?.groupId !== rec.groupId) return endTab(tabId, {ungroup: false, reason: "The user took the tab back."});
  if (!standard) await syncAutofill(tabId);
  await badge();
}

function tabTree(tabs, tabId) {
  const ids = new Set([tabId]);
  for (const id of ids) {
    for (const rec of Object.values(tabs)) if (rec.parentId === id) ids.add(rec.tabId);
  }
  return [...ids].map((id) => tabs[id]).filter(Boolean);
}

const ACCESS = new Set(["read", "site", "any"]);
export async function setAccess(tabId, access) {
  if (!ACCESS.has(access)) throw new Error(`Unknown access: ${access}`);
  const affected = await updateAmpTabs((tabs) => {
    const parent = tabs[tabId];
    if (!parent) return [];
    parent.access = access;
    if (access === "any") return [parent];
    // Restrictions flow down, but a broader grant never upgrades an existing child.
    const children = tabTree(tabs, tabId).slice(1);
    for (const child of children) {
      if (child.access !== "read") child.access = access;
      child.site = parent.site;
      child.domain = parent.domain;
    }
    return [parent, ...children];
  });
  for (const rec of affected) {
    if (rec.tabId !== tabId && !await tabInfo(rec)) await endTab(rec.tabId);
    else if (rec.mode === "advanced") await syncAutofill(rec.tabId);
  }
}

/** Groups recorded in chrome.storage.local, {[tabId]: {tabId, groupId, previousGroup}}, so startup can undo them after a reload. */
function updateAmpGroups(change) {
  return withStateLock(async () => {
    const {ampGroups = {}} = await chrome.storage.local.get("ampGroups");
    const result = await change(ampGroups);
    await chrome.storage.local.set({ampGroups});
    return result;
  });
}

/** Puts the tab back where lending found it, unless the user moved it to another group since. */
async function ungroupTab(rec) {
  if (rec.groupId == null) return;
  const tab = await chrome.tabs.get(rec.tabId).catch(() => null);
  if (!tab || tab.groupId !== rec.groupId) return;
  if (!looksAmp(await chrome.tabGroups.get(rec.groupId).catch(() => null))) return;
  const before = rec.previousGroup;
  try {
    // Lends from before 0.5.2 could record an Amp group as the one to go back to.
    if (!before || looksAmp(before)) return await chrome.tabs.ungroup(rec.tabId);
    const existing = await chrome.tabGroups.get(before.id).catch(() => null);
    if (existing && existing.windowId === tab.windowId) return void await chrome.tabs.group({tabIds: [rec.tabId], groupId: existing.id});
    const groupId = await chrome.tabs.group({tabIds: [rec.tabId]});
    await chrome.tabGroups.update(groupId, {title: before.title, color: before.color});
  } catch {
    // Best effort: the tab may have closed or moved meanwhile.
  }
}

/**
 * Ends an Amp tab without closing it: its handoff, refs, badge and debugger go. With ungroup it
 * leaves the Amp group for the group it was in before; without, it stays where the user put it.
 */
export async function endTab(tabId, {ungroup = true, reason = "The tab is no longer an Amp tab.", detachReason} = {}) {
  // Revoke the whole tree in one write, before detaching any debugger or moving any tab.
  const ended = await updateAmpTabs((tabs) => {
    const records = tabTree(tabs, tabId);
    for (const rec of records) delete tabs[rec.tabId];
    return records;
  });
  // Record only the initiating lend, never the page or its descendants. Diagnostics must not block cleanup.
  if (ended.length && !ended[0].opened) {
    const last = {tab: tabId, ended: new Date().toISOString(), reason};
    if (detachReason) last.detach_reason = detachReason;
    session.set("lastEndedLend", last).catch(() => {});
  }
  const handoffs = await getHandoffs();
  for (const rec of ended) {
    const tabId = rec.tabId;
    if (handoffs[tabId]) await finishHandoff(handoffs[tabId].id, {error: reason});
    await forgetRefs(tabId);
    await chrome.action.setBadgeText({tabId, text: null}).catch(() => {});
    if (ungroup || rec !== ended[0]) await ungroupTab(rec);
    await updateAmpGroups((groups) => void delete groups[tabId]);
    if (rec.mode !== "standard") {
      await chrome.debugger.detach({tabId}).catch(() => {});
      await syncAutofill(tabId);
    }
  }
  await badge();
}

/** The popup's Stop: a lent tab goes back to the user, and a tab Amp opened closes. */
export async function stop(tabId) {
  const rec = (await getAmpTabs())[tabId];
  if (rec?.opened) return closeWhenIdle(tabId);
  await endTab(tabId, {reason: "The user stopped lending the tab."});
}

export async function openTab(thread, raw, effects) {
  const mode = await openingMode();
  if (!mode) throw new Error("The user hasn't let Amp open tabs. Ask them to turn on \"Let Amp open tabs\" in Setup and status, or to lend a tab.");
  const url = new URL(raw);
  requireLoadable(url);
  const win = await chrome.windows.getLastFocused({windowTypes: ["normal"]});
  await effects.admit();
  effects.sent = true;
  const tab = await chrome.tabs.create({windowId: win.id, url: url.toString(), active: false});
  pending.add(tab.id);
  try {
    // Join this window's Amp group if there is one; otherwise start one, collapsed.
    let groupId;
    try {
      groupId = await joinAmpGroup(tab, true);
    } catch (error) {
      // The group is what marks the tab as Amp's; without it, don't keep the tab.
      throw new Error(`Could not put the new tab in an Amp tab group: ${error.message}`);
    }
    const opened = Date.now();
    const rec = {
      tabId: tab.id, opened: true, mode, openedBy: thread, access: "any", site: url.origin, domain: "", lentAt: opened, lastUsed: {thread, at: opened}, touched: opened, groupId, previousGroup: null,
    };
    await updateAmpTabs((tabs) => void (tabs[tab.id] = rec));
    await updateAmpGroups((groups) => void (groups[tab.id] = {tabId: tab.id, groupId, previousGroup: null}));
    // The user may have turned the setting off while the tab opened.
    if (await openingMode() !== mode) throw new Error("The user changed the background tab setting while the tab opened.");
    if (mode === "advanced") {
      await attach(tab.id);
      await syncAutofill(tab.id);
    }
    // Wait for the first load, so a snapshot right after sees the page. A tab whose URL started a
    // download, or answered without a page (204), says "complete" without ever committing a URL;
    // Chrome closes the download's tab a moment later, so keep waiting for that.
    for (let i = 0; i < 100; i++) {
      const now = await chrome.tabs.get(tab.id).catch(() => null);
      if (!now || (now.status === "complete" && now.url)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const now = await chrome.tabs.get(tab.id);
    if (now.status === "complete" && !now.url) throw new Error(`${url} opened no page: it started a download or answered without one.`);
    // A redirect into the Web Store can happen after the initial URL check.
    if (now.url && isWebStore(new URL(now.url))) throw new Error("The tab reached the Web Store.");
    if (mode === "advanced") await thaw(tab.id);
    // The site it opened on, for when the user limits it to that site.
    const at = await siteOf(tab.id, mode, now.url).catch(() => null);
    if (at) await updateAmpTabs((tabs) => void (tabs[tab.id] && Object.assign(tabs[tab.id], at)));
    await badge();
    return withChallenge({...rec, anyOrigin: true, admit: effects.admit}, {tab: tab.id, mode, url: now.url || url.toString(), title: now.title || ""}, CHALLENGE_WAIT_MS);
  } catch (error) {
    // A failed open returns no tab id, so the agent could neither use nor close the tab: close it here.
    const last = await chrome.tabs.get(tab.id).catch(() => null);
    await chrome.tabs.remove(tab.id).catch(() => {});
    await endTab(tab.id, {ungroup: false});
    // Nothing is left open, so the outcome is known.
    effects.sent = false;
    // A redirect into the Web Store, which Chrome refuses to let the debugger attach to.
    const onStore = [last?.url, last?.pendingUrl].some((u) => u && isWebStore(new URL(u)));
    if (onStore || String(error.message).includes("extensions gallery cannot be scripted")) throw new Error(`${WEB_STORE} Amp closed the tab it opened.`);
    if (!last) throw new Error(`The tab closed as it opened: either ${url} started a download, which closes a tab opened only for it, or the user closed the tab. Nothing is left open.`);
    throw new Error(`${error.message} Amp closed the tab it opened.`);
  } finally {
    pending.delete(tab.id);
  }
}

export async function closeAmpTab(tabId, admit) {
  tabId = Number(tabId);
  const rec = (await getAmpTabs())[tabId];
  if (!rec?.opened || !await stillAmp(rec)) throw new Error(`Tab ${tabId} isn't a tab Amp opened.`);
  // A machine's close, checked against its grant as it is now.
  if (admit) await admit();
  // Removed straight after the check, so a tab the user just dragged out isn't closed.
  await chrome.tabs.remove(tabId).catch(() => {});
  await endTab(tabId, {ungroup: false, reason: "The tab was closed."});
  return {closed: tabId};
}

/** Closes a tab Amp opened now, or, if a command is running on it, as soon as that command ends. */
async function closeWhenIdle(tabId) {
  tabId = Number(tabId);
  const now = await updateAmpTabs((tabs) => {
    if (!tabs[tabId]?.opened) return false;
    tabs[tabId].closing = true;
    return !(running.get(tabId) > 0);
  });
  if (now) await closeAmpTab(tabId);
}

export async function setOpeningAllowed(enabled, advanced) {
  await chrome.storage.local.set({allowAgentTabs: enabled, advancedTabs: enabled && advanced});
  // Turning it off closes the tabs Amp opened, so nothing it opened keeps running in the background.
  if (!enabled) for (const rec of Object.values(await getAmpTabs())) if (rec.opened) await closeWhenIdle(rec.tabId).catch(() => {});
}

/** The popup's Show button: the user asks to see one of Amp's tabs. */
export async function showTab(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (tab.groupId >= 0) await chrome.tabGroups.update(tab.groupId, {collapsed: false}).catch(() => {});
  await chrome.tabs.update(tabId, {active: true});
  await chrome.windows.update(tab.windowId, {focused: true});
}

/** Closes tabs Amp opened that no command touched for AGENT_TAB_IDLE_MS, never one in use or waiting for the user. */
export async function closeIdleTabs() {
  for (const rec of Object.values(await getAmpTabs())) {
    if (!rec.opened) continue;
    const tabId = rec.tabId;
    const handoff = (await getHandoffs())[tabId];
    // Claimed under the record's lock: a command that starts after this sees the tab closing.
    const claimed = await updateAmpTabs((tabs) => {
      const r = tabs[tabId];
      if (!r || r.closing || running.get(tabId) > 0 || handoff || Date.now() - r.touched < AGENT_TAB_IDLE_MS) return false;
      r.closing = true;
      return true;
    });
    if (claimed) await closeAmpTab(tabId).catch(() => {});
  }
}

/**
 * A reload or update of the extension ends every Amp tab without running endTab(), which would
 * leave the tabs in the Amp group. For each tab that isn't an Amp tab now, put back only the tab and group this
 * extension recorded, and only while that group still looks like ours, so a group the user made is
 * never touched.
 */
export async function clearStaleGroups() {
  const stale = Object.values(await updateAmpGroups((groups) => ({...groups})));
  const tabs = await getAmpTabs();
  for (const record of stale) {
    if (tabs[record.tabId]) continue;
    await ungroupTab(record);
    // A lend that started meanwhile records its own group; keep that record.
    await updateAmpGroups((groups) => {
      if (groups[record.tabId]?.groupId === record.groupId) delete groups[record.tabId];
    });
  }
}
