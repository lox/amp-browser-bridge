// Paired machines and their grants: who sent a request, whether that machine may read or act,
// and pairing requests from machines Chrome hasn't allowed yet.
import "./crypto.js";
import {serial, session} from "./store.js";
import {badge} from "./amp-tabs.js";

export const MUTATING = new Set(["click", "type", "fill", "press", "select", "navigate"]);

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
export const liveRequests = (requests, now = Date.now()) => Object.values(requests ?? {}).filter((r) => now - r.at <= PAIR_REQUEST_TTL_MS);
const PAIR_REQUEST_TTL_MS = 10 * 60_000;

export async function newOrbsEntry() {
  const jwk = await BridgeCrypto.generateIdentity();
  const pk = BridgeCrypto.publicKeyOf(jwk);
  return {id: "orbs", kind: "orbs", name: "Orbs", pk, key: jwk.d, access: "read", pairedAt: Date.now(), lastUsed: null};
}

export const getMachines = async () => (await chrome.storage.local.get("machines")).machines ?? {};
/** Paired machines and their grants: every change, and every grant read for a command, in turn. */
const withMachinesLock = serial();
function updateMachines(change) {
  return withMachinesLock(async () => {
    const machines = await getMachines();
    const result = await change(machines);
    await chrome.storage.local.set({machines});
    return result;
  });
}

/**
 * Who sent a request: a machine entry, {unpaired} for a machine that proved its key but isn't
 * allowed, {legacyRevoked} for the old shared key once revoked, or null when the proof fails.
 * The proof is checked first, and the grant read after it, so a revoke during the check holds.
 */
export async function identify(opened, identity) {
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
  return withMachinesLock(async () => {
    const m = (await getMachines())[who.id];
    return m && m.kind === who.kind && m.pk === who.pk ? m : null;
  });
}

/**
 * The one check of a machine's grant: why it refuses `tool` now, as {revoked, error} or {error}, or
 * null when it allows it. Read as the grant is now, so a revoke or Read only since the request
 * arrived applies, whatever the machine's plugin did or didn't ask the user.
 */
export async function grantRefusal(who, tool) {
  const grant = await currentGrant(who);
  if (!grant) return {revoked: true, error: `The user revoked ${machineLabel(who)} in Chrome. Call browser_status to pair again.`};
  if (grant.access !== "act" && NEEDS_ACT.has(tool)) return {error: READ_ONLY_MACHINE(who)};
  return null;
}

/**
 * Checks the machine's grant again right before a command's first effect on the browser, after its
 * setup waits, so a revoke or Read only that lands meanwhile stops it.
 */
export function admission(who, tool) {
  return async () => {
    const refused = await grantRefusal(who, tool);
    if (refused) throw new Error(refused.error);
  };
}

/** Tools that need Can act: anything that changes a tab, scrolls it, or opens or closes one. */
const NEEDS_ACT = new Set([...MUTATING, "scroll", "open_tab", "close_tab"]);

// Pairing requests and denials change together; one at a time, so none is lost.
const withPairLock = serial();

/** Records an unpaired machine's request to pair, for the popup; returns how its pairing stands. */
export async function requestPairing(who, identity) {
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

export function allowMachine(id, access = "read") {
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

export function denyMachine(id) {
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
export async function revokeMachine(id) {
  const fresh = id === "orbs" ? await newOrbsEntry() : null;
  await updateMachines((machines) => {
    // Orbs still on a replaced key are told to get the new one, rather than asking to pair.
    if (fresh) machines.orbs = {...fresh, access: machines.orbs?.access ?? "read", replaced: [machines.orbs?.pk, ...(machines.orbs?.replaced ?? [])].filter(Boolean).slice(0, 10)};
    else delete machines[id];
  });
}

export async function setMachineAccess(id, access) {
  if (access !== "read" && access !== "act") throw new Error(`Unknown access: ${access}`);
  await updateMachines((machines) => {
    if (!machines[id]) throw new Error("That machine isn't paired.");
    machines[id].access = access;
  });
}

/** Last used, written at most once a minute per machine. */
export async function touchMachine(who) {
  const now = Date.now();
  if (who.lastUsed && now - who.lastUsed < 60_000) return;
  await updateMachines((machines) => {
    if (machines[who.id]) machines[who.id].lastUsed = now;
  });
}

const machineLabel = (who) => (who.kind === "orbs" ? "orbs" : who.kind === "legacy" ? "the old shared setup key" : `“${who.name}”`);
const READ_ONLY_MACHINE = (who) => `Chrome lets ${machineLabel(who)} read Amp tabs but not change them. Ask the user to choose Can act for it under Machines in the extension popup.`;
export const LEGACY_REVOKED = "This Chrome no longer accepts the old shared setup key (abb1_…). Update the browser-bridge plugin, then: on an orb, ask the user to copy the orbs key (Setup and status → Copy orbs key) and save it as the personal secret BROWSER_BRIDGE_KEY; on any other machine, ask for the browser address (Setup and status → Copy browser address) and call browser_status with it to pair this machine.";
