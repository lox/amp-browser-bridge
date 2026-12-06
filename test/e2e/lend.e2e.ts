// A lend from start to finish, driven over the bridge's HTTP API as two threads: pairing, read-only,
// the site limit and re-lending,
// a worker restart, click and type, overlays, the site limit, stale refs and a handoff.
import { PAGE, api, call as callTool, cdp, check, done, evaluate, pageTarget, targets, message, pair, refOf, restartWorker, trustedClick, until, wakeWorker, showTab } from './lib'

const A = 'T-00000000-0000-0000-0000-00000000000a', B = 'T-00000000-0000-0000-0000-00000000000b'
let { send: sw } = await wakeWorker()
await pair()
check('extension pairs and connects', await until(async () => (await api('/status', null)).extension_connected))

const tabId = await evaluate(sw, `chrome.tabs.query({url: '${PAGE}/*'}).then(t => t[0].id)`)
// Every page tool names its Amp tab.
const call = (thread: string, tool: string, args: object = {}) => callTool(thread, tool, { tab: tabId, ...args })
// A person lends the tab they're looking at; Chrome drops input to a tab that was never shown.
await showTab(`${PAGE}/`)
{
  // Chrome won't attach to a page holding another extension's frame; the popup says what to do.
  const pg = cdp((await pageTarget()).webSocketDebuggerUrl)
  // Chromium can open the first page before the other extension's content script is ready.
  await pg('Page.reload')
  // Loaded as Chrome sees it, not only in the DOM. An extension's frame runs out of process, so Chrome
  // lists it as a target of its own rather than in the page's frame tree.
  const frame = async () => (await targets()).some((t) => t.type === 'iframe' && t.url.startsWith('chrome-extension://'))
  await until(async () => { await pg('Runtime.evaluate', { expression: `document.getElementById("other-extension-frame") || postMessage('other-extension-frame', '*')` }); return frame() })
  const refused = await message({ action: 'lend', tabId })
  check("lending a page with another extension's frame explains why", refused.ok === false && /Another extension, such as a password manager/.test(refused.error), refused.error)
  await pg('Runtime.evaluate', { expression: `postMessage('other-extension-frame-remove', '*')` })
  await until(async () => !(await frame()))
}
await message({ action: 'lend', tabId: tabId })
const lent = async () => (await api('/status', null)).tabs?.find((t: any) => t.tab === tabId)
const st = await lent()
check('a new lend allows actions, limited to its site', st?.url === `${PAGE}/` && st.access === 'site' && st.site === PAGE && st.opened_by_amp === false, st)
// Plugins from before shared Amp tabs leave out tab and read status.tab; with one tab lent, both still work.
check('an older plugin: a call naming no tab uses the one lent tab', (await callTool(A, 'snapshot')).result?.url === `${PAGE}/`)
{
  const old = (await api('/status', null)).tab
  check('an older plugin: status.tab describes the one lent tab', old?.url === `${PAGE}/` && old.allow_actions === true && old.any_origin === false, old)
}
await message({ action: 'access', tabId, access: 'read' })

let snap = (await call(A, 'snapshot')).result
const button = refOf(snap, /button "Press me"/), box = refOf(snap, /textbox "Search"/)
check('snapshot outlines refs', button && box, snap.outline)
check('snapshot hides field contents', !snap.outline.includes('"old"'), snap.outline)
{
  const d = (await call(A, 'describe', { ref: button })).result
  check('describe returns role and name', d?.ref === button && d.role === 'button' && d.name === 'Press me' && d.url === `${PAGE}/`, d)
}
check('read only refuses click', /read only/.test((await call(A, 'click', { ref: button })).error ?? ''))
check('another thread shares the lent tab', !!(await call(B, 'snapshot')).result?.outline)

await message({ action: 'access', tabId, access: 'site' })
// Refs and the lend must survive a service worker restart, in session storage.
await evaluate(sw, 'self.__marker = 1')
;({ send: sw } = await restartWorker())
check('extension reconnects after worker restart', await until(async () => (await api('/status', null)).extension_connected))
check('worker really restarted (marker gone)', (await evaluate(sw, 'typeof self.__marker')) === 'undefined')
const clicked = await call(A, 'click', { ref: button })
check('click with ref from before the restart', clicked.result?.clicked === button, clicked)
snap = (await call(A, 'snapshot')).result
check('page shows the click', snap.outline.includes('"Clicked!"'), snap.outline)

