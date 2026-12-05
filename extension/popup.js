const $ = (id) => document.getElementById(id);

/** The tab the popup was opened on: the popup shows that tab's lend and controls. */
let activeTab = null;

function button(text, onclick) {
  const b = document.createElement("button");
  b.textContent = text;
  b.onclick = onclick;
  return b;
}

function threadLink(thread) {
  const a = document.createElement("a");
  a.className = "thread muted";
  a.textContent = `thread …${thread.slice(-6)}`;
  a.title = thread;
  a.href = `https://ampcode.com/threads/${thread}`;
  a.target = "_blank";
  return a;
}

/** The site an access setting names, without its scheme. */
const siteName = (site) => (site || "").replace(/^https?:\/\//, "");

/** A row for another Amp tab: its page, its site or who opened it, Continue while Amp waits there, and Show. */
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
  sub.textContent = t.opened ? "Opened by Amp" : siteName(t.site);
  const info = document.createElement("div");
  info.append(text, sub);
  li.append(info);
  if (waiting) li.append(button("Continue", () => ask({action: "continue", tabId: t.tabId})));
  li.append(button("Show", () => ask({action: "showTab", tabId: t.tabId}).then(() => close())));
  return li;
}

/** "5 min ago" for a time in the past, or "never". */
function ago(at) {
  if (!at) return "never";
  const min = Math.round((Date.now() - at) / 60_000);
  return min < 1 ? "just now" : min < 60 ? `${min} min ago` : min < 48 * 60 ? `${Math.round(min / 60)} h ago` : `${Math.round(min / 1440)} days ago`;
}

/** A machine asking to pair: its name, the code to compare, Allow and Deny. */
function pairRow(r) {
  const li = document.createElement("li");
  li.dataset.machine = r.id;
  const info = document.createElement("div");
  const name = document.createElement("div");
  name.className = "title";
  name.textContent = r.name;
  const code = document.createElement("div");
  code.className = "code";
  code.textContent = r.code;
  info.append(name, code);
  const allow = button("Allow", () => ask({action: "allowMachine", id: r.id}));
  allow.className = "primary";
  li.append(info, allow, button("Deny", () => ask({action: "denyMachine", id: r.id})));
  return li;
}

/** A paired machine: when it was last used, what it may do, and Revoke. */
function machineRow(m) {
  const li = document.createElement("li");
  li.className = "machine";
  li.dataset.machine = m.id;
  const info = document.createElement("div");
  const name = document.createElement("div");
  name.className = "title";
  name.textContent = m.name;
  const sub = document.createElement("div");
  sub.className = "site muted";
  sub.textContent = `${m.kind === "orbs" ? "Every orb with the orbs key · " : m.kind === "legacy" ? "Anything with the old key · " : ""}${m.lastUsed ? `used ${ago(m.lastUsed)}` : "not used yet"}`;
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
  info.append(name, sub, access);
  const revoke = button(m.kind === "orbs" ? "New key" : "Revoke", () => ask({action: "revokeMachine", id: m.id}));
  revoke.title = m.kind === "orbs" ? "Give orbs a new key; orbs with the old one stop working" : `Stop ${m.name} from using this browser`;
  li.append(info, revoke);
  return li;
}

