const $ = (id) => document.getElementById(id);

/** The tab the popup was opened on, so Lend this tab hides while Amp waits for you there. */
let activeTab = null;

function button(text, onclick) {
  const b = document.createElement("button");
  b.textContent = text;
  b.onclick = onclick;
  return b;
}

function threadLink(a, thread) {
  a.textContent = `thread …${thread.slice(-6)}`;
  a.title = thread;
  a.href = `https://ampcode.com/threads/${thread}`;
}

/** One lent tab: its page, the thread using it, its own permissions, Continue, Release and Stop lending. */
function lentRow(l, waiting) {
  const li = $("lentRow").content.firstElementChild.cloneNode(true);
  const q = (cls) => li.querySelector(`.${cls}`);
  li.dataset.tab = l.tabId;
  li.classList.toggle("wait", !!waiting);
  q("title").textContent = waiting ? `Amp needs you: ${waiting.message}` : l.title || l.url;
  q("title").title = l.url;
  q("thread").classList.toggle("hidden", !l.thread);
  q("free").classList.toggle("hidden", !!l.thread);
  if (l.thread) {
    q("thread").before("Used by ");
    threadLink(q("thread"), l.thread);
  }
  q("allowActions").checked = l.allowActions;
  q("anyOrigin").checked = l.anyOrigin;
  q("origin").textContent = l.site;
  q("allowActions").onchange = q("anyOrigin").onchange = () =>
    ask({action: "permissions", tabId: l.tabId, allowActions: q("allowActions").checked, anyOrigin: q("anyOrigin").checked});
  q("continue").classList.toggle("hidden", !waiting);
  q("continue").onclick = () => ask({action: "continue", tabId: l.tabId});
  q("show").onclick = () => ask({action: "showTab", tabId: l.tabId}).then(() => close());
  q("release").classList.toggle("hidden", !l.thread);
  q("release").onclick = () => ask({action: "release", tabId: l.tabId});
  q("stop").onclick = () => ask({action: "stop", tabId: l.tabId});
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
  $("lend").classList.toggle("hidden", !!waitingOn(activeTab));
  $("lent").replaceChildren(...lends.map((l) => lentRow(l, waitingOn(l.tabId))));
  $("agent").classList.remove("hidden");
  $("allowAgentTabs").checked = !!s.agentTabs?.enabled;
  const tabs = s.agentTabs?.tabs ?? [];
  $("closeAgentTabs").classList.toggle("hidden", tabs.length < 2);
  $("agentTabs").replaceChildren(...tabs.map((t) => {
    const waiting = waitingOn(t.tab);
    const li = document.createElement("li");
    li.classList.toggle("wait", !!waiting);
    const text = document.createElement("div");
    text.className = "title";
    text.textContent = waiting ? `Amp needs you: ${t.title || t.url}` : t.title || t.url;
    text.title = t.url;
    const thread = document.createElement("a");
    thread.className = "thread muted";
    threadLink(thread, t.thread);
    thread.target = "_blank";
    const info = document.createElement("div");
    info.append(text, thread);
    li.append(info);
    if (waiting) li.append(button("Continue", () => ask({action: "continue", tabId: t.tab})));
    li.append(
      button("Show", () => ask({action: "showTab", tabId: t.tab}).then(() => close())),
      button("Close", () => ask({action: "closeAgentTab", tabId: t.tab})),
    );
    return li;
  }));
  const shortDisconnect = s.bridgeError?.startsWith("Another browser") ? "Connected in another browser." : "Cannot reach reflector.";
  const onLent = handoffs.find((h) => h.lent);
  const [one] = lends;
  const [state, status, detail] = !s.connected
    ? s.bridgeError ? ["fail", "Disconnected", shortDisconnect] : ["wait", "Connecting…", s.relay || ""]
    : onLent ? ["wait", "Amp is waiting for you", onLent.message]
    : handoffs.length ? ["wait", "Amp is waiting for you in one of its tabs", handoffs[0].message]
    : lends.length > 1 ? ["ok", `${lends.length} tabs lent`, lends.map((l) => l.title || l.url).join(", ")]
    : one ? ["ok", one.allowActions ? "Lent" : "Lent read-only", one.title || one.url]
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
$("reconnect").onclick = () => ask({action: "reconnect"}).then(() => setTimeout(() => ask({action: "state"}), 800));
$("allowAgentTabs").onchange = () => ask({action: "agentTabs", enabled: $("allowAgentTabs").checked});
$("closeAgentTabs").onclick = () => ask({action: "closeAgentTabs"});
chrome.tabs.query({active: true, currentWindow: true}).then(([tab]) => {
  activeTab = tab?.id ?? null;
  ask({action: "state"});
});
