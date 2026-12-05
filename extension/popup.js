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

/** Whether a tab's page is on the site its access names (any site counts as on it). */
function onSite(t) {
  if (t.access === "any") return true;
  try {
    const url = new URL(t.url), site = new URL(t.site);
    // A site with a port is an origin (an IP address or localhost); otherwise a registrable domain.
    if (site.port) return url.origin === site.origin;
    return url.protocol === site.protocol && (url.hostname === site.hostname || url.hostname.endsWith(`.${site.hostname}`));
  } catch {
    return true;
  }
}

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

function render(s) {
  $("error").textContent = s.ok === false ? s.error : "";
  $("setup").classList.toggle("hidden", s.connected);
  $("reconnect").classList.toggle("hidden", s.connected);
  $("controls").classList.toggle("hidden", !s.connected);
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
  $("lend").classList.toggle("hidden", !!here && !here.opened && onSite(here));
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
$("lend").onclick = () => ask({action: "lend", tabId: activeTab});
$("stop").onclick = () => ask({action: "stop", tabId: activeTab});
$("continue").onclick = () => ask({action: "continue", tabId: activeTab});
for (const b of $("access").querySelectorAll("button")) b.onclick = () => ask({action: "access", tabId: activeTab, access: b.dataset.access});
$("reconnect").onclick = () => ask({action: "reconnect"}).then(() => setTimeout(() => ask({action: "state"}), 800));
$("canOpen").onchange = () => ask({action: "openTabs", enabled: $("canOpen").checked});
chrome.tabs.query({active: true, currentWindow: true}).then(([tab]) => {
  activeTab = tab?.id ?? null;
  ask({action: "state"});
});
