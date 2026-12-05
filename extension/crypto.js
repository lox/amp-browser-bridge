// End-to-end encryption and forward-secret session keys for the browser extension (plugin/crypto.ts
// has the Amp plugin's half; keep the constants and formats in step). Sets globalThis.BridgeCrypto
// and exports nothing, so background.js imports it as a module and test/crypto.test.ts loads it too.
//
// From one 256-bit secret K (`abb1_<secret>`), HKDF derives three independent keys:
// - `gate`: sent to the reflector so it routes requests to this browser's WebSocket without ever
//   learning K or linking traffic to an Amp user.
// - `auth`: authenticates each WebSocket connection's fresh ephemeral P-256 public key (`banner`),
//   so the reflector cannot substitute its own ECDH key.
// - `psk`: mixed with each request's ephemeral P-256 ECDH shared secret to derive single-use
//   AES-256-GCM keys (`c2b` and `b2c`). Ephemeral private keys live only in memory and are never
//   stored, giving forward secrecy if K is ever exposed later.
(() => {
  const DEFAULT_RELAY = "https://amp-browser-bridge.fly.dev";
  const ROOT_SALT = "amp-browser-bridge-v3|root";
  const BANNER_CONTEXT = "amp-browser-bridge-v3|banner";
  const REQ_CONTEXT = "amp-browser-bridge-v3|req";
  const KEYS_INFO = "amp-browser-bridge-v3|keys";
  const REQUEST_WINDOW_MS = 5 * 60_000;
  const CLOCK_ROLLBACK_TOLERANCE_MS = 1000;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const base64url = (bytes) => {
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };
  const fromBase64url = (text) => {
    const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  };

  function concat(...arrays) {
    const total = arrays.reduce((n, a) => n + a.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const a of arrays) {
      out.set(a, offset);
      offset += a.length;
    }
    return out;
  }

  function normalizeRelay(raw) {
    let u;
    try {
      u = new URL(String(raw || "").trim());
    } catch {
      throw new Error("Reflector URL must be an http:// or https:// URL.");
    }
    if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password || u.search || u.hash) {
      throw new Error("Reflector URL must be a plain http(s) origin without credentials, query or hash.");
    }
    const path = u.pathname === "/" ? "" : u.pathname.replace(/\/+$/, "");
    return u.origin + path;
  }

  const wsURL = (relay) => normalizeRelay(relay).replace(/^http/, "ws") + "/ext";

  const generateSecret = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

  function formatKey(secret, relay) {
    const norm = relay ? normalizeRelay(relay) : DEFAULT_RELAY;
    return norm === DEFAULT_RELAY ? `abb1_${secret}` : `abb1_${secret}@${norm}`;
  }

  function parseKey(raw, relayOverride) {
    const m = /^abb1_([A-Za-z0-9_-]{43})(?:@(\S+))?$/.exec(String(raw || "").trim());
    if (!m) throw new Error("Expected a setup key starting with abb1_ from the Chrome extension's Setup and status page.");
    const relay = normalizeRelay(relayOverride || m[2] || DEFAULT_RELAY);
    return {secret: m[1], relay};
  }

  async function hkdf(ikmBytes, saltText, infoText, byteLength) {
    const baseKey = await crypto.subtle.importKey("raw", ikmBytes, "HKDF", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
      {name: "HKDF", hash: "SHA-256", salt: encoder.encode(saltText), info: encoder.encode(infoText)},
      baseKey,
      byteLength * 8,
    );
    return new Uint8Array(bits);
  }

  async function hmacBase64url(rawKey, text) {
    const key = await crypto.subtle.importKey("raw", rawKey, {name: "HMAC", hash: "SHA-256"}, false, ["sign"]);
    return base64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(text))));
  }

  async function deriveRoot(secret) {
    if (typeof secret !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(secret)) throw new Error("Invalid bridge secret.");
    const raw = fromBase64url(secret);
    const [gateBytes, auth, psk] = await Promise.all([
      hkdf(raw, ROOT_SALT, "gate", 32),
      hkdf(raw, ROOT_SALT, "auth", 32),
      hkdf(raw, ROOT_SALT, "psk", 32),
    ]);
    return {gate: base64url(gateBytes), auth, psk};
  }

  /**
   * From the address's own random secret: reg, which registers this browser's address with the
   * reflector, and addr, its SHA-256, which the address carries.
   */
  async function deriveAddress(secret) {
    if (typeof secret !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(secret)) throw new Error("Invalid address secret.");
    const reg = base64url(await hkdf(fromBase64url(secret), ROOT_SALT, "reg", 32));
    const addr = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(reg))));
    return {reg, addr};
  }

  const bannerMac = (auth, connId, bPk) => hmacBase64url(auth, `${BANNER_CONTEXT}|${connId}|${bPk}`);

  async function derivePairKeys(dh, psk, connId, reqId, cPk, bPk, context = REQ_CONTEXT, info = KEYS_INFO) {
    const salt = `${context}|${connId}|${reqId}|${cPk}|${bPk}`;
    const okm = await hkdf(concat(dh, psk), salt, info, 88);
    const [reqKey, resKey] = await Promise.all([
      crypto.subtle.importKey("raw", okm.slice(0, 32), "AES-GCM", false, ["decrypt"]),
      crypto.subtle.importKey("raw", okm.slice(44, 76), "AES-GCM", false, ["encrypt"]),
    ]);
    return {reqKey, reqIv: okm.slice(32, 44), resKey, resIv: okm.slice(76, 88)};
  }

  // ---- Paired machines (v4); plugin/crypto.ts explains the scheme. ----
  const V4_REQ = "amp-browser-bridge-v4|req";
  const V4_KEYS = "amp-browser-bridge-v4|keys";
  const V4_MACHINE = "amp-browser-bridge-v4|machine";
  const V4_PROOF = "amp-browser-bridge-v4|proof";
  const V4_CODE = "amp-browser-bridge-v4|code";
  const P256 = {name: "ECDH", namedCurve: "P-256"};

  /** A new long-term identity (or a machine key Chrome hands out): the private JWK to store. */
  async function generateIdentity() {
    const pair = await crypto.subtle.generateKey(P256, true, ["deriveBits"]);
    return crypto.subtle.exportKey("jwk", pair.privateKey);
  }

  /** The uncompressed public key of a private JWK, base64url, as machines send theirs. */
  function publicKeyOf(jwk) {
    return base64url(concat(new Uint8Array([4]), fromBase64url(jwk.x), fromBase64url(jwk.y)));
  }

  async function loadIdentity(jwk) {
    const privateKey = await crypto.subtle.importKey("jwk", {kty: "EC", crv: "P-256", d: jwk.d, x: jwk.x, y: jwk.y}, P256, false, ["deriveBits"]);
    const y = fromBase64url(jwk.y);
    // Compressed, so the address stays short: 02 or 03 for y's parity, then x.
    const pk = concat(new Uint8Array([y[31] & 1 ? 3 : 2]), fromBase64url(jwk.x));
    return {privateKey, pk};
  }

  async function ecdh(privateKey, publicKeyB64) {
    const peer = await crypto.subtle.importKey("raw", fromBase64url(publicKeyB64), P256, false, []);
    return new Uint8Array(await crypto.subtle.deriveBits({name: "ECDH", public: peer}, privateKey, 256));
  }

  const relaySuffix = (relay) => {
    const norm = relay ? normalizeRelay(relay) : DEFAULT_RELAY;
    return norm === DEFAULT_RELAY ? "" : `@${norm}`;
  };
  const addressBody = (gate, identity) => base64url(concat(fromBase64url(gate), identity.pk));
  /** Lets a machine find this browser and ask to pair; not a credential. */
  const formatAddress = (gate, identity, relay) => `abb2a_${addressBody(gate, identity)}${relaySuffix(relay)}`;
  /** The orbs credential: the address plus the private key of the machine entry "Orbs". */
  const formatOrbsKey = (gate, identity, relay, machineKey) => `abb2o_${addressBody(gate, identity)}${machineKey}${relaySuffix(relay)}`;

  /** The machine's pairing key: HKDF(ECDH(B, M)). */
  async function machinePsk(identity, machinePk) {
    return hkdf(await ecdh(identity.privateKey, machinePk), V4_MACHINE, "psk", 32);
  }

  async function pairingCode(identity, machinePk) {
    const h = new Uint8Array(await crypto.subtle.digest("SHA-256", concat(encoder.encode(`${V4_CODE}|`), identity.pk, fromBase64url(machinePk))));
    const n = String(new DataView(h.buffer).getUint32(0) % 1_000_000).padStart(6, "0");
    return `${n.slice(0, 3)} ${n.slice(3)}`;
  }

  async function machineId(machinePk) {
    return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", fromBase64url(machinePk)))).slice(0, 16);
  }

  /**
   * Creates one WebSocket connection's ephemeral P-256 session. Its private key is non-extractable
   * and lives only in memory for the life of this socket. If the system wall clock jumps backwards,
   * the session permanently expires (`expired: true`) so the caller reconnects and rotates `conn_id`.
   * A request opens as a paired-machine request (v4, keyed with `identity`) or, from plugins
   * before pairing, as a request under the old shared key (`legacy: true`).
   */
  async function createSession(root, identity, reg) {
    const pair = await crypto.subtle.generateKey({name: "ECDH", namedCurve: "P-256"}, false, ["deriveBits"]);
    const bPk = base64url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
    const connId = base64url(crypto.getRandomValues(new Uint8Array(16)));
    const sig = await bannerMac(root.auth, connId, bPk);
    /** reqId -> effective wall timestamp when accepted; retained for >2x the request window. */
    const seen = new Map();
    let anchorWall = 0;
    let anchorMono = 0;
    let lastMonoNow = 0;
    let expired = false;

    async function openRequest(envelope, now = Date.now(), monoNow = performance.now()) {
      if (expired) return {expired: true};
      if (monoNow < lastMonoNow) monoNow = lastMonoNow;
      lastMonoNow = monoNow;
      if (anchorWall === 0) {
        anchorWall = now;
        anchorMono = monoNow;
      } else {
        const expectedWall = anchorWall + (monoNow - anchorMono);
        // Backward wall-clock rollback (even after idle monotonic advance) expires the session.
        if (now + CLOCK_ROLLBACK_TOLERANCE_MS < expectedWall) {
          expired = true;
          return {expired: true};
        }
        // Forward wall-clock jump (e.g. `performance.now()` paused during macOS sleep) safely re-anchors.
        if (now > expectedWall) {
          anchorWall = now;
          anchorMono = monoNow;
        }
      }
      const effectiveNow = Math.max(now, anchorWall + (monoNow - anchorMono));

      if (!envelope || typeof envelope !== "object") return null;
      const {req_id: reqId, c_pk: cPk, ct} = envelope;
      if (typeof reqId !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(reqId)) return null;
      if (typeof cPk !== "string" || !/^[A-Za-z0-9_-]{87}$/.test(cPk)) return null;
      if (typeof ct !== "string" || ct.length < 22) return null;

      let peer, dh;
      try {
        peer = await crypto.subtle.importKey("raw", fromBase64url(cPk), P256, false, []);
        dh = new Uint8Array(await crypto.subtle.deriveBits({name: "ECDH", public: peer}, pair.privateKey, 256));
      } catch {
        return null;
      }

      const reqAad = encoder.encode(`c2b|${connId}|${reqId}`);
      const open = async (k) => JSON.parse(decoder.decode(await crypto.subtle.decrypt({name: "AES-GCM", iv: k.reqIv, additionalData: reqAad}, k.reqKey, fromBase64url(ct))));
      let keys;
      let plain;
      let legacy = false;
      // A paired machine's request: keys from ECDH(c, b) and ECDH(c, B), so only this identity reads it.
      if (identity) {
        try {
          const dh2 = new Uint8Array(await crypto.subtle.deriveBits({name: "ECDH", public: peer}, identity.privateKey, 256));
          keys = await derivePairKeys(concat(dh, dh2), new Uint8Array(0), connId, reqId, cPk, bPk, V4_REQ, V4_KEYS);
          plain = await open(keys);
          if (plain?.v !== 4 || typeof plain.machine !== "string" || !/^[A-Za-z0-9_-]{87}$/.test(plain.machine) || typeof plain.proof !== "string") plain = null;
        } catch {
          plain = null;
        }
      }
      // Otherwise a plugin from before pairing, under the old shared key.
      if (!plain) {
        keys = await derivePairKeys(dh, root.psk, connId, reqId, cPk, bPk);
        try {
          plain = await open(keys);
          legacy = true;
        } catch {
          return null;
        }
      }

      if (!plain || typeof plain.at !== "number" || Math.abs(now - plain.at) > REQUEST_WINDOW_MS) return null;
      for (const [id, seenEffective] of seen) {
        if (effectiveNow - seenEffective > 2 * REQUEST_WINDOW_MS + 60_000) seen.delete(id);
      }
      if (seen.has(reqId)) return null;
      seen.set(reqId, effectiveNow);

      return {
        request: {
          at: plain.at,
          thread: typeof plain.thread === "string" ? plain.thread : "",
          method: typeof plain.method === "string" ? plain.method : "GET",
          path: typeof plain.path === "string" ? plain.path : "/",
          body: typeof plain.body === "string" ? plain.body : "",
        },
        legacy,
        // Who the request says it is from; trust it only once checkProof passes with that machine's psk.
        machine: legacy ? null : {pk: plain.machine, name: typeof plain.name === "string" ? plain.name.slice(0, 60) : ""},
        async checkProof(psk) {
          if (legacy) return false;
          return (await hmacBase64url(psk, `${V4_PROOF}|${connId}|${reqId}|${cPk}`)) === plain.proof;
        },
        async sealResponse(status, body) {
          const resAad = encoder.encode(`b2c|${connId}|${reqId}`);
          const payload = encoder.encode(JSON.stringify({status, body}));
          const enc = await crypto.subtle.encrypt({name: "AES-GCM", iv: keys.resIv, additionalData: resAad}, keys.resKey, payload);
          return base64url(new Uint8Array(enc));
        },
      };
    }

    return {
      gate: root.gate,
      reg,
      banner: {conn_id: connId, b_pk: bPk, sig},
      openRequest,
    };
  }

  globalThis.BridgeCrypto = {
    DEFAULT_RELAY,
    normalizeRelay,
    wsURL,
    generateSecret,
    formatKey,
    parseKey,
    deriveRoot,
    deriveAddress,
    createSession,
    generateIdentity,
    loadIdentity,
    publicKeyOf,
    formatAddress,
    formatOrbsKey,
    machinePsk,
    machineId,
    pairingCode,
  };
})();
