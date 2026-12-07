// Routes a decrypted request from a machine: status, a tool call, or a handoff poll or cancel.
import "./crypto.js";
import {session} from "./store.js";
import {LEGACY_REVOKED, NEEDS_ACT, READ_ONLY_MACHINE, admission, currentGrant, machineLabel, requestPairing, touchMachine} from "./machines.js";
import {runCommandWithTimeout} from "./commands.js";
import {byLentAt, getAmpTabs, openingAllowed, stillAmp, tabInfo} from "./amp-tabs.js";
import {beginHandoff, finishHandoff, getHandoffs, waitHandoff} from "./handoff.js";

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

export const jsonResponse = (status, data) => ({status, body: JSON.stringify(data)});

export async function routeRequest(req, who, cfg) {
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
