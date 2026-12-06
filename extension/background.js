// Lets Amp threads use Chrome tabs through a blind end-to-end encrypted reflector (relay/server.ts):
// tabs the user lends and, if the user allows it, background tabs Amp opens. Both are Amp tabs, in
// the window's green Amp group, and any thread may use any of them. Chrome generates a
// 256-bit root key on install and a fresh non-extractable P-256 ECDH keypair on every WebSocket
// connection, so the reflector sees only ciphertext and past sessions have forward secrecy.
// Everything that must survive a service worker restart lives in chrome.storage.session: each Amp
// tab with its access, each thread's latest snapshot refs on each tab and each tab's waiting
// handoff. A reload of the extension ends every Amp tab.
import {PROBE_SELECTORS, classifyChallenge, probePage} from "./challenge.js";
import "./crypto.js";

const SNAPSHOT_LIMIT = 120_000;
const MUTATING = new Set(["click", "type", "fill", "press", "select", "navigate"]);
// A <select> is a combobox too, but it holds options, not typed text; text comboboxes are editable.
const EDITABLE = new Set(["textbox", "searchbox", "spinbutton"]);
const WAIT_LIMIT_MS = 20_000;
/** Tabs Amp opened close after this long without a command. */
const AGENT_TAB_IDLE_MS = 10 * 60_000;
const COMMAND_TIMEOUT_MS = 60_000;
const LONG_POLL_MAX_MS = 25_000;
const HANDOFF_HISTORY_TTL_MS = 10 * 60_000;
// A navigation waits this long for the page to load, then this long for a bot check that clears by
// itself, which keeps the whole command well inside the reflector's timeouts.
const LOAD_WAIT_MS = 10_000;
const CHALLENGE_WAIT_MS = 12_000;

let socket = null;
let ready = false;
let heartbeat = null;
let reconnectTimer = null;
let connectSeq = 0;
let lastError = "";
let everUsed = false;
/** Commands running per tab, for the RUN badge and so an idle sweep never closes a busy tab. */
const running = new Map();
/** In-memory waiters for active long-polls (`GET /handoff/:id?wait=…`). */
const handoffWaiters = new Map();

const session = {
  get: async (key) => (await chrome.storage.session.get(key))[key] ?? null,
  set: (key, value) => chrome.storage.session.set({[key]: value}),
  remove: (key) => chrome.storage.session.remove(key),
};

let stateLock = Promise.resolve();
function withStateLock(fn) {
  const next = stateLock.then(fn);
  stateLock = next.catch(() => {});
  return next;
}

let configLock = Promise.resolve();
function withConfigLock(fn) {
  const next = configLock.then(fn);
  configLock = next.catch(() => {});
  return next;
}

let loadedIdentity = null;

function ensureConfig() {
  return withConfigLock(async () => {
    const stored = await chrome.storage.local.get(["bridgeKey", "relay", "everUsed", "key", "identity", "machines"]);
    let bridgeKey = stored.bridgeKey;
    let used = !!stored.everUsed;
    const hadKey = !!bridgeKey && bridgeKey.version === 3 && typeof bridgeKey.secret === "string";
    if (!hadKey) {
      bridgeKey = {version: 3, secret: BridgeCrypto.generateSecret()};
      used = false;
      await chrome.storage.local.set({bridgeKey, everUsed: false});
      if (stored.key) {
        await chrome.storage.local.remove("key");
        await focusOrOpenSetup();
      }
    } else if (stored.key) {
      await chrome.storage.local.remove("key");
    }
    // This browser's long-term identity, which every paired machine's requests are sealed to.
    let identity = stored.identity;
    if (!identity?.d) {
      identity = await BridgeCrypto.generateIdentity();
      await chrome.storage.local.set({identity});
    }
    if (loadedIdentity?.d !== identity.d) loadedIdentity = {d: identity.d, ...(await BridgeCrypto.loadIdentity(identity))};
    if (!stored.machines) {
      // First start of a version with pairing. A browser whose shared setup key Amp has used keeps
      // accepting it, with the access it always had, until the user revokes it; new installs never do.
      const machines = {orbs: await newOrbsEntry()};
      if (hadKey && used) machines.legacy = {id: "legacy", kind: "legacy", name: "Old shared setup key", access: "act", pairedAt: Date.now(), lastUsed: null};
      await chrome.storage.local.set({machines});
    }
    everUsed = used;
    const relay = stored.relay || BridgeCrypto.DEFAULT_RELAY;
    // The address's registration secret, apart from the old shared key, so whoever still holds
    // that key can never register as this browser's address.
    let addressSecret = (await chrome.storage.local.get("addressSecret")).addressSecret;
    if (typeof addressSecret !== "string") {
      addressSecret = BridgeCrypto.generateSecret();
      await chrome.storage.local.set({addressSecret});
    }
    const {reg, addr} = await BridgeCrypto.deriveAddress(addressSecret);
    return {secret: bridgeKey.secret, reg, addr, relay, everUsed: used, identity: loadedIdentity};
  });
}

// ---- Paired machines ----
//
// machines (chrome.storage.local) is {[id]: {id, kind, name, pk, access, pairedAt, lastUsed}}: each
// machine the user allowed, keyed by a hash of its public key. kind is "machine" (paired from
// its own key), "orbs" (one entry for every orb, whose private key Chrome made and hands out
// as the orbs key) or "legacy" (the old shared setup key, kept only for browsers that used it).
// access is "read" (read every Amp tab, change nothing) or "act" (what each tab's own setting
// allows, with the plugin's prompts). The extension enforces it, so a machine that skips the
// plugin's prompts still gets no more than its grant.
// pairRequests (session) holds machines asking to pair; deniedMachines (session) those denied.
const MAX_PAIR_REQUESTS = 5;
/** Pairing requests the popup and badge show: those younger than PAIR_REQUEST_TTL_MS. */
const liveRequests = (requests, now = Date.now()) => Object.values(requests ?? {}).filter((r) => now - r.at <= PAIR_REQUEST_TTL_MS);
const PAIR_REQUEST_TTL_MS = 10 * 60_000;

async function newOrbsEntry() {
  const jwk = await BridgeCrypto.generateIdentity();
  const pk = BridgeCrypto.publicKeyOf(jwk);
  return {id: "orbs", kind: "orbs", name: "Orbs", pk, key: jwk.d, access: "read", pairedAt: Date.now(), lastUsed: null};
}

const getMachines = async () => (await chrome.storage.local.get("machines")).machines ?? {};
let machinesLock = Promise.resolve();
function updateMachines(change) {
  const next = machinesLock.then(async () => {
    const machines = await getMachines();
    const result = await change(machines);
    await chrome.storage.local.set({machines});
    return result;
  });
  machinesLock = next.catch(() => {});
  return next;
}

/**
 * Who sent a request: a machine entry, {unpaired} for a machine that proved its key but isn't
 * allowed, {legacyRevoked} for the old shared key once revoked, or null when the proof fails.
 * The proof is checked first, and the grant read after it, so a revoke during the check holds.
 */
async function identify(opened, identity) {
  if (opened.legacy) return (await getMachines()).legacy ?? {legacyRevoked: true};
  const {pk, name} = opened.machine;
  let psk;
  try {
    psk = await BridgeCrypto.machinePsk(identity, pk);
  } catch {
    return null;
  }
  if (!(await opened.checkProof(psk))) return null;
  const machines = await getMachines();
  const known = Object.values(machines).find((m) => m.pk === pk);
  if (known) return known;
  if (machines.orbs?.replaced?.includes(pk)) return {orbsReplaced: true};
  return {unpaired: true, id: await BridgeCrypto.machineId(pk), pk, name: name || "Unnamed machine"};
}

/** The machine's grant as it is now, or null once revoked or replaced, read in turn with grant changes. */
function currentGrant(who) {
  const next = machinesLock.then(async () => {
    const m = (await getMachines())[who.id];
    return m && m.kind === who.kind && m.pk === who.pk ? m : null;
  });
  machinesLock = next.catch(() => {});
  return next;
}

/**
 * Checks the machine's grant again right before a command's first effect on the browser, after its
 * setup waits, so a revoke or Read only that lands meanwhile stops it.
 */