function render(s) {
  $("error").textContent = s.ok === false ? s.error : "";
  $("setup").classList.toggle("hidden", s.connected);
  $("reconnect").classList.toggle("hidden", s.connected);
  // Stop lending and Close tab are local, so they show while disconnected too.
  $("controls").classList.toggle("hidden", !s.connected && !(s.tabs ?? []).some((t) => t.tabId === activeTab));
  // Local, so it works while disconnected too: turning off tabs Amp opened, and Show.
  $("amp").classList.remove("hidden");
  const handoffs = s.handoffs ?? [];
  const tabs = s.tabs ?? [];
  const waitingOn = (tabId) => handoffs.find((h) => h.tabId === tabId);
  const here = tabs.find((t) => t.tabId === activeTab);
  const hereWaiting = waitingOn(activeTab);

  // This tab.
  // Lending again keeps a tab Amp opened, or moves a lent tab's site to the page it is on now.
  $("lend").textContent = !here ? "Lend this tab" : here.opened ? "Keep this tab" : "Lend on this site";
  $("lend").classList.toggle("hidden", !!here && !here.opened && here.onSite);
  $("lendHint").classList.toggle("hidden", !!here);
  $("continue").classList.toggle("hidden", !hereWaiting);
  $("stop").classList.toggle("hidden", !here);
  $("here").classList.toggle("hidden", !here);
  if (here) {
    $("stop").textContent = here.opened ? "Close tab" : "Stop lending";
    $("siteAccess").textContent = siteName(here.site);
    $("siteAccess").title = `Only ${here.site}`;
    for (const b of $("access").querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.access === here.access));
    $("lastUsed").replaceChildren(
      ...(here.opened ? ["Amp opened this tab, so it closes after 10 idle minutes. "] : []),
      ...(here.lastUsedBy ? ["Last used by ", threadLink(here.lastUsedBy)] : ["Not used yet."]),
    );
  }

  // Machines asking to pair, and the machines paired.
  const requests = s.pairRequests ?? [];
  $("pairing").classList.toggle("hidden", !requests.length);
  $("pairRequests").replaceChildren(...requests.map(pairRow));
  const machines = s.machines ?? [];
  $("machinesSection").classList.toggle("hidden", !machines.length);
  $("machines").replaceChildren(...machines.map(machineRow));

  // Every other Amp tab.
  const others = tabs.filter((t) => t.tabId !== activeTab);
  $("ampTabs").replaceChildren(...others.map((t) => tabRow(t, waitingOn(t.tabId))));
  $("canOpen").checked = !!s.canOpen;

  const shortDisconnect = s.bridgeError?.startsWith("Another browser") ? "Connected in another browser." : "Cannot reach reflector.";
  const elsewhere = handoffs.find((h) => h.tabId !== activeTab);
  const [state, status, detail] = !s.connected
    ? s.bridgeError ? ["fail", "Disconnected", shortDisconnect] : ["wait", "Connecting…", s.relay || ""]
    : hereWaiting ? ["wait", "Amp is waiting for you", hereWaiting.message]
    : elsewhere ? ["wait", "Amp is waiting for you in another tab", elsewhere.message]
    : requests.length ? ["wait", requests.length === 1 ? `${requests[0].name} asks to pair` : `${requests.length} machines ask to pair`, "Check the code matches Amp."]
    : here ? ["ok", here.access === "read" ? "Lent read only" : here.opened ? "Opened by Amp" : "Lent", here.title || here.url]
    : others.length ? ["", "Connected", `This tab isn't lent; ${others.length === 1 ? "1 other tab is in Amp" : `${others.length} other tabs are in Amp`}.`]
    : ["", "Connected", "No tab lent."];
  $("head").className = state;
  $("status").textContent = status;
  $("detail").textContent = detail;
  $("detail").title = detail;
}

const ask = (message) => chrome.runtime.sendMessage(message).then(render);

/** Focuses the setup page if it is already open, rather than opening another. */
async function openSetup() {
  const url = chrome.runtime.getURL("setup.html");
  const [tab] = await chrome.tabs.query({url});
  if (tab) {
    await chrome.tabs.update(tab.id, {active: true});
    await chrome.windows.update(tab.windowId, {focused: true});
  } else await chrome.tabs.create({url});
  close();
}

$("openSetup").onclick = $("setupLink").onclick = (event) => {
  event.preventDefault();
  openSetup();
};
$("lend").onclick = () => ask({action: "lend", tabId: activeTab, keep: $("lend").textContent === "Keep this tab"});
$("stop").onclick = () => ask({action: "stop", tabId: activeTab});
$("continue").onclick = () => ask({action: "continue", tabId: activeTab});
for (const b of $("access").querySelectorAll("button")) b.onclick = () => ask({action: "access", tabId: activeTab, access: b.dataset.access});
$("reconnect").onclick = () => ask({action: "reconnect"}).then(() => setTimeout(() => ask({action: "state"}), 800));
$("canOpen").onchange = () => ask({action: "openTabs", enabled: $("canOpen").checked});
chrome.tabs.query({active: true, currentWindow: true}).then(([tab]) => {
  activeTab = tab?.id ?? null;
  ask({action: "state"});
});
