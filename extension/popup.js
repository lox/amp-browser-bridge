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
  a.className = "thread";
  a.textContent = `thread …${thread.slice(-6)}`;
  a.title = thread;
  a.href = `https://ampcode.com/threads/${thread}`;
  a.target = "_blank";
  return a;
}

/** The site an access setting names, without its scheme. */
const siteName = (site) => (site || "").replace(/^https?:\/\//, "");

/** The host of a URL, or "" when it has none. */
const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
};

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** Another Amp tab where Amp waits for you: what it asks, Continue, and Show. The rest are on the setup page. */
function waitRow(t, waiting) {
  const li = document.createElement("li");
  li.dataset.tab = t.tabId;
  const text = document.createElement("div");
  text.className = "title";
  text.textContent = `Amp needs you: ${waiting.message}`;
  text.title = t.url;
  const sub = document.createElement("div");
  sub.className = "muted small ell";
  sub.textContent = t.title || siteName(t.site);
  const info = document.createElement("div");
  info.append(text, sub);
  li.append(info, button("Continue", () => ask({action: "continue", tabId: t.tabId})), button("Show", () => ask({action: "showTab", tabId: t.tabId}).then(() => close())));
  return li;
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
  li.append(info, button("Deny", () => ask({action: "denyMachine", id: r.id})), allow);
  return li;
}

/** The footer's count of other Amp tabs (when there are any) and machines, naming how many machines may act. */
function summary(others, machines) {
  const acting = machines.filter((m) => m.access === "act").length;
  const parts = [...(others ? [plural(others, "tab", "tabs")] : []), plural(machines.length, "machine", "machines")];
  const warn = document.createElement("span");
  warn.className = "warn";
  warn.textContent = acting ? ` · ${acting} can act` : "";
  return [parts.join(" · "), warn];
}

function render(s) {
  $("error").textContent = s.ok === false ? s.error : "";
  $("setup").classList.toggle("hidden", s.connected);
  $("reconnect").classList.toggle("hidden", s.connected);
  const handoffs = s.handoffs ?? [];
  const tabs = s.tabs ?? [];
  const waitingOn = (tabId) => handoffs.find((h) => h.tabId === tabId);
  const here = tabs.find((t) => t.tabId === activeTab.id);
  const hereWaiting = waitingOn(activeTab.id);

  // This tab. Stop lending and Close tab are local, so they show while disconnected too.
  $("controls").classList.toggle("hidden", !s.connected && !here);
  $("controls").classList.toggle("unlent", !here);
  $("mode").classList.toggle("hidden", !!here);
  $("hereTitle").textContent = here?.title || activeTab.title || "This tab";
  $("hereTitle").title = here?.url || activeTab.url || "";
  // Lending again keeps a tab Amp opened, or moves a lent tab's site to the page it is on now.
  $("lend").textContent = !here ? "Lend this tab" : here.opened ? "Keep this tab" : "Lend on this site";
  $("lend").classList.toggle("hidden", !!here && !here.opened && here.onSite);
  $("lend").classList.toggle("primary", !here);
  $("waitNote").classList.toggle("hidden", !hereWaiting);
  $("waitText").textContent = hereWaiting?.message ?? "";
  $("stop").classList.toggle("hidden", !here);
  $("here").classList.toggle("hidden", !here);
  if (here) {
    if ($("advanced").ariaPressed === "true") chooseMode($("standard"));
    $("stop").textContent = here.opened ? "Close tab" : "Stop lending";
    $("siteAccess").textContent = siteName(here.site);
    $("siteAccess").title = `Only ${here.site}`;
    for (const b of $("access").querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.access === here.access));
    $("lastUsed").replaceChildren(
      here.mode === "advanced" ? "Advanced · " : "Standard · ",
      ...(here.opened ? ["Closes after 10 idle min"] : here.lastUsedBy ? ["Used by ", threadLink(here.lastUsedBy)] : ["Not used yet"]),
    );
  } else $("lastUsed").textContent = `${hostOf(activeTab.url) || "This tab"} · not lent`;

  // Machines asking to pair.
  const requests = s.pairRequests ?? [];
  $("pairing").classList.toggle("hidden", !requests.length);
  $("pairRequests").replaceChildren(...requests.map(pairRow));

  // Other Amp tabs only while Amp waits on one; Manage lists them all.
  const others = tabs.filter((t) => t.tabId !== activeTab.id);
  $("ampTabs").replaceChildren(...others.filter((t) => waitingOn(t.tabId)).map((t) => waitRow(t, waitingOn(t.tabId))));
  $("summary").replaceChildren(...summary(others.length, s.machines ?? []));

  const shortDisconnect = s.bridgeError?.startsWith("Another browser") ? "Connected in another browser." : "Cannot reach reflector.";
  const elsewhere = handoffs.find((h) => h.tabId !== activeTab.id);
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

$("openSetup").onclick = $("manage").onclick = () => openSetup();
const standardHint = $("modeHint").textContent;
const choices = $("mode").querySelectorAll("button");
function chooseMode(choice) {
  for (const b of choices) b.ariaPressed = String(b === choice);
  $("modeHint").textContent = choice.id === "advanced" ? "Full controls and screenshots. Chrome shows a debugging banner." : standardHint;
}
for (const choice of choices) choice.onclick = () => chooseMode(choice);
$("lend").onclick = () => ask({action: "lend", tabId: activeTab.id, mode: $("mode").querySelector('[aria-pressed="true"]').id, keep: $("lend").textContent === "Keep this tab"});
$("stop").onclick = () => ask({action: "stop", tabId: activeTab.id});
$("continue").onclick = () => ask({action: "continue", tabId: activeTab.id});
for (const b of $("access").querySelectorAll("button")) b.onclick = () => ask({action: "access", tabId: activeTab.id, access: b.dataset.access});
$("reconnect").onclick = () => ask({action: "reconnect"}).then(() => setTimeout(() => ask({action: "state"}), 800));
chrome.tabs.query({active: true, currentWindow: true}).then(([tab]) => {
  activeTab = {id: tab?.id ?? null, title: tab?.title ?? "", url: tab?.url ?? ""};
  ask({action: "state"});
});