function admission(who, tool) {
  return async () => {
    const grant = await currentGrant(who);
    if (!grant) throw new Error(`The user revoked ${machineLabel(who)} in Chrome. Call browser_status to pair again.`);
    if (grant.access !== "act" && NEEDS_ACT.has(tool)) throw new Error(READ_ONLY_MACHINE(who));
  };
}

/** Tools that need Can act: anything that changes a tab, scrolls it, or opens or closes one. */
const NEEDS_ACT = new Set([...MUTATING, "scroll", "open_tab", "close_tab"]);

// Pairing requests and denials change together; one at a time, so none is lost.
let pairLock = Promise.resolve();
function withPairLock(fn) {
  const next = pairLock.then(fn);
  pairLock = next.catch(() => {});
  return next;
}

/** Records an unpaired machine's request to pair, for the popup; returns how its pairing stands. */
async function requestPairing(who, identity) {
  const code = await BridgeCrypto.pairingCode(identity, who.pk);
  return withPairLock(async () => {
  // Allowed while this request waited for the lock: it is that machine now.
  const paired = Object.values(await getMachines()).find((m) => m.pk === who.pk);
  if (paired) return {state: "paired", machine: paired};
  const denied = (await session.get("deniedMachines")) ?? {};
  if (denied[who.id]) return {state: "denied"};
  const requests = (await session.get("pairRequests")) ?? {};
  const now = Date.now();
  for (const [id, r] of Object.entries(requests)) if (now - r.at > PAIR_REQUEST_TTL_MS) delete requests[id];
  if (!requests[who.id]) {
    requests[who.id] = {id: who.id, pk: who.pk, name: who.name, code, at: now};
    const ids = Object.values(requests).sort((a, b) => b.at - a.at).map((r) => r.id);
    for (const id of ids.slice(MAX_PAIR_REQUESTS)) delete requests[id];
  } else {
    requests[who.id].at = now;
  }
  await session.set("pairRequests", requests);
  await badge();
  return {state: "pending"};
  });
}

function allowMachine(id, access = "read") {
  return withPairLock(async () => {
  const requests = (await session.get("pairRequests")) ?? {};
  const r = requests[id];
  if (!r) throw new Error("That machine is no longer asking to pair. Ask Amp on it to call browser_status again.");
  await updateMachines((machines) => {
    if (Object.values(machines).some((m) => m.pk === r.pk)) return;
    machines[id] = {id, kind: "machine", name: r.name, pk: r.pk, access: access === "act" ? "act" : "read", pairedAt: Date.now(), lastUsed: null};
  });
  delete requests[id];
  await session.set("pairRequests", requests);
  await badge();
  });
}

function denyMachine(id) {
  return withPairLock(async () => {
  const requests = (await session.get("pairRequests")) ?? {};
  delete requests[id];
  await session.set("pairRequests", requests);
  const denied = (await session.get("deniedMachines")) ?? {};
  denied[id] = Date.now();
  await session.set("deniedMachines", denied);
  await badge();
  });
}

/** Revoking the orbs entry gives it a new key, so orbs need the new orbs key; any other entry goes. */
async function revokeMachine(id) {
  const fresh = id === "orbs" ? await newOrbsEntry() : null;
  await updateMachines((machines) => {
    // Orbs still on a replaced key are told to get the new one, rather than asking to pair.
    if (fresh) machines.orbs = {...fresh, access: machines.orbs?.access ?? "read", replaced: [machines.orbs?.pk, ...(machines.orbs?.replaced ?? [])].filter(Boolean).slice(0, 10)};
    else delete machines[id];
  });
}

async function setMachineAccess(id, access) {
  if (access !== "read" && access !== "act") throw new Error(`Unknown access: ${access}`);
  await updateMachines((machines) => {
    if (!machines[id]) throw new Error("That machine isn't paired.");
    machines[id].access = access;
  });
}

/** Last used, written at most once a minute per machine. */
async function touchMachine(who) {
  const now = Date.now();
  if (who.lastUsed && now - who.lastUsed < 60_000) return;
  await updateMachines((machines) => {
    if (machines[who.id]) machines[who.id].lastUsed = now;
  });
}

const machineLabel = (who) => (who.kind === "orbs" ? "orbs" : who.kind === "legacy" ? "the old shared setup key" : `“${who.name}”`);
const READ_ONLY_MACHINE = (who) => `Chrome lets ${machineLabel(who)} read Amp tabs but not change them. Ask the user to choose Can act for it under Machines in the extension popup.`;
const LEGACY_REVOKED = "This Chrome no longer accepts the old shared setup key (abb1_…). Update the browser-bridge plugin, then: on an orb, ask the user to copy the orbs key (Setup and status → Copy orbs key) and save it as the personal secret BROWSER_BRIDGE_KEY; on any other machine, ask for the browser address (Setup and status → Copy browser address) and call browser_status with it to pair this machine.";

async function focusOrOpenSetup() {
  const url = chrome.runtime.getURL("setup.html");
  const [tab] = await chrome.tabs.query({url});
  if (tab) await chrome.tabs.update(tab.id, {active: true}).catch(() => {});
  else await chrome.tabs.create({url}).catch(() => {});
}

/**
 * Amp tabs: the tabs the user lent and the tabs Amp opened, all in the window's green Amp group.
 * {[tabId]: {tabId, opened, access, site, domain, lentAt, lastUsed, touched, groupId, previousGroup,
 * closing}}. Any thread may use any Amp tab. access is "read", "site" (see onLentSite) or "any";
 * lastUsed {thread, at} names the thread that used it last; a tab Amp opened closes after
 * AGENT_TAB_IDLE_MS untouched.
 */
const getAmpTabs = async () => (await session.get("ampTabs")) ?? {};
let ampTabsLock = Promise.resolve();
/** Read-modify-write of the Amp tabs, one at a time, so concurrent changes don't lose each other. */
function updateAmpTabs(change) {
  const next = ampTabsLock.then(async () => {
    const tabs = await getAmpTabs();
    const result = await change(tabs);
    await session.set("ampTabs", tabs);
    return result;
  });
  ampTabsLock = next.catch(() => {});
  return next;
}
/** Waiting handoffs, at most one per tab: {[tabId]: {id, thread, tabId, message, started}}. */
const getHandoffs = async () => (await session.get("handoffs")) ?? {};
/** Tabs being lent or opened right now, whose moves into the Amp group are the extension's own. */
const pending = new Set();
const openingAllowed = async () => !!(await chrome.storage.local.get("allowAgentTabs")).allowAgentTabs;

/** Amp tabs, the most recently lent or opened first. */
const byLentAt = (tabs) => Object.values(tabs).sort((a, b) => b.lentAt - a.lentAt);

/** What Amp sees of an Amp tab, or null when the tab is gone. */
async function tabInfo(rec, now = Date.now()) {
  const tab = await chrome.tabs.get(rec.tabId).catch(() => null);
  if (!tab) return null;
  return {
    tab: rec.tabId, title: tab.title || "", url: tab.url || "", access: rec.access, site: rec.site, domain: rec.domain || "", opened_by_amp: !!rec.opened,
    last_used_by: rec.lastUsed?.thread ?? null, ...(rec.lastUsed ? {idle_seconds: Math.round((now - rec.lastUsed.at) / 1000)} : {}),
  };
}

/**
 * Each thread's refs on a tab are its own, so one thread's snapshot never renumbers another's:
 * refs:<tabId> holds {[thread]: {doc, refs, at}}. Only the REFS_PER_TAB threads that took the latest
 * snapshots keep theirs, which bounds session storage however many threads use a tab; an older
 * thread is told to take a new snapshot.
 */
const REFS_PER_TAB = 8;
const forgetRefs = (tabId) => session.remove(`refs:${tabId}`);
let refsLock = Promise.resolve();
function saveRefs(tabId, thread, saved) {
  const next = refsLock.then(async () => {
    const all = (await session.get(`refs:${tabId}`)) ?? {};
    all[thread] = {...saved, at: Date.now()};
    const keep = Object.entries(all).sort(([, a], [, b]) => b.at - a.at).slice(0, REFS_PER_TAB);
    await session.set(`refs:${tabId}`, Object.fromEntries(keep));
  });
  refsLock = next.catch(() => {});
  return next;
}

