// The connection to the reflector: this browser's config and keys, the WebSocket, registration,
// reconnecting, and sending sealed responses.
import "./crypto.js";
import {session} from "./store.js";
import {identify, newOrbsEntry} from "./machines.js";
import {jsonResponse, routeRequest} from "./routes.js";

export let socket = null;
export let ready = false;
let heartbeat = null;
let reconnectTimer = null;
let connectSeq = 0;
export let lastError = "";
let everUsed = false;

let configLock = Promise.resolve();
function withConfigLock(fn) {
  const next = configLock.then(fn);
  configLock = next.catch(() => {});
  return next;
}

let loadedIdentity = null;

export function ensureConfig() {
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

export async function focusOrOpenSetup() {
  const url = chrome.runtime.getURL("setup.html");
  const [tab] = await chrome.tabs.query({url});
  if (tab) await chrome.tabs.update(tab.id, {active: true}).catch(() => {});
  else await chrome.tabs.create({url}).catch(() => {});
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

const DISPLACED_MSG = "Another browser connected with this browser's address. Click Reconnect to take over.";

/** The one pending reconnect: scheduling another replaces it, so a stale timer never closes a newer socket. */
function reconnectIn(ms) {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => connect(), ms);
}

export async function connect() {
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

export async function setRelay(raw) {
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

/** The popup's Reconnect: takes this browser's address back from another browser using it. */
export async function reconnect() {
  await session.remove("displaced");
  lastError = "";
  await connect();
}