const typed = await call(A, 'type', { ref: refOf(snap, /textbox "Search"/), text: 'hello', submit: true })
check('type with submit', typed.result?.submitted === true, typed)
snap = (await call(A, 'snapshot')).result
check('page shows the submission', snap.outline.includes('"Submitted: hello"'), snap.outline)

{
  const pg = cdp((await pageTarget()).webSocketDebuggerUrl)
  await pg('Runtime.evaluate', { expression: 'document.getElementById("overlay").style.display = "block"' })
  const s1 = (await call(A, 'snapshot')).result
  const covered = await call(A, 'click', { ref: refOf(s1, /button "Covered"/) })
  check('click refused when an overlay covers the element, naming what covers it', /<div#overlay> covers/.test(covered.error ?? '') && !covered.unknown, covered)
  check('overlay received nothing', !(await call(A, 'snapshot')).result.outline.includes('Overlay got it'))
  // A closing dialog/toast (~300ms transition) that clears within the settle window doesn't fail the click.
  await pg('Runtime.evaluate', { expression: 'setTimeout(() => { document.getElementById("overlay").style.display = "none" }, 280)' })
  await call(A, 'click', { ref: refOf((await call(A, 'snapshot')).result, /button "Covered"/) })
  check('click waits briefly for a closing overlay to clear', (await call(A, 'snapshot')).result.outline.includes('"Covered clicked!"'))
  // A sticky bar covering a control's centre still lets a visible uncovered part be clicked.
  await pg('Runtime.evaluate', { expression: '(() => { document.getElementById("out").textContent = "Reset"; const r = document.getElementById("covered").getBoundingClientRect(); const h = document.getElementById("half-cover"); h.style.top = r.top + "px"; h.style.height = Math.ceil(r.height * 0.6) + "px"; h.style.display = "block"; })()' })
  await call(A, 'click', { ref: refOf((await call(A, 'snapshot')).result, /button "Covered"/) })
  check('click reaches the uncovered part when a bar covers the centre', (await call(A, 'snapshot')).result.outline.includes('"Covered clicked!"'))
  // Fallback points never click a nested link inside a shadow root when the approved card's centre is covered.
  await pg('Runtime.evaluate', { expression: '(() => { document.getElementById("out").textContent = "Reset"; const r = document.getElementById("shadow-card").getBoundingClientRect(); const h = document.getElementById("half-cover"); h.style.top = r.top + "px"; h.style.height = "24px"; h.style.display = "block"; })()' })
  const shadowTry = await call(A, 'click', { ref: refOf((await call(A, 'snapshot')).result, /button "Shadow card"/) })
  check('fallback points refuse a nested control inside a shadow root', /covers/.test(shadowTry.error ?? '') && (await call(A, 'snapshot')).result.outline.includes('"Reset"'), shadowTry)
  await pg('Runtime.evaluate', { expression: 'document.getElementById("half-cover").style.display = "none"' })
  // A page that overrides focus() can't steer typing elsewhere.
  await pg('Runtime.evaluate', { expression: 'document.getElementById("q").focus = () => document.querySelector("a").focus()' })
  const t = await call(A, 'type', { ref: refOf((await call(A, 'snapshot')).result, /textbox "Search"/), text: 'safe' })
  const v = await pg('Runtime.evaluate', { expression: 'document.getElementById("q").value', returnByValue: true })
  check('typing ignores a page override of focus()', t.result?.typed && v.result.value === 'safe', { t, v: v.result.value })
}
{
  const s4 = (await call(A, 'snapshot')).result
  check('snapshot shows unticked checkboxes as unchecked', /checkbox "Agree"$/m.test(s4.outline) && /checkbox "Enable Recycle Bin"$/m.test(s4.outline), s4.outline)
  const cb = await call(A, 'click', { ref: refOf(s4, /checkbox "Agree"/) })
  const s5 = (await call(A, 'snapshot')).result
  check('label-covered custom checkbox can be clicked', cb.result && /checkbox "Agree" \(checked\)/.test(s5.outline), { cb, o: s5.outline })
  const pg = cdp((await pageTarget()).webSocketDebuggerUrl)
  await pg('Runtime.evaluate', { expression: 'document.getElementById("overlay").style.display = "block"' })
  const over = await call(A, 'click', { ref: refOf((await call(A, 'snapshot')).result, /checkbox "Enable Recycle Bin"/) })
  check('a page overlay still covers that checkbox', /covers/.test(over.error ?? ''), over)
  await pg('Runtime.evaluate', { expression: 'document.getElementById("overlay").style.display = "none"' })
  const dsm = await call(A, 'click', { ref: refOf((await call(A, 'snapshot')).result, /checkbox "Enable Recycle Bin"/) })
  const s6 = (await call(A, 'snapshot')).result
  const shown = (await pg('Runtime.evaluate', { expression: 'document.getElementById("dsm-icon").classList.contains("on")', returnByValue: true })).result.value
  check('checkbox drawn over by its own picture inside a tabindex="-1" dialog is clicked through its label', dsm.result && shown && /checkbox "Enable Recycle Bin" \(checked\)/.test(s6.outline), { dsm, shown, o: s6.outline })
  const sibling = await call(A, 'click', { ref: refOf(s6, /checkbox "Accept terms"/) })
  const s7 = (await call(A, 'snapshot')).result
  check('a clickable sibling over a checkbox gets nothing; its label ticks the box', sibling.result && /checkbox "Accept terms" \(checked\)/.test(s7.outline) && !s7.outline.includes('Sibling got it'), { sibling, o: s7.outline })
  const tos = await call(A, 'click', { ref: refOf(s7, /checkbox "Read the terms"/) })
  check('a covered checkbox whose label is a link is refused', /covers/.test(tos.error ?? '') && !(await call(A, 'snapshot')).result.outline.includes('Link got it'), tos)
  const ariaTos = await call(A, 'click', { ref: refOf(s7, /checkbox "ARIA terms"/) })
  check('a checkbox covered at its centre by an ARIA link inside its label is refused', /covers/.test(ariaTos.error ?? '') && !(await call(A, 'snapshot')).result.outline.includes('ARIA link got it'), ariaTos)
  const wrappedRef = refOf(s7, /checkbox "Wrapped label"/)
  const wrapped = await call(A, 'click', { ref: wrappedRef })
  let safety = (await call(A, 'snapshot')).result
  check('label fallback refuses an actionable ancestor outside the input branch', /covers/.test(wrapped.error ?? '') && !safety.outline.includes('Label wrapper got it') && !/checkbox "Wrapped label" \(checked\)/.test(safety.outline), wrapped)
  await pg('Runtime.evaluate', { expression: `(() => {
    const label = document.querySelector('label[for="external-label"]');
    label.parentElement.style.left = '0';
    label.style.cssText = 'display:block;width:200px;height:22px';
  })()` })
  const coveredLabel = await call(A, 'click', { ref: wrappedRef })
  safety = (await call(A, 'snapshot')).result
  check('the primary input point also refuses a covering label inside a separate action', /covers/.test(coveredLabel.error ?? '') && !safety.outline.includes('Label wrapper got it') && !/checkbox "Wrapped label" \(checked\)/.test(safety.outline), coveredLabel)
  const visual = await call(A, 'click', { ref: refOf(safety, /clickable \(class "state-toggle-icon"\)/) })
  check('a visual control overlapping an AX-hidden checkbox retains a working ref', visual.result && (await call(A, 'snapshot')).result.outline.includes('Visual toggle clicked'), visual)
  const hidden = await call(A, 'click', { ref: refOf(s7, /button "Hidden button"/) })
  check('a covered button, with no label to fall back on, is refused', /covers/.test(hidden.error ?? '') && !(await call(A, 'snapshot')).result.outline.includes('Hidden button clicked'), hidden)
  const tb = await call(A, 'click', { ref: refOf(s5, /textbox "Search"/) })
  check('click on a plain text input', tb.result, tb)
  for (const kind of ['button', 'tabbable group', 'inline listener group', 'listener group']) {
    if (kind !== 'button') await pg('Runtime.evaluate', { expression: `(() => {
      const row = document.getElementById('shared-action');
      row.setAttribute('role', 'group');
      row.tabIndex = ${kind === 'tabbable group' ? 0 : -1};
      if (${kind === 'listener group'}) {
        row.testHandler = row.onclick;
        row.removeAttribute('onclick');
        row.addEventListener('click', row.testHandler);
      }
    })()` })
    const before = (await call(A, 'snapshot')).result
    const shared = await call(A, 'click', { ref: refOf(before, /checkbox "Shared row label"/) })
    const after = (await call(A, 'snapshot')).result
    check(`label fallback refuses a shared ${kind} ancestor`, /covers/.test(shared.error ?? '') && !after.outline.includes('Shared row got it') && !/checkbox "Shared row label" \(checked\)/.test(after.outline), shared)
  }
  await pg('Runtime.evaluate', { expression: `document.querySelector('label[for="shared-checkbox"]').style.cssText = 'position:absolute;left:0;top:0;width:200px;height:22px'` })
  const listenerRef = refOf((await call(A, 'snapshot')).result, /checkbox "Shared row label"/)
  const listenerPrimary = await call(A, 'click', { ref: listenerRef })
  const listenerAfter = (await call(A, 'snapshot')).result
  check('the primary label point also refuses a shared listener group', /covers/.test(listenerPrimary.error ?? '') && !listenerAfter.outline.includes('Shared row got it') && !/checkbox "Shared row label" \(checked\)/.test(listenerAfter.outline), listenerPrimary)
  await pg('Runtime.evaluate', { expression: `(() => {
    const row = document.getElementById('shared-action');
    row.removeAttribute('onclick');
    row.removeEventListener('click', row.testHandler);
    row.tabIndex = -1;
    document.getElementById('out').textContent = 'Reset';
  })()` })
  const structural = await call(A, 'click', { ref: refOf((await call(A, 'snapshot')).result, /checkbox "Shared row label"/) })
  check('label fallback permits a shared non-tabbable structural group, not just dialogs', structural.result && /checkbox "Shared row label" \(checked\)/.test((await call(A, 'snapshot')).result.outline), structural)
  const shadowLabel = await call(A, 'click', { ref: refOf((await call(A, 'snapshot')).result, /checkbox "Shadow form option"/) })
  check('label fallback crosses a closed shadow root to a shared structural focus host', shadowLabel.result && /checkbox "Shadow form option" \(checked\)/.test((await call(A, 'snapshot')).result.outline), shadowLabel)
  const fields = (await call(A, 'snapshot')).result
  const fieldRef = refOf(fields, /textbox "Covered field"/), selectRef = refOf(fields, /combobox "Covered choice"/)
  const fieldClick = await call(A, 'click', { ref: fieldRef })
  check('clicking a covering field label still refuses the dialog listener', /covers/.test(fieldClick.error ?? '') && !(await call(A, 'snapshot')).result.outline.includes('Field dialog got a click'), fieldClick)
  for (const [tool, args, expected] of [
    ['fill', { value: 'filled' }, 'filled'],
    ['type', { text: 'typed' }, 'typed'],
    ['press', { key: '!' }, 'typed!'],
  ] as const) {
    const r = await call(A, tool, { ref: fieldRef, ...args })
    const value = await evaluate(pg, 'document.getElementById("labelled-field").value')
    check(`${tool} focuses the label-covered field without clicking through its dialog`, r.result && value === expected && !(await call(A, 'snapshot')).result.outline.includes('Field dialog got a click'), { r, value })
  }
  const choice = await call(A, 'select', { ref: selectRef, value: 'b' })
  check('select updates a label-covered choice without clicking through its dialog', choice.result && (await evaluate(pg, 'document.getElementById("labelled-select").value')) === 'b' && !(await call(A, 'snapshot')).result.outline.includes('Field dialog got a click'), choice)
  const beforeOverlay = await evaluate(pg, 'document.getElementById("labelled-field").value')
  await evaluate(pg, 'document.getElementById("overlay").style.display = "block"')
  const fieldCovered = await call(A, 'fill', { ref: fieldRef, value: 'blocked' })
  check('direct-focus operations still reject unrelated overlays', /covers/.test(fieldCovered.error ?? '') && (await evaluate(pg, 'document.getElementById("labelled-field").value')) === beforeOverlay, fieldCovered)
  await evaluate(pg, 'document.getElementById("overlay").style.display = "none"')
}
check('navigate to another site refused', /limited to http:\/\/127.0.0.1:8765/.test((await call(A, 'navigate', { url: 'https://example.com/' })).error ?? ''))
const staleRef = refOf(snap, /button "Press me"/)
check('navigate on the same site', (await call(A, 'navigate', { url: `${PAGE}/other.html` })).result?.url === `${PAGE}/other.html`)
await Bun.sleep(500)
check('stale ref refused after navigation', /changed|Unknown ref/.test((await call(A, 'click', { ref: staleRef })).error ?? ''))
check('an IP address is limited to its exact origin', /limited to http:\/\/127.0.0.1:8765/.test((await call(A, 'navigate', { url: 'http://127.0.0.1:8766/' })).error ?? ''))
// A site is a registrable domain (by Chrome's public suffix list): *.localhost resolves to this machine.
{
  await message({ action: 'access', tabId, access: 'any' })
  await call(A, 'navigate', { url: 'http://www.bridge.localhost:8765/' })
  await message({ action: 'lend', tabId })
  const re = await lent()
  check('re-lending the same tab moves the site and keeps its access', re?.site === 'http://bridge.localhost' && re.access === 'any', re)
  await message({ action: 'access', tabId, access: 'site' })
  check('a subdomain is on the lent site', (await call(A, 'navigate', { url: 'http://app.bridge.localhost:8765/other.html' })).result?.url === 'http://app.bridge.localhost:8765/other.html')
  check('the subdomain can be read', !!(await call(A, 'snapshot')).result)
  check('the bare domain is on the lent site', (await call(A, 'navigate', { url: 'http://bridge.localhost:8765/' })).result?.url === 'http://bridge.localhost:8765/')
  check('another domain is not', /limited to http:\/\/bridge.localhost/.test((await call(A, 'navigate', { url: 'http://notbridge.localhost:8765/' })).error ?? ''))
  check('nor is the same domain over another scheme', /limited to/.test((await call(A, 'navigate', { url: 'https://www.bridge.localhost:8765/' })).error ?? ''))
  await message({ action: 'access', tabId, access: 'any' })
}
await call(A, 'navigate', { url: `${PAGE}/` })
await message({ action: 'lend', tabId })
check('re-lending on an IP address limits it to that origin', (await lent())?.site === PAGE)
await Bun.sleep(500)

// Handoff: the card appears, and only a trusted click on Continue finishes it.
const id = (await call(A, 'handoff', { message: 'Sign in, then click Continue' })).result?.handoff_id
check('handoff starts at once', typeof id === 'string')
const page = cdp((await pageTarget()).webSocketDebuggerUrl)
const badgeIs = (want: string) => until(async () => { ({ send: sw } = await wakeWorker()); return (await evaluate(sw, `chrome.action.getBadgeText({tabId: ${tabId}})`)) === want })
check('badge shows WAIT', await badgeIs('WAIT'))
check('handoff still waiting', (await api(`/handoff/${id}?wait=200`, A)).result?.waiting === true)
const rect = await page('Runtime.evaluate', { expression: 'JSON.stringify(document.getElementById("__amp_handoff")?.getBoundingClientRect())', returnByValue: true })
check('card injected', rect.result.value, rect)
check('reading refused during handoff', /handoff/.test((await call(A, 'snapshot')).error ?? '') && /handoff/.test((await call(A, 'screenshot')).error ?? ''))
check('input refused during handoff', /handoff/.test((await call(A, 'click', { ref: 'e2' })).error ?? ''))
await page('Runtime.evaluate', { expression: 'document.getElementById("__amp_handoff").click()' })
check('untrusted click does not continue', (await api(`/handoff/${id}?wait=300`, A)).result?.waiting === true)
// The Continue button sits at the bottom-left of the card. Clicking it means looking at the tab first.
const r = JSON.parse(rect.result.value)
await page('Page.bringToFront')
await trustedClick(page, r.left + 30, r.bottom - 26)
const finished = await api(`/handoff/${id}?wait=3000`, A)
check('trusted click on Continue finishes the handoff', finished.result?.continued === true, finished)
check('badge back to ON', await badgeIs('ON'))
await message({ action: 'stop', tabId })
check('stop lending clears the tab', !(await lent()))
check('a tab lent three times leaves no Amp group behind', (await evaluate(sw, `chrome.tabs.get(${tabId}).then(t => t.groupId)`)) === -1)
done()