/**
 * The tab behind a record, if it is still an Amp tab: open, and in the green Amp group it was put
 * in. A tab dragged out of the group, or in a group the user renamed or recoloured, is the user's
 * again, so its record ends without moving or closing the tab.
 */
async function stillAmp(rec) {
  const tab = await chrome.tabs.get(rec.tabId).catch(() => null);
  // A record without a group: this Chromium has no tab groups.
  if (tab && (rec.groupId == null || (tab.groupId === rec.groupId && looksAmp(await chrome.tabGroups.get(tab.groupId).catch(() => null))))) return tab;
  // Not awaited: callers such as beginHandoff hold the state lock that endTab needs.
  if (!pending.has(rec.tabId)) endTab(rec.tabId, {ungroup: false, reason: "The user took the tab back."}).catch(() => {});
  return null;
}

async function badge() {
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

const WS_CHUNK_CHARS = 48_000;

function rawSend(ws, message) {
  if (ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(message));
  return true;
}

/** Sends a sealed response within the reflector's 64 KiB per-frame limit by slicing large ciphertexts. */
function sendSealedResponse(ws, relayId, ct) {
  if (ct.length <= WS_CHUNK_CHARS) {
    rawSend(ws, {type: "res", relay_id: relayId, ct});
    return;
  }
  for (let i = 0; i < ct.length; i += WS_CHUNK_CHARS) {
    if (!rawSend(ws, {type: "res_part", relay_id: relayId, chunk: ct.slice(i, i + WS_CHUNK_CHARS)})) return;
  }
  rawSend(ws, {type: "res", relay_id: relayId, done: true});
}

async function handoffStatus(thread, owner) {
  if (!thread) return null;
  const [handoffs, latestMap] = await Promise.all([getHandoffs(), session.get("latestHandoff")]);
  const active = Object.values(handoffs).filter((h) => h.thread === thread && h.owner === owner).sort((a, b) => b.started - a.started)[0];
  if (active) {
    return {state: "waiting", message: active.message, started: new Date(active.started).toISOString(), tab: active.tabId};
  }
  const h = latestMap?.[`${owner} ${thread}`];
  if (!h) return null;
  const state = !h.outcome ? "waiting" : h.outcome.result?.continued ? "continued" : "ended";
  return {
    state,
    message: h.message,
    started: new Date(h.started).toISOString(),
    ...(h.ended ? {ended: new Date(h.ended).toISOString()} : {}),
    ...(h.outcome?.error ? {error: h.outcome.error} : {}),
  };
}

async function bridgeStatus(thread = "", who = null) {
  const now = Date.now();
  const tabs = [];
  for (const rec of byLentAt(await getAmpTabs())) {
    const info = (await stillAmp(rec)) && (await tabInfo(rec, now));
    if (info) tabs.push({...info, openedBy: rec.opened ? rec.openedBy : null});
  }
  // The tabs' and the user's own settings; machine.access says what this machine may do on top.
  const canOpen = await openingAllowed();
  const lent = tabs.filter((t) => !t.opened_by_amp);
  // Older plugins reuse an approval only in the calling thread's own tabs, so list only those.
  const own = tabs.filter((t) => t.opened_by_amp && t.openedBy === thread);
  return {
    handoff: await handoffStatus(thread, who?.id),
    extension_connected: true,
    paired: true,
    machine: who ? {name: who.name, kind: who.kind, access: who.access} : null,
    // Every Amp tab, newest first; any thread may use any of them.
    tabs: tabs.map(({openedBy: _, ...t}) => t),
    can_open_tabs: canOpen,
    // For plugins from before shared Amp tabs, which the Web Store may update this extension ahead
    // of: the one lent tab, and the tabs Amp opened.
    // A read-only paired machine can't act on it, whatever the tab allows. The old shared key keeps
    // the tab's own setting, so its plugins try and Chrome's refusal names the grant to change.
    tab: lent.length === 1 ? {title: lent[0].title, url: lent[0].url, site: lent[0].site, allow_actions: (who?.kind === "legacy" || who?.access === "act") && lent[0].access !== "read", any_origin: (who?.kind === "legacy" || who?.access === "act") && lent[0].access === "any"} : null,
    agent_tabs: {enabled: canOpen, tabs: own.map(({tab, title, url}) => ({tab, title, url}))},
  };
}

const jsonResponse = (status, data) => ({status, body: JSON.stringify(data)});

async function routeRequest(req, who, cfg) {
  const url = new URL(req.path, "http://bridge.local");
  const isStatus = url.pathname === "/status" && req.method === "GET";
  if (who.legacyRevoked) {
    // Shaped like a status, so plugins from before pairing show the error instead of "open Chrome".
    return isStatus ? jsonResponse(200, {extension_connected: true, tabs: [], can_open_tabs: false, error: LEGACY_REVOKED}) : jsonResponse(403, {error: LEGACY_REVOKED});
  }
  if (who.orbsReplaced) {
    const why = "The user gave orbs a new key in Chrome, so this orb's BROWSER_BRIDGE_KEY no longer works. Ask them to copy the orbs key again (Setup and status → Copy orbs key), save it as the personal secret BROWSER_BRIDGE_KEY, and run `amp orb restart-processes`.";
    return isStatus ? jsonResponse(200, {extension_connected: true, tabs: [], can_open_tabs: false, error: why}) : jsonResponse(403, {error: why});
  }
  if (who.unpaired) {
    const pairing = await requestPairing(who, cfg.identity);
    if (pairing.machine) return routeRequest(req, pairing.machine, cfg);
    const why = pairing.state === "denied"
      ? `The user denied “${who.name}” in Chrome. Don't ask again unless they want to pair it.`
      : `Chrome hasn't approved “${who.name}” yet. Call browser_status and ask the user to allow it in the extension popup.`;
    return isStatus ? jsonResponse(200, {extension_connected: true, paired: false, pairing: {...pairing, machine: who.name}, tabs: [], can_open_tabs: false}) : jsonResponse(403, {error: why});
  }
  touchMachine(who).catch(() => {});
  if (isStatus) {
    const s = await bridgeStatus(req.thread, who);
    // Tells a machine still on the old shared key where to pair; the address is not a credential.
    if (who.kind === "legacy") s.address = BridgeCrypto.formatAddress(cfg.addr, cfg.identity, cfg.relay);
    return jsonResponse(200, s);
  }

  const handoffRoute = url.pathname.match(/^\/handoff\/([0-9a-f]{16})(\/cancel)?$/);
  if (!(url.pathname === "/call" && req.method === "POST") && !handoffRoute) {
    return jsonResponse(404, {error: "Not found."});
  }
  if (!/^T-[0-9a-f-]{36}$/.test(req.thread)) {
    return jsonResponse(400, {error: "Missing or invalid x-amp-thread header."});
  }

  if (url.pathname === "/call") {
    let call = null;
    try {
      call = JSON.parse(req.body);
    } catch {}
    if (!call || typeof call.tool !== "string") return jsonResponse(400, {error: "Expected {tool, args}."});
    let args = call.args ?? {};
    // Every call names its tab, so lending another tab never changes where a call lands. Plugins
    // from before shared Amp tabs leave it out for the lent tab, which works while only one is lent.
    if (call.tool !== "open_tab" && args.tab == null) {
      const lent = Object.values(await getAmpTabs()).filter((r) => !r.opened);
      if (lent.length === 1) args = {...args, tab: lent[0].tabId};
    }
    if (call.tool !== "open_tab" && !Number.isInteger(args.tab)) {
      return jsonResponse(400, {error: "Pass tab: the id of an Amp tab, from browser_status (tabs the user lent and tabs Amp opened) or browser_open_tab."});
    }
    // The machine's grant, whatever its plugin did or didn't ask the user.
    // Read again now, so a revoke or Read only since the request arrived applies to it.
    const grant = await currentGrant(who);
    if (!grant) return jsonResponse(403, {error: `The user revoked ${machineLabel(who)} in Chrome. Call browser_status to pair again.`});
    if (grant.access !== "act" && NEEDS_ACT.has(call.tool)) {
      return jsonResponse(200, {error: READ_ONLY_MACHINE(who)});
    }
    if (call.tool === "handoff") {
      const message = typeof args.message === "string" ? args.message.slice(0, 500) : "Your turn";
      return jsonResponse(200, await beginHandoff(req.thread, message, args.tab, who.id));
    }
    return jsonResponse(200, await runCommandWithTimeout(req.thread, call.tool, args, admission(who, call.tool)));
  }

  const [, id, cancel] = handoffRoute;
  const {handoffs, handoffHistory: history} = await chrome.storage.session.get(["handoffs", "handoffHistory"]);
  const rec = Object.values(handoffs ?? {}).find((h) => h.id === id) ?? history?.[id];
  // A handoff is its thread's on the machine that started it: thread ids are visible to every machine.
  if (rec && (rec.thread !== req.thread || rec.owner !== who.id)) return jsonResponse(409, {error: "This handoff belongs to another thread."});

  if (cancel && req.method === "POST") {
    await finishHandoff(id, {error: "The handoff was cancelled."});
    return jsonResponse(200, {result: {cancelled: true}});
  }
  if (!cancel && req.method === "GET") {
    return jsonResponse(200, await waitHandoff(id, Number(url.searchParams.get("wait") ?? 0)));
  }
  return jsonResponse(404, {error: "Not found."});
}

const DISPLACED_MSG = "Another browser connected with this browser's address. Click Reconnect to take over.";

/** The one pending reconnect: scheduling another replaces it, so a stale timer never closes a newer socket. */
function reconnectIn(ms) {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => connect(), ms);
}

