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

/** A row for a tab Amp uses other than this one: its page, a thread, Continue while Amp waits there, and Show. */
function tabRow({tabId, title, url, thread, waiting, extra = []}) {
  const li = document.createElement("li");
  li.dataset.tab = tabId;
  li.classList.toggle("wait", !!waiting);
  const text = document.createElement("div");
  text.className = "title";
  text.textContent = waiting ? `Amp needs you: ${waiting.message}` : title || url;
  text.title = url;
  const info = document.createElement("div");
  info.append(text);
  if (thread) info.append(threadLink(thread));
  li.append(info);
  if (waiting) li.append(button("Continue", () => ask({action: "continue", tabId})));
  li.append(button("Show", () => ask({action: "showTab", tabId}).then(() => close())), ...extra);
  return li;
}

function render(s) {
  $("error").textContent = s.ok === false ? s.error : "";
  $("setup").classList.toggle("hidden", s.connected);
  $("reconnect").classList.toggle("hidden", s.connected);
  $("controls").classList.toggle("hidden", !s.connected);
  const handoffs = s.handoffs ?? [];
  const lends = s.lends ?? [];
  const waitingOn = (tabId) => handoffs.find((h) => h.tabId === tabId);
  const here = lends.find((l) => l.tabId === activeTab);
  const hereWaiting = waitingOn(activeTab);

  // This tab.
  $("lend").classList.toggle("hidden", !!hereWaiting);
  $("stop").classList.toggle("hidden", !here);
  $("continue").classList.toggle("hidden", !hereWaiting);
  $("permissions").classList.toggle("hidden", !here);
  if (here) {
    $("allowActions").checked = here.allowActions;
    $("anyOrigin").checked = here.anyOrigin;
    $("origin").textContent = here.site;
    $("lastUsed").replaceChildren(...(here.lastUsedBy ? ["Last used by ", threadLink(here.lastUsedBy)] : ["Not used yet. Any Amp thread can use it."]));
  }

  // Other lent tabs, which you manage from their own popup.
  const others = lends.filter((l) => l.tabId !== activeTab);
  $("others").classList.toggle("hidden", !s.connected || !others.length);
  $("otherTabs").replaceChildren(...others.map((l) => tabRow({tabId: l.tabId, title: l.title, url: l.url, thread: l.lastUsedBy, waiting: waitingOn(l.tabId)})));

  // Amp's own tabs.
  $("agent").classList.remove("hidden");
  $("allowAgentTabs").checked = !!s.agentTabs?.enabled;
  const tabs = s.agentTabs?.tabs ?? [];
  $("closeAgentTabs").classList.toggle("hidden", tabs.length < 2);
  $("agentTabs").replaceChildren(...tabs.map((t) => tabRow({
    tabId: t.tab, title: t.title, url: t.url, thread: t.thread, waiting: waitingOn(t.tab),
    extra: [button("Close", () => ask({action: "closeAgentTab", tabId: t.tab}))],
  })));

  const shortDisconnect = s.bridgeError?.startsWith("Another browser") ? "Connected in another browser." : "Cannot reach reflector.";
  const elsewhere = handoffs.find((h) => h.lent && h.tabId !== activeTab);
  const [state, status, detail] = !s.connected
    ? s.bridgeError ? ["fail", "Disconnected", shortDisconnect] : ["wait", "Connecting…", s.relay || ""]
    : hereWaiting ? ["wait", "Amp is waiting for you", hereWaiting.message]
    : elsewhere ? ["wait", "Amp is waiting for you in another tab", elsewhere.message]
    : handoffs.length ? ["wait", "Amp is waiting for you in one of its tabs", handoffs[0].message]
    : here ? ["ok", here.allowActions ? "Lent" : "Lent read-only", here.title || here.url]
    : others.length ? ["", "Connected", `This tab isn't lent; ${others.length === 1 ? "1 other tab is" : `${others.length} other tabs are`}.`]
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
$("allowActions").onchange = $("anyOrigin").onchange = () =>
  ask({action: "permissions", tabId: activeTab, allowActions: $("allowActions").checked, anyOrigin: $("anyOrigin").checked});
$("reconnect").onclick = () => ask({action: "reconnect"}).then(() => setTimeout(() => ask({action: "state"}), 800));
$("allowAgentTabs").onchange = () => ask({action: "agentTabs", enabled: $("allowAgentTabs").checked});
$("closeAgentTabs").onclick = () => ask({action: "closeAgentTabs"});
chrome.tabs.query({active: true, currentWindow: true}).then(([tab]) => {
  activeTab = tab?.id ?? null;
  ask({action: "state"});
});
