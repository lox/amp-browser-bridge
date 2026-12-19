// The setup and status checklist. Polls the service worker's state and lets you copy
// this browser's address and orbs key (without ever rendering the secret on screen) or point at a custom reflector.
// Below it, every Amp tab and every paired machine, with what each may do; the popup covers only its own tab.
const $ = (id) => document.getElementById(id);
const escape = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** A template whose interpolated values are escaped; the literal parts are trusted markup. */
const html = (strings, ...values) => strings.reduce((out, s, i) => out + escape(values[i - 1]) + s);

let editingRelay = false;
let listsShown = "";
let copyTimer = null;

function step(id, status, detail) {
  $(id).className = `step ${status}`;
  $(id).querySelector(".detail").innerHTML = detail;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {}
  const area = document.createElement("textarea");
  area.value = text;
  area.style.cssText = "position:fixed;opacity:0;pointer-events:none";
  document.body.append(area);
  try {
    area.select();
    document.execCommand("copy");
  } finally {
    area.remove();
  }
}

function render(s) {
  if (s.ok === false) {
    $("relayError").textContent = s.error || "Invalid reflector URL.";
    $("relayError").classList.remove("hidden");
  }

  if (s.connected) {
    step("relay", "ok", html`Connected end-to-end encrypted through <code>${s.relay}</code>.`);
  } else if (s.bridgeError) {
    step("relay", "fail", html`<p class="error">${s.bridgeError}</p>`);
  } else {
    step("relay", "wait", html`Connecting to <code>${s.relay}</code>…`);
  }
  $("reconnect").classList.toggle("hidden", !!s.connected);
  $("relayForm").classList.toggle("hidden", !editingRelay);
  $("resetRelay").classList.toggle("hidden", s.relay === s.defaultRelay);
  if (!editingRelay) $("relayInput").value = s.relay || "";

  const machines = s.machines ?? [];
  const paired = machines.filter((m) => m.kind === "machine");
  const orbs = machines.find((m) => m.kind === "orbs");
  const legacy = machines.find((m) => m.kind === "legacy");
  const used = paired.length || orbs?.lastUsed;
  const PAIR = `<b>Runners and other machines</b> pair one by one: click <b>Copy browser address</b> (not a secret) and give it to
    an Amp thread on that machine. Chrome then asks you to allow it in the toolbar popup.
    <b>Orbs</b> share the orbs key, a secret: click <b>Copy orbs key</b> and save it as your personal Amp secret
    <code>BROWSER_BRIDGE_KEY</code>. New machines and orbs start read only; change that under Machines below.`;
  const OLD = legacy ? `<p>This browser still accepts the old shared setup key, with clicks and typing allowed.
    Once your machines are paired and orbs use the orbs key, revoke <b>Old shared setup key</b> under Machines below.</p>` : "";
  if (s.pairRequests?.length) step("amp", "wait", html`${s.pairRequests[0].name} is asking to pair. Open the toolbar popup to allow or deny it.`);
  else if (used) step("amp", "ok", html`Paired: ${[...paired.map((m) => m.name), ...(orbs?.lastUsed ? ["orbs"] : [])].join(", ")}.` + OLD);
  else if (legacy && s.everUsed) step("amp", "ok", `Amp uses the old shared setup key. ${PAIR}` + OLD);
  else step("amp", "", PAIR);
  $("copyAddress").classList.toggle("primary", !used);
  $("copyKey").classList.toggle("hidden", !legacy);

  const TODO_LEND = `Open the page you want help with, click the Amp Browser Bridge icon in Chrome's toolbar
    (pin it from the puzzle-piece menu), and choose <b>Lend this tab</b>. Then ask Amp about it.`;
  const [waiting] = s.handoffs;
  const lent = s.tabs.filter((t) => !t.opened);
  const [one] = lent;
  if (waiting) step("lent", "wait", html`Amp is waiting for you in one of its tabs: ${waiting.message}`);
  else if (lent.length > 1) step("lent", "ok", html`${lent.length} tabs lent: ${lent.map((t) => t.title || t.url).join(", ")}`);
  else if (one) step("lent", "ok", html`Lent ${one.access === "read" ? "read only" : "with clicks and typing allowed"}: ${one.title || one.url}`);
  else step("lent", "", TODO_LEND);

  // Rebuilt only when they change, so polling doesn't take focus off their buttons.
  const lists = JSON.stringify([s.tabs, s.handoffs, s.machines, s.openingMode, Math.floor(Date.now() / 60_000)]);
  if (lists !== listsShown) {
    listsShown = lists;
    $("ampTabs").replaceChildren(...s.tabs.map((t) => tabRow(t, s.handoffs.find((h) => h.tabId === t.tabId))));
    $("machines").replaceChildren(...(s.machines ?? []).map(machineRow));
    $("canOpen").checked = !!s.openingMode;
    $("backgroundMode").classList.toggle("hidden", !s.openingMode);
    $("advancedTabs").checked = s.openingMode === "advanced";
  }
}