async function connect() {
  const seq = ++connectSeq;
  clearTimeout(reconnectTimer);
  // Every way of failing before the socket exists tries again soon, as a dropped socket does,
  // rather than leaving the browser offline until the next alarm.
  const retry = (error) => {
    if (seq !== connectSeq) return;
    lastError = String(error?.message || error);
    reconnectIn(2500 + Math.floor(Math.random() * 2000));
  };
  let cfg, netSession;
  try {
    if (await session.get("displaced")) {
      lastError = DISPLACED_MSG;
      return;
    }
    cfg = await ensureConfig();
    if (seq !== connectSeq) return;
    const root = await BridgeCrypto.deriveRoot(cfg.secret);
    netSession = await BridgeCrypto.createSession(root, cfg.identity, cfg.reg);
  } catch (error) {
    return retry(error);
  }
  if (seq !== connectSeq) return;

  if (socket) {
    socket.onclose = null;
    socket.close();
  }
  ready = false;
  clearInterval(heartbeat);

  let ws;
  try {
    ws = new WebSocket(BridgeCrypto.wsURL(cfg.relay));
  } catch (error) {
    return retry(error);
  }
  socket = ws;

  const regTimer = setTimeout(() => {
    if (!ready && socket === ws) ws.close();
  }, 10_000);

  ws.onopen = () => {
    rawSend(ws, {type: "register", gate: netSession.gate, reg: netSession.reg, banner: netSession.banner});
  };

  ws.onmessage = async (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      ws.close();
      return;
    }
    if (!ready) {
      if (msg?.type === "registered") {
        clearTimeout(regTimer);
        ready = true;
        lastError = "";
        clearInterval(heartbeat);
        heartbeat = setInterval(() => rawSend(ws, {type: "ping"}), 20_000);
      } else {
        ws.close();
      }
      return;
    }
    if (msg?.type === "pong") return;
    if (msg?.type === "req" && typeof msg.relay_id === "string") {
      const opened = await netSession.openRequest(msg);
      if (!opened || opened.expired) {
        rawSend(ws, {type: "res", relay_id: msg.relay_id, error: "unauthorized"});
        if (opened?.expired && socket === ws) ws.close();
        return;
      }
      let res;
      try {
        const who = await identify(opened, cfg.identity);
        if (!who) {
          rawSend(ws, {type: "res", relay_id: msg.relay_id, error: "unauthorized"});
          return;
        }
        if (!everUsed && !who.unpaired && !who.legacyRevoked && !who.orbsReplaced) {
          everUsed = true;
          chrome.storage.local.set({everUsed: true});
        }
        res = await routeRequest(opened.request, who, cfg);
      } catch (error) {
        res = jsonResponse(500, {error: String(error?.message || error)});
      }
      const ct = await opened.sealResponse(res.status, res.body);
      sendSealedResponse(ws, msg.relay_id, ct);
    }
  };

  ws.onclose = (event) => {
    clearTimeout(regTimer);
    if (socket !== ws) return;
    socket = null;
    ready = false;
    clearInterval(heartbeat);
    if (event.code === 4001) {
      lastError = DISPLACED_MSG;
      session.set("displaced", true);
      return;
    }
    if (event.code === 1008) {
      lastError = `The reflector rejected registration (${event.reason || "invalid handshake"}).`;
      reconnectIn(10_000);
      return;
    }
    lastError = `Cannot reach reflector at ${cfg.relay}; retrying.`;
    reconnectIn(2500 + Math.floor(Math.random() * 2000));
  };
}

function runCommandWithTimeout(thread, tool, args, admit) {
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
    if (tool !== "close_tab") {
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
async function policyFor(thread, tab, count = false) {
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
  if (!onLentSite(lend, tab.url)) {
    throw new Error(`The tab has left ${lend.site}, the site it was lent on. Ask the user to go back or to allow any site.`);
  }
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

// Chrome never lets an extension script or debug its Web Store, and no setting changes that.
const WEB_STORE = "Chrome never lets extensions control Chrome Web Store pages (chromewebstore.google.com and chrome.google.com/webstore), so Amp can't open or use this page, now or on a retry. Ask the user to do this step in Chrome by hand.";
const isWebStore = (url) => url.hostname === "chromewebstore.google.com" || (url.hostname === "chrome.google.com" && /^\/webstore(\/|$)/.test(url.pathname));

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

/**
 * Whether a URL is on the site the tab was lent on, or the user allowed any site. A site is a scheme
 * and registrable domain, so support.example.com is on https://example.com, while two github.io
 * blogs are different sites. IP addresses and localhost have no registrable domain: only the exact
 * origin counts.
 */
function onLentSite(lend, raw) {
  if (lend.anyOrigin) return true;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (!lend.domain) return url.origin === lend.site;
  return url.protocol === new URL(lend.site).protocol && (url.hostname === lend.domain || url.hostname.endsWith(`.${lend.domain}`));
}

// A target is the tab, or a frame in it: a cross-site frame runs in its own process and is reached
// through its own session; `frameId` picks a frame within a process and isn't part of the address.
const cdp = (target, method, params = {}) => chrome.debugger.sendCommand(target.sessionId ? {tabId: target.tabId, sessionId: target.sessionId} : {tabId: target.tabId}, method, params);

/** Sessions of each tab's cross-site frames: sessionId -> the session of the frame around it. */
const frameSessions = new Map();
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
async function frameTargets(top) {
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
async function frameDocument(target) {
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
async function world(target) {
  const frameId = target.frameId ?? (await cdp(target, "Page.getFrameTree")).frameTree.frame.id;
  return (await cdp(target, "Page.createIsolatedWorld", {frameId, worldName: "amp-browser-bridge"})).executionContextId;
}

/** The current document's ID, refusing if the tab has left the lent site. */
async function documentID(target, lend) {
  const {frameTree} = await cdp(target, "Page.getFrameTree");
  if (!onLentSite(lend, frameTree.frame.url)) {
    throw new Error(`The tab has left ${lend.site}, the site it was lent on. Ask the user to go back or to allow any site.`);
  }
  return frameTree.frame.loaderId;
}

const SKIP = new Set(["none", "generic", "InlineTextBox", "LineBreak"]);
const INTERACTIVE = new Set(["button", "link", "textbox", "searchbox", "combobox", "checkbox", "radio", "switch", "menuitem", "tab", "option", "slider", "spinbutton", "listbox", "menuitemcheckbox", "menuitemradio", "treeitem"]);

const isEditableNode = (node, role = node.role?.value || "") =>
  EDITABLE.has(role) || !!node.properties?.some((p) => p.name === "editable" && p.value?.value);

/**
 * Calls visit(node, role, name, depth) for each accessibility node a snapshot shows, never inside
 * fields: their text is what the user typed. Stops when visit returns false.
 */
function walkTree(nodes, visit) {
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

function scanGeneratedClasses() {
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

/** What a clickable ref's label comes from, read in the page to match `clickables` at action time. */
function clickableIdentity() {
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

function syntheticStillVisible() {
  if (!this.isConnected || this.closest?.("[inert], [aria-hidden='true'], [hidden]")) return false;
  const style = getComputedStyle(this);
  if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) <= 0 || style.pointerEvents === "none") return false;
  const r = this.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

const ROWS = new Set(["row", "LayoutTableRow", "listitem"]);
// Why Chrome leaves out a node the user can't see or reach: a closed menu, aria-hidden, a page behind a modal.
const HIDDEN = new Set(["notRendered", "notVisible", "ariaHiddenElement", "ariaHiddenSubtree", "inertElement", "inertSubtree", "activeModalDialog"]);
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

async function snapshot(target, lend, tab) {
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
      // checked is a tristate string, so "false" is truthy: only "true" is checked.
      if (p.name === "checked") text += p.value?.value === "true" ? " (checked)" : p.value?.value === "mixed" ? " (mixed)" : "";
      else if (["disabled", "expanded", "selected"].includes(p.name) && p.value?.value) text += ` (${p.name})`;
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

const FRAME_DEPTH = 4;

// Refs come from the latest snapshot. Refuse to act once the page has navigated or the element no
// longer matches, so an action approved for one element never lands on another.
async function resolveRef(target, lend, ref) {
  const saved = (await session.get(`refs:${target.tabId}`))?.[target.thread];
  const entry = saved?.refs[ref];
  if (!entry) throw new Error(`Unknown ref ${ref}. Take a new snapshot.`);
  if (await documentID(target, lend) !== saved.doc) throw new Error("The page changed since the snapshot. Take a new snapshot.");
  // In a frame, that frame must still hold the document the snapshot read.
  const at = entry.frame ? {tabId: target.tabId, sessionId: entry.frame.sessionId, frameId: entry.frame.frameId, cross: entry.frame.cross} : target;
  if (entry.frame && (await frameDocument(at).catch(() => null))?.loader !== entry.frame.loader) {
    throw new Error(`The frame holding ${ref} changed since the snapshot. Take a new snapshot.`);
  }
  if (entry.frame?.opaque) {
    throw new Error(`${ref} is in a sandboxed or data: frame, which has no site for the user to approve. Ask the user to do this step.`);
  }
  const {nodes} = await cdp(at, "Accessibility.getPartialAXTree", {backendNodeId: entry.backendNodeId, fetchRelatives: false});
  const node = nodes?.find((n) => n.backendDOMNodeId === entry.backendNodeId);
  if (entry.synthetic) {
    if (node?.ignoredReasons?.some((r) => HIDDEN.has(r.name)) || !await isolated(at, entry.backendNodeId, syntheticStillVisible).catch(() => false)) {
      throw new Error(`${ref} changed since the snapshot. Take a new snapshot.`);
    }
  } else if (!node || node.role?.value !== entry.role || (node.name?.value || "") !== entry.name) {
    throw new Error(`${ref} changed since the snapshot. Take a new snapshot.`);
  }
  // A clickable element has no role or name to check: its label came from its text, title and class.
  if (entry.identity !== undefined && await isolated(at, entry.backendNodeId, clickableIdentity) !== entry.identity) {
    throw new Error(`${ref} changed since the snapshot. Take a new snapshot.`);
  }
  return {...entry, at};
}

/**
 * Runs `fn` on a node in an isolated world, where the page's own overrides (of focus, contains, ...)
 * don't apply. `arg` is passed to `fn`: another node as {node: backendNodeId}, or {value}.
 */
async function isolated(target, backendNodeId, fn, arg) {
  const executionContextId = await world(target);
  const {object} = await cdp(target, "DOM.resolveNode", {backendNodeId, executionContextId});
  const args = [];
  if (arg?.node) args.push({objectId: (await cdp(target, "DOM.resolveNode", {backendNodeId: arg.node, executionContextId})).object.objectId});
  else if (arg) args.push({value: arg.value});
  const {result} = await cdp(target, "Runtime.callFunctionOn", {objectId: object.objectId, functionDeclaration: fn.toString(), arguments: args, returnByValue: true});
  return result.value;
}

/** Whether a node is a password or one-time-code field, whose value the fill tool hides. */
function isSecret() {
  const tokens = (this.getAttribute?.("autocomplete") || "").toLowerCase().split(/\s+/);
  return (this instanceof HTMLInputElement && this.type === "password") || ["one-time-code", "current-password", "new-password"].some((t) => tokens.includes(t));
}

async function describe(target, lend, tab, ref, x, y) {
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

function hitMatchesPrimary(h) {
  const NESTED = "a[href], button, input, select, textarea, summary, [contenteditable=''], [contenteditable='true'], [role='button'], [role='link'], [role='checkbox'], [role='radio'], [role='switch'], [role='menuitem'], [role='option'], [role='tab']";
  for (let n = h; n; n = n.parentNode || n.host) if (n === this) return true;
  const label = h.closest?.("label");
  if (label?.control !== this) return false;
  const ancestors = new Set();
  for (let n = this; n; n = n.parentNode || n.host) ancestors.add(n);
  // Shared structural focus containers may have tabindex=-1, but shared actions still intercept clicks.
  for (let n = h; n; n = n.parentNode || n.host) {
    if (n.matches?.(NESTED)) return false;
    if (n.hasAttribute?.("tabindex") && (!ancestors.has(n) || n.tabIndex >= 0)) return false;
  }
  return "label";
}

function hitMatchesFallback(h) {
  const NESTED = "a[href], button, input, select, textarea, summary, [contenteditable=''], [contenteditable='true'], [role='button'], [role='link'], [role='checkbox'], [role='radio'], [role='switch'], [role='menuitem'], [role='option'], [role='tab']";
  let insideThis = false;
  for (let n = h; n; n = n.parentNode || n.host) {
    if (n === this) {
      insideThis = true;
      break;
    }
  }
  if (insideThis) {
    for (let n = h; n && n !== this; n = n.parentNode || n.host) {
      if (n.matches?.(NESTED + ", [tabindex]")) return false;
    }
    return true;
  }
  const label = h.closest?.("label");
  if (label?.control !== this) return false;
  const ancestors = new Set();
  for (let n = this; n; n = n.parentNode || n.host) ancestors.add(n);
  // Label activation bubbles through shared ancestors too; only their structural focus is exempt.
  for (let n = h; n; n = n.parentNode || n.host) {
    if (n.matches?.(NESTED)) return false;
    if (n.hasAttribute?.("tabindex") && (!ancestors.has(n) || n.tabIndex >= 0)) return false;
  }
  return "label";
}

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
async function uncovered(target, backendNodeId, ref, forClick = false, editor = false) {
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

/** Deepest activeElement in `cur`, piercing both open and closed shadow roots via CDP. */
async function activeNodeInFrame(cur) {
  const executionContextId = await world(cur);
  let rootObjectId = null;
  let last = null;
  for (let i = 0; i < 16; i++) {
    const {result} = rootObjectId
      ? await cdp(cur, "Runtime.callFunctionOn", {
          objectId: rootObjectId,
          functionDeclaration: "function () { let a = this.activeElement; while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement; return a; }",
        })
      : await cdp(cur, "Runtime.evaluate", {
          contextId: executionContextId,
          expression: "(() => { let a = document.activeElement; while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement; return a; })()",
        });
    if (!result.objectId) break;
    const {node} = await cdp(cur, "DOM.describeNode", {objectId: result.objectId, depth: 0, pierce: true});
    last = node;
    const closedShadow = node.shadowRoots?.[0];
    if (!closedShadow) break;
    rootObjectId = (await cdp(cur, "DOM.resolveNode", {backendNodeId: closedShadow.backendNodeId, executionContextId})).object.objectId;
  }
  return last;
}

/**
 * The frame and element that currently hold keyboard focus, walking into same-site and cross-site
 * iframes (and shadow roots) so a key press without a ref is approved for the site that receives it.
 */
async function focusedState(target, lend) {
  const {frameTree} = await cdp(target, "Page.getFrameTree");
  if (!onLentSite(lend, frameTree.frame.url)) {
    throw new Error(`The tab has left ${lend.site}, the site it was lent on. Ask the user to go back or to allow any site.`);
  }
  const frames = await frameTargets(target);
  let cur = target;
  let focused = 0;
  for (let depth = 0; ; depth++) {
    const node = await activeNodeInFrame(cur);
    if (!node) {
      focused = 0;
      break;
    }
    const child = frames.get(`${cur.sessionId ?? ""} ${node.backendNodeId}`);
    if (!child) {
      if (node.nodeName === "IFRAME" || node.nodeName === "FRAME") {
        throw new Error("Focus is in an unreachable frame, so no key was pressed. Ask the user to do this step.");
      }
      focused = node.backendNodeId;
      break;
    }
    if (depth >= FRAME_DEPTH) {
      throw new Error("Focus is nested too deeply in frames, so no key was pressed. Ask the user to do this step.");
    }
    cur = child;
  }
  if (cur === target) return {url: frameTree.frame.url, doc: frameTree.frame.loaderId, focused};
  const info = await frameDocument(cur);
  if (info.opaque) {
    throw new Error("Focus is in a sandboxed or data: frame, which has no site for the user to approve. Ask the user to do this step.");
  }
  return {url: info.url, doc: `${frameTree.frame.loaderId} ${cur.sessionId ?? ""} ${cur.frameId ?? ""} ${info.loader}`, focused};
}

function hasFocus() {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active === this;
}

function inspectPointHit() {
  for (let n = this; n; n = n.parentNode || n.host) {
    if (n.id === "__amp_handoff") return {handoff: true};
  }
  const el = this.nodeType === 1 ? this : this.parentElement;
  if (!el) return {empty: true};
  const elTag = (el.localName || "").toLowerCase();
  if (elTag === "iframe" || elTag === "frame") return {unreachableFrame: true};
  const CTRL = "button, a[href], input, select, textarea, summary, [contenteditable=''], [contenteditable='true'], [role='button'], [role='link'], [role='checkbox'], [role='radio'], [role='switch'], [role='menuitem'], [role='option'], [role='tab']";
  let ctrl = el;
  for (let n = el; n; n = n.parentNode || n.host) {
    if (n.matches?.(CTRL)) {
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
async function pointState(target, lend, tab, rawX, rawY, withCrop) {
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

async function click(target, lend, ref, rawX, rawY, token, effects) {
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

/** Whether typing into a node changes it: an enabled, writable text field, contenteditable, or EditContext. */
function acceptsText() {
  if (this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement) {
    const NOT_TEXT = ["checkbox", "radio", "button", "submit", "reset", "file", "image", "range", "color", "hidden"];
    return !this.disabled && !this.readOnly && !(this instanceof HTMLInputElement && NOT_TEXT.includes(this.type));
  }
  return this.isContentEditable || !!this.editContext;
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

/** An editor box's text, ignoring whitespace, which editors redraw. */
function editorText() {
  return this.textContent.replace(/\s+/g, "");
}

/** Whether a point's hit is inside an editor's box, and not on a dialog or another control in it. */
function hitInEditor(h) {
  const OTHER = "dialog, [role='dialog'], [role='alertdialog'], [aria-modal='true'], a[href], button, input, select, [role='button'], [role='link'], [role='menu'], [role='listbox']";
  for (let n = h; n; n = n.parentNode || n.host) {
    if (n === this) return true;
    if (n.matches?.(OTHER)) return false;
  }
  return false;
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

async function type(target, lend, ref, text, submit, effects) {
  const {backendNodeId, at} = await replaceText(target, lend, ref, text, effects);
  if (submit) await submitFrom(target, at, backendNodeId, ref);
  return {typed: ref, submitted: submit};
}

async function fill(target, lend, ref, value, submit, approvedSecret, effects) {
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

async function press(target, lend, ref, key, doc, url, focused, effects) {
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

async function select(target, lend, ref, value, effects) {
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
async function waitFor(target, lend, args) {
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

async function navigate(target, lend, raw, effects) {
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until the tab has loaded, or LOAD_WAIT_MS has passed; a slow page is not an error. */
async function waitForLoad(tabId) {
  for (const started = Date.now(); Date.now() - started < LOAD_WAIT_MS; await sleep(250)) {
    if ((await chrome.tabs.get(tabId)).status === "complete") return;
  }
}

// ---- Bot challenges ----
// After a navigation, and with each snapshot, the page is checked for a bot challenge or block page
// (challenge.js), so the agent hands it to the user instead of retrying. Nothing here ever answers one.

/** Adds `challenge` to a result when the lent tab shows a bot check that waiting `waitMs` did not clear. */
async function withChallenge(lend, result, waitMs) {
  const challenge = await detectChallenge(lend, waitMs);
  return challenge ? {...result, challenge} : result;
}

/**
 * Reads the page in an isolated world, invisible to its scripts. Null mid-navigation or off the lent
 * site. Through the debugger, which answers even if Chrome has frozen the tab again since thaw().
 */
async function probeChallenge(lend) {
  const target = {tabId: lend.tabId};
  const {frameTree} = await cdp(target, "Page.getFrameTree").catch(() => ({}));
  if (!frameTree) return null;
  const probe = await cdp(target, "Page.createIsolatedWorld", {frameId: frameTree.frame.id, worldName: "amp-browser-bridge"})
    .then(({executionContextId}) => cdp(target, "Runtime.evaluate", {contextId: executionContextId, expression: `(${probePage})(${JSON.stringify(PROBE_SELECTORS)})`, returnByValue: true}))
    .then(({result, exceptionDetails}) => exceptionDetails ? null : result.value, () => null);
  if (!probe || !onLentSite(lend, probe.url)) return null;
  // Turnstile puts its iframe in a closed shadow root, out of querySelector's reach; the frame tree has it.
  const frames = [];
  const collect = (node) => {
    for (const child of node?.childFrames || []) {
      frames.push(child.frame.url);
      collect(child);
    }
  };
  collect(frameTree);
  return {...probe, frameUrls: [...new Set([...probe.frameUrls, ...frames])].slice(0, 50)};
}

/**
 * {vendor, kind, signal, url, waited_ms} for a challenge on the lent tab, or null. A check the browser
 * clears by itself ("non-interactive") is polled for up to `waitMs` and is null once it has gone.
 */
async function detectChallenge(lend, waitMs) {
  const first = await probeChallenge(lend);
  let found = first && classifyChallenge(first);
  if (!found) return null;
  let url = first.url;
  const started = Date.now();
  while (found.kind === "non-interactive" && Date.now() - started < waitMs) {
    await sleep(1000);
    // Only a running page clears its challenge.
    await thaw(lend.tabId).catch(() => {});
    // A challenge often clears by navigating; a page that can't be read yet counts as still waiting.
    const probe = await probeChallenge(lend);
    if (!probe) continue;
    const next = classifyChallenge(probe);
    if (!next) return null;
    found = next;
    url = probe.url;
  }
  return {...found, url, waited_ms: Date.now() - started};
}

async function scroll(target, dy, effects) {
  if (!Number.isFinite(dy) || Math.abs(dy) > 10_000) throw new Error("delta_y must be between -10000 and 10000.");
  await effects.admit();
  effects.sent = true;
  // Instant, or on a page with scroll-behavior: smooth the scroll has barely started when this returns.
  await cdp(target, "Runtime.evaluate", {expression: `window.scrollBy({top: ${dy}, behavior: "instant"})`});
  return {scrolled: dy};
}

async function screenshot(target, lend) {
  const doc = await documentID(target, lend);
  const {cssVisualViewport: view} = await cdp(target, "Page.getLayoutMetrics");
  const {data} = await cdp(target, "Page.captureScreenshot", {format: "jpeg", quality: 70});
  if (await documentID(target, lend) !== doc) throw new Error("The page navigated during the screenshot. Try again.");
  return {mime_type: "image/jpeg", data, width: Math.round(view.clientWidth), height: Math.round(view.clientHeight)};
}

// ---- Handoff ----
// The card lives in the extension's isolated world inside a closed shadow root, and only a trusted
// click counts, so the page can neither read the card nor fake the user's answer.

function showCard(message) {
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

async function injectCard(tabId) {
  const handoff = (await getHandoffs())[tabId];
  if (!handoff) return;
  await thaw(handoff.tabId).catch(() => {});
  await chrome.scripting.executeScript({target: {tabId: handoff.tabId}, world: "ISOLATED", func: showCard, args: [handoff.message]}).catch(() => {});
}

async function removeCard(tabId) {
  await chrome.scripting.executeScript({target: {tabId}, world: "ISOLATED", func: () => document.getElementById("__amp_handoff")?.remove()}).catch(() => {});
}

const randomHex8 = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");

/** Shows the card on an Amp tab, and opens its group so the user finds it. */
function beginHandoff(thread, message, tab, owner) {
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
    handoffs[tabId] = {id, thread, owner, tabId, message, started};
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

function finishHandoff(id, outcome) {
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

async function waitHandoff(id, waitMs) {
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

async function continueHandoff(tabId) {
  const handoff = (await getHandoffs())[tabId];
  if (!handoff) return;
  // The user may have had the tab for longer than the idle limit; give the thread a fresh window.
  const rec = await updateAmpTabs((tabs) => {
    if (tabs[tabId]) tabs[tabId].touched = Date.now();
    return tabs[tabId] && {...tabs[tabId]};
  });
  await finishHandoff(handoff.id, {result: {continued: true, tab: rec ? await tabInfo(rec) : null}});
}

// ---- Amp tabs ----
// A tab is an Amp tab while it sits in its window's green "Amp" group. Lending moves a tab in,
// and so does dragging it in; Stop lending, or dragging it out, makes it the user's again. With
// "Let Amp open tabs" on, a thread can open background tabs there too, which close after
// AGENT_TAB_IDLE_MS untouched.

const GROUP_TITLE = "Amp";
const looksAmp = (group) => group?.title === GROUP_TITLE && group.color === "green";

/** Whether a group is the Amp group: green, named Amp, and holding Amp tabs, so a group the user made never counts. */
async function isAmpGroup(groupId) {
  if (!(groupId >= 0) || !looksAmp(await chrome.tabGroups.get(groupId).catch(() => null))) return false;
  return Object.values(await getAmpTabs()).some((r) => r.groupId === groupId);
}

/** The Amp group each window got, as soon as it is made, before any tab record names it. */
const groupOfWindow = new Map();
let groupLock = Promise.resolve();
/**
 * Puts a tab in its window's Amp group, starting one (collapsed, if asked) when the window has none.
 * One at a time, so two tabs lent or opened at once never start two groups in one window.
 */
function joinAmpGroup(tab, collapsed) {
  const next = groupLock.then(async () => {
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
  groupLock = next.catch(() => {});
  return next;
}

/** The site a tab is on: its scheme and registrable domain, by Chrome's own public suffix list, or its origin. */
async function siteOf(tabId) {
  const {frameTree} = await cdp({tabId}, "Page.getFrameTree");
  const domain = frameTree.frame.domainAndRegistry || "";
  const page = new URL(frameTree.frame.url);
  return {site: domain ? `${page.protocol}//${domain}` : page.origin, domain};
}

/**
 * Lends a tab: moves it into its window's Amp group, or with adopt, takes a tab the user dragged
 * into that group as it is, if it is still there.
 */
async function lend(tabId, {adopt = null, keep = false} = {}) {
  const tab = await chrome.tabs.get(tabId);
  if (!/^https?:/.test(tab.url || "")) throw new Error("Chrome only lets extensions control normal web pages, not browser pages or the Web Store.");
  if (running.get(tabId) > 0) throw new Error("Amp is using this tab right now. Try again in a moment.");
  // Keep this tab only keeps a tab Amp opened; on any other tab it does nothing at all. Checked on
  // the record the grouping below goes by, so a tab taken back meanwhile is never regrouped, and
  // before pending, so a drag into the group meanwhile still lends it.
  const previous = (await getAmpTabs())[tabId];
  if (keep && !previous?.opened) return;
  pending.add(tabId);
  let kept = true;
  try {
    await attach(tabId);
    const {site, domain} = await siteOf(tabId);
    let {groupId = null, previousGroup = null} = previous ?? {};
    if (adopt != null) {
      groupId = adopt;
      // The user may have dragged it out again while the debugger attached.
      if ((await chrome.tabs.get(tabId).catch(() => null))?.groupId !== adopt) {
        await chrome.debugger.detach({tabId}).catch(() => {});
        throw new Error("The tab left the Amp group.");
      }
    } else if (!previous) {
      // Chrome deletes a group when its last tab leaves, so remember enough to recreate it. A tab
      // dragged into the Amp group has no earlier group to go back to, and neither has one left in a
      // green Amp group after an earlier lend ended: going back there would look lent with nothing lent.
      const before = tab.groupId >= 0 ? await chrome.tabGroups.get(tab.groupId).catch(() => null) : null;
      if (before && !looksAmp(before)) previousGroup = {id: before.id, title: before.title, color: before.color, windowId: before.windowId};
      // Grouping fails only where Chromium has no tab groups; the lend still works there.
      groupId = await joinAmpGroup(tab, false).catch(() => null);
    }
    const now = Date.now();
    // Actions start allowed on this site, since the plugin asks before a thread first acts. Lending a tab
    // again keeps its access, on the site it is on now, and counts as the newest. Lending a tab Amp
    // opened keeps it open once Amp is done with it, with a lent tab's access.
    // Decided on the record as it is now, under its lock, so overlapping requests see each other.
    kept = await updateAmpTabs((tabs) => {
      const cur = tabs[tabId];
      // Checked again under the lock: an overlapping Keep may have kept it meanwhile, and only
      // Lend on this site moves a lent tab's site.
      if (keep && !cur?.opened) return false;
      tabs[tabId] = {
        tabId, opened: false,
        // Keeping a tab Amp opened never widens it: a limited one keeps its access and its site.
        access: !cur ? "site" : !cur.opened || cur.access === "read" ? cur.access : "site",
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
  }
  if (!kept) return;
  await forgetRefs(tabId);
  // A move out of the group while lending was ignored as the extension's own; check for one now.
  const rec = (await getAmpTabs())[tabId];
  if (rec?.groupId != null && (await chrome.tabs.get(tabId).catch(() => null))?.groupId !== rec.groupId) return endTab(tabId, {ungroup: false, reason: "The user took the tab back."});
  await badge();
}

/** Attaches the debugger to a tab unless it already is, and turns on what snapshots need. */
async function attach(tabId) {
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
async function thaw(tabId) {
  if ((await chrome.tabs.get(tabId)).frozen) await cdp({tabId}, "Page.setWebLifecycleState", {state: "active"});
}

/** Tools that send mouse or key input, which Chrome drops in a tab it has never shown. */
const INPUT = new Set(["click", "type", "fill", "press", "select"]);

/**
 * Chrome drops input to a background tab it has never drawn, such as one Amp opened, though the
 * dispatch reports success. Capturing a single pixel draws the page first. A capture is invisible to
 * the page, unlike toggling focus emulation, which fires focus and blur in a tab the user lent.
 */
async function wake(tabId) {
  if ((await chrome.tabs.get(tabId)).active) return;
  await cdp({tabId}, "Page.captureScreenshot", {format: "jpeg", quality: 10, clip: {x: 0, y: 0, width: 1, height: 1, scale: 1}});
}

const ACCESS = new Set(["read", "site", "any"]);
async function setAccess(tabId, access) {
  if (!ACCESS.has(access)) throw new Error(`Unknown access: ${access}`);
  await updateAmpTabs((tabs) => {
    if (tabs[tabId]) tabs[tabId].access = access;
  });
}

/** Groups recorded in chrome.storage.local, {[tabId]: {tabId, groupId, previousGroup}}, so startup can undo them after a reload. */
function updateAmpGroups(change) {
  return withStateLock(async () => {
    const {ampGroups = {}, ampGroup} = await chrome.storage.local.get(["ampGroups", "ampGroup"]);
    // Before several tabs could be lent, one group was recorded as ampGroup.
    if (ampGroup) ampGroups[ampGroup.tabId] = ampGroup;
    const result = await change(ampGroups);
    await chrome.storage.local.set({ampGroups});
    await chrome.storage.local.remove("ampGroup");
    return result;
  });
}

/** Puts the tab back where lending found it, unless the user moved it to another group since. */
async function ungroupTab(rec) {
  if (rec.groupId == null) return;
  const tab = await chrome.tabs.get(rec.tabId).catch(() => null);
  if (!tab || tab.groupId !== rec.groupId) return;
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
async function endTab(tabId, {ungroup = true, reason = "The tab is no longer an Amp tab."} = {}) {
  const rec = await updateAmpTabs((tabs) => {
    const r = tabs[tabId];
    delete tabs[tabId];
    return r;
  });
  const handoff = (await getHandoffs())[tabId];
  if (handoff) await finishHandoff(handoff.id, {error: reason});
  if (rec) {
    await forgetRefs(tabId);
    await chrome.action.setBadgeText({tabId, text: null}).catch(() => {});
    if (ungroup) await ungroupTab(rec);
    await updateAmpGroups((groups) => void delete groups[tabId]);
    await chrome.debugger.detach({tabId}).catch(() => {});
  }
  await badge();
}

/** The popup's Stop: a lent tab goes back to the user, and a tab Amp opened closes. */
async function stop(tabId) {
  const rec = (await getAmpTabs())[tabId];
  if (rec?.opened) return closeWhenIdle(tabId);
  await endTab(tabId, {reason: "The user stopped lending the tab."});
}

async function openTab(thread, raw, effects) {
  if (!await openingAllowed()) throw new Error("The user hasn't let Amp open tabs. Ask them to turn on \"Let Amp open tabs\" in the extension popup, or to lend a tab.");
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Only HTTP(S) URLs.");
  if (isWebStore(url)) throw new Error(WEB_STORE);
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
    await updateAmpTabs((tabs) => void (tabs[tab.id] = {
      tabId: tab.id, opened: true, openedBy: thread, access: "any", site: url.origin, domain: "", lentAt: opened, lastUsed: {thread, at: opened}, touched: opened, groupId, previousGroup: null,
    }));
    await updateAmpGroups((groups) => void (groups[tab.id] = {tabId: tab.id, groupId, previousGroup: null}));
    // The user may have turned the setting off while the tab opened.
    if (!await openingAllowed()) throw new Error("The user turned off \"Let Amp open tabs\" while the tab opened.");
    await attach(tab.id);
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
    // A redirect into the Web Store, after the debugger attached to the page before it.
    if (now.url && isWebStore(new URL(now.url))) throw new Error("The tab reached the Web Store.");
    await thaw(tab.id);
    // The site it opened on, for when the user limits it to that site.
    const at = await siteOf(tab.id).catch(() => null);
    if (at) await updateAmpTabs((tabs) => void (tabs[tab.id] && Object.assign(tabs[tab.id], at)));
    await badge();
    return withChallenge({tabId: tab.id, anyOrigin: true}, {tab: tab.id, url: now.url || url.toString(), title: now.title || ""}, CHALLENGE_WAIT_MS);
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

async function closeAmpTab(tabId, admit) {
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

async function setOpeningAllowed(enabled) {
  await chrome.storage.local.set({allowAgentTabs: enabled});
  // Turning it off closes the tabs Amp opened, so nothing it opened keeps running in the background.
  if (!enabled) for (const rec of Object.values(await getAmpTabs())) if (rec.opened) await closeWhenIdle(rec.tabId).catch(() => {});
}

/** The popup's Show button: the user asks to see one of Amp's tabs. */
async function showTab(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (tab.groupId >= 0) await chrome.tabGroups.update(tab.groupId, {collapsed: false}).catch(() => {});
  await chrome.tabs.update(tabId, {active: true});
  await chrome.windows.update(tab.windowId, {focused: true});
}

/** Closes tabs Amp opened that no command touched for AGENT_TAB_IDLE_MS, never one in use or waiting for the user. */
async function closeIdleTabs() {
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

async function setRelay(raw) {
  const trimmed = String(raw || "").trim();
  const relay = trimmed ? BridgeCrypto.normalizeRelay(trimmed) : BridgeCrypto.DEFAULT_RELAY;
  await withConfigLock(async () => {
    if (relay === BridgeCrypto.DEFAULT_RELAY) await chrome.storage.local.remove("relay");
    else await chrome.storage.local.set({relay});
  });
  await session.remove("displaced");
  lastError = "";
  await connect();
}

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
// Earlier versions kept the tabs Amp opened in agentTabs. Those still in their green Amp group
// leave it as normal tabs, since nothing tracks them now; Amp tabs live in session storage.
(async () => {
  const {agentTabs} = await chrome.storage.local.get("agentTabs");
  if (!agentTabs) return;
  const current = await getAmpTabs();
  for (const [tabId, rec] of Object.entries(agentTabs)) {
    if (current[tabId] || !(rec.groupId >= 0)) continue;
    const tab = await chrome.tabs.get(Number(tabId)).catch(() => null);
    if (tab?.groupId === rec.groupId && looksAmp(await chrome.tabGroups.get(rec.groupId).catch(() => null))) await chrome.tabs.ungroup(tab.id).catch(() => {});
  }
  await chrome.storage.local.remove("agentTabs");
})();

chrome.debugger.onDetach.addListener(async ({tabId}, reason) => {
  // Its frames' sessions went with it.
  frameSessions.delete(tabId);
  const rec = (await getAmpTabs())[tabId];
  // A lent tab is attached once, so any detach ends it. A tab Amp opened attaches again on its next
  // command, unless the user clicked Cancel on Chrome's "started debugging" bar.
  if (rec && (!rec.opened || reason === "canceled_by_user")) await endTab(tabId, {reason: "Chrome stopped Amp's access to the tab."});
});
// A renamed or recoloured Amp group is the user's, and so are its tabs.
chrome.tabGroups.onUpdated.addListener(async (group) => {
  // The event may be from before the extension named a group it just made, so read it again.
  if (looksAmp(group) || looksAmp(await chrome.tabGroups.get(group.id).catch(() => null))) return;
  for (const rec of Object.values(await getAmpTabs())) {
    if (rec.groupId === group.id && !pending.has(rec.tabId)) await endTab(rec.tabId, {ungroup: false, reason: "The user took the tab back."});
  }
});
chrome.tabs.onRemoved.addListener(async (tabId) => {
  if ((await getAmpTabs())[tabId]) await endTab(tabId, {ungroup: false, reason: "The tab was closed or taken back by the user."});
});
chrome.tabs.onUpdated.addListener(async (tabId, change) => {
  if (change.status === "complete" && (await getHandoffs())[tabId]) await injectCard(tabId);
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
      await session.remove("displaced");
      lastError = "";
      await connect();
      return {};
    }
    if (message.action === "lend") await lend(message.tabId, {keep: !!message.keep});
    if (message.action === "stop") await stop(Number(message.tabId));
    if (message.action === "access") await setAccess(Number(message.tabId), message.access);
    if (message.action === "openTabs") await setOpeningAllowed(!!message.enabled);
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
  const tabs = [];
  for (const rec of byLentAt(await getAmpTabs())) {
    const info = (await stillAmp(rec)) && (await tabInfo(rec, now));
    if (info) tabs.push({tabId: rec.tabId, title: info.title, url: info.url, site: rec.site, access: rec.access, opened: !!rec.opened, lastUsedBy: info.last_used_by, onSite: onLentSite({...rec, anyOrigin: rec.access === "any"}, info.url)});
  }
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
    canOpen: await openingAllowed(),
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

/**
 * A reload or update of the extension ends every Amp tab without running endTab(), which would
 * leave the tabs in the Amp group. For each tab that isn't an Amp tab now, put back only the tab and group this
 * extension recorded, and only while that group still looks like ours, so a group the user made is
 * never touched.
 */
async function clearStaleGroups() {
  const stale = Object.values(await updateAmpGroups((groups) => ({...groups})));
  const tabs = await getAmpTabs();
  for (const record of stale) {
    if (tabs[record.tabId]) continue;
    if (looksAmp(await chrome.tabGroups.get(record.groupId).catch(() => null))) await ungroupTab(record);
    // A lend that started meanwhile records its own group; keep that record.
    await updateAmpGroups((groups) => {
      if (groups[record.tabId]?.groupId === record.groupId) delete groups[record.tabId];
    });
  }
}

connect();
clearStaleGroups();
// Earlier versions set the badge for every tab; clear that before showing the per-tab one.
chrome.action.setBadgeText({text: ""}).then(badge);