function button(text, onclick) {
  const b = document.createElement("button");
  b.textContent = text;
  b.onclick = onclick;
  return b;
}

/** The site an access setting names, without its scheme. */
const siteName = (site) => (site || "").replace(/^https?:\/\//, "");

/** "5 min ago" for a time in the past, or "never". */
function ago(at) {
  if (!at) return "never";
  const min = Math.round((Date.now() - at) / 60_000);
  return min < 1 ? "just now" : min < 60 ? `${min} min ago` : min < 48 * 60 ? `${Math.round(min / 60)} h ago` : `${Math.round(min / 1440)} days ago`;
}

/** An Amp tab: its page, its site or who opened it, and Show. Continue is in the popup on that tab. */
function tabRow(t, waiting) {
  const li = document.createElement("li");
  li.dataset.tab = t.tabId;
  li.classList.toggle("wait", !!waiting);
  const text = document.createElement("div");
  text.className = "title";
  text.textContent = waiting ? `Amp needs you: ${waiting.message}` : t.title || t.url;
  text.title = t.url;
  const sub = document.createElement("div");
  sub.className = "site muted";
  sub.textContent = [t.opened ? "Opened by Amp" : siteName(t.site), t.mode === "advanced" ? "Advanced" : "Standard", t.access === "read" ? "read only" : t.access === "any" ? "any site" : ""].filter(Boolean).join(" · ");
  const info = document.createElement("div");
  info.append(text, sub);
  li.append(info, button("Show", () => chrome.runtime.sendMessage({action: "showTab", tabId: t.tabId})));
  return li;
}

/** A paired machine: when it was last used, what it may do, and Revoke. */
function machineRow(m) {
  const li = document.createElement("li");
  li.dataset.machine = m.id;
  const info = document.createElement("div");
  const name = document.createElement("div");
  name.className = "title";
  name.textContent = m.name;
  const sub = document.createElement("div");
  sub.className = "site muted";
  sub.textContent = `${m.kind === "orbs" ? "Every orb with the orbs key · " : m.kind === "legacy" ? "Anything with the old key · " : ""}${m.lastUsed ? `used ${ago(m.lastUsed)}` : "not used yet"}`;
  info.append(name, sub);
  const access = document.createElement("div");
  access.className = "access";
  access.setAttribute("role", "group");
  access.setAttribute("aria-label", `What ${m.name} may do`);
  for (const [value, label] of [["read", "Read only"], ["act", "Can act"]]) {
    const b = button(label, () => ask({action: "machineAccess", id: m.id, access: value}));
    b.dataset.access = value;
    b.setAttribute("aria-pressed", String(m.access === value));
    access.append(b);
  }
  const revoke = button(m.kind === "orbs" ? "New key" : "Revoke", () => ask({action: "revokeMachine", id: m.id}));
  revoke.title = m.kind === "orbs" ? "Give orbs a new key; orbs with the old one stop working" : `Stop ${m.name} from using this browser`;
  li.append(info, access, revoke);
  return li;
}

const ask = (message) => chrome.runtime.sendMessage(message).then(render);

$("toggleRelay").onclick = (event) => {
  event.preventDefault();
  editingRelay = !editingRelay;
  $("relayError").classList.add("hidden");
  $("relayForm").classList.toggle("hidden", !editingRelay);
  if (editingRelay) $("relayInput").focus();
};

function saveRelay(value) {
  $("relayError").classList.add("hidden");
  chrome.runtime.sendMessage({action: "setRelay", relay: value}).then((s) => {
    if (s.ok !== false) editingRelay = false;
    render(s);
  });
}

$("saveRelay").onclick = () => saveRelay($("relayInput").value);
$("relayInput").onkeydown = (event) => event.key === "Enter" && saveRelay($("relayInput").value);
$("resetRelay").onclick = () => saveRelay("");
$("reconnect").onclick = () => ask({action: "reconnect"});
$("canOpen").onchange = $("advancedTabs").onchange = () => ask({action: "openTabs", enabled: $("canOpen").checked, advanced: $("advancedTabs").checked});

/** Copies a value the extension hands out, without ever rendering it on the page. */
function copyButton(id, action, field, note) {
  $(id).onclick = async () => {
    const s = await chrome.runtime.sendMessage({action});
    if (s[field]) {
      await copyText(s[field]);
      clearTimeout(copyTimer);
      $("copyNote").textContent = note;
      copyTimer = setTimeout(() => ($("copyNote").textContent = ""), 3000);
    }
    render(s);
  };
}
copyButton("copyAddress", "address", "address", "Copied. Give it to an Amp thread on the machine to pair.");
copyButton("copyOrbsKey", "orbsKey", "orbsKey", "Copied. Save it as the secret BROWSER_BRIDGE_KEY.");
copyButton("copyKey", "setupKey", "setupKey", "Copied.");

ask({action: "state"});
setInterval(() => ask({action: "state"}), 1500);
