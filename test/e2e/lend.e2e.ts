// A lend from start to finish, driven over the bridge's HTTP API: lending, read-only, a worker
// restart, click and type, overlays and label hit-testing, the site limit and re-lending, a handoff,
// and scrolling and pinch-zoomed pages.
import { PAGE, api, call as callTool, cdp, check, done, evaluate, pageTarget, targets, message, connect, refOf, restartWorker, trustedClick, until, wakeWorker, showTab } from './lib'

const A = 'T-00000000-0000-0000-0000-00000000000a'
let { send: sw } = await wakeWorker()
await connect()

const tabId = await evaluate(sw, `chrome.tabs.query({url: '${PAGE}/*'}).then(t => t[0].id)`)
// Every page tool names its Amp tab.
const call = (thread: string, tool: string, args: object = {}) => callTool(thread, tool, { tab: tabId, ...args })
// A person lends the tab they're looking at; Chrome drops input to a tab that was never shown.
await showTab(`${PAGE}/`)
// An extension's frame runs out of process, so Chrome lists it as a target of its own.
const frame = async () => (await targets()).some((t) => t.type === 'iframe' && t.url.startsWith('chrome-extension://'))
{
  // Chrome won't attach to a page holding another extension's frame; the popup says what to do.
  const pg = cdp((await pageTarget()).webSocketDebuggerUrl)
  // Chromium can open the first page before the other extension's content script is ready.
  await pg('Page.reload')
  await until(async () => { await pg('Runtime.evaluate', { expression: `document.getElementById("other-extension-frame") || postMessage('other-extension-frame', '*')` }); return frame() })
  const refused = await message({ action: 'lend', tabId, mode: 'advanced' })
  check("lending a page with another extension's frame explains why", refused.ok === false && /Another extension, such as a password manager/.test(refused.error), refused.error)
  await pg('Runtime.evaluate', { expression: `postMessage('other-extension-frame-remove', '*')` })
  await until(async () => !(await frame()))
}
await message({ action: 'lend', tabId, mode: 'advanced' })
const lent = async () => (await api('/status', null)).tabs?.find((t: any) => t.tab === tabId)
const st = await lent()
check('a new lend allows actions, limited to its site', st?.url === `${PAGE}/` && st.access === 'site' && st.site === PAGE && st.opened_by_amp === false, st)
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

await message({ action: 'access', tabId, access: 'site' })
// Refs and the lend must survive a service worker restart, in session storage.
;({ send: sw } = await restartWorker())
if (!(await until(async () => (await api('/status', null)).extension_connected))) throw new Error('worker did not reconnect')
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
  const tos = await call(A, 'click', { ref: refOf(s6, /checkbox "Read the terms"/) })
  check('a covered checkbox whose label is a link is refused', /covers/.test(tos.error ?? '') && !(await call(A, 'snapshot')).result.outline.includes('Link got it'), tos)
  const ariaTos = await call(A, 'click', { ref: refOf(s6, /checkbox "ARIA terms"/) })
  check('a checkbox covered at its centre by an ARIA link inside its label is refused', /covers/.test(ariaTos.error ?? '') && !(await call(A, 'snapshot')).result.outline.includes('ARIA link got it'), ariaTos)
  const wrappedRef = refOf(s6, /checkbox "Wrapped label"/)
  const wrapped = await call(A, 'click', { ref: wrappedRef })
  const safety = (await call(A, 'snapshot')).result
  check('label fallback refuses an actionable ancestor outside the input branch', /covers/.test(wrapped.error ?? '') && !safety.outline.includes('Label wrapper got it') && !/checkbox "Wrapped label" \(checked\)/.test(safety.outline), wrapped)
  const visual = await call(A, 'click', { ref: refOf(safety, /clickable \(class "state-toggle-icon"\)/) })
  check('a visual control overlapping an AX-hidden checkbox retains a working ref', visual.result && (await call(A, 'snapshot')).result.outline.includes('Visual toggle clicked'), visual)
  const tb = await call(A, 'click', { ref: refOf(s5, /textbox "Search"/) })
  check('click on a plain text input', tb.result, tb)
  for (const kind of ['button', 'tabbable group', 'listener group']) {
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
  // <label style="position:absolute;inset:0"> covers #labelled-field's centre directly (primary input hit -> ok === "label" -> labelFocusHasListeners).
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
{
  const pg = cdp((await pageTarget()).webSocketDebuggerUrl)
  await evaluate(pg, `document.body.insertAdjacentHTML('afterbegin', \`
    <fieldset disabled>
      <legend><input id="short" aria-label="Short" maxlength="3" value="old"></legend>
      <select id="locked" aria-label="Locked"><option>A<option>B</select>
    </fieldset>
    <div id="host"></div>\`)
    window.root = document.querySelector('#host').attachShadow({mode:'closed'})
    root.innerHTML = '<input aria-label="Nested"><div role="combobox" aria-label="Delegate" tabindex="0"></div><textarea aria-label="Lines" maxlength="3"></textarea>'
    window.inner = root.querySelector('div').attachShadow({mode:'closed', delegatesFocus:true})
    inner.innerHTML = '<input aria-label="Receiver" style="width:100%">'`)
  const fields = (await call(A, 'snapshot')).result
  const locked = await call(A, 'select', { ref: refOf(fields, /combobox "Locked"/), value: 'B' })
  check('a disabled fieldset prevents changing its select', /disabled/.test(locked.error) && locked.unknown === false && await evaluate(pg, `document.querySelector('#locked').value === 'A'`), locked)
  const ref = refOf(fields, /textbox "Short"/)
  const long = await call(A, 'type', { ref, text: 'ab😀', submit: true })
  check('type refuses a value Chrome would truncate before submitting', /maxlength/i.test(long.error) && long.unknown === false && await evaluate(pg, `document.querySelector('#short').value === 'old'`), long)
  const fits = await call(A, 'fill', { ref, value: 'a😀' })
  check('a field in the first legend accepts exactly maxlength UTF-16 units', fits.result && await evaluate(pg, `document.querySelector('#short').value === 'a😀'`), fits)
  const pasted = await call(A, 'fill', { ref, value: 'abc\n' })
  check('a trailing newline does not count in a single-line field', pasted.result && await evaluate(pg, `document.querySelector('#short').value === 'abc'`), pasted)
  const lines = await call(A, 'fill', { ref: refOf(fields, /textbox "Lines"/), value: 'abc\n' })
  check('a trailing newline counts in a textarea', /maxlength/i.test(lines.error) && lines.unknown === false, lines)
  const nested = await call(A, 'fill', { ref: refOf(fields, /textbox "Nested"/), value: 'hello' })
  check('fill reaches the textbox inside a closed shadow root', nested.result && await evaluate(pg, `root.firstChild.value === 'hello'`), nested)
  await evaluate(pg, `root.firstChild.blur(); root.firstChild.onfocus = () => root.firstChild.maxLength = 3
    window.entered = false; root.firstChild.onkeydown = e => { if (e.key === 'Enter') window.entered = true }`)
  const changed = await call(A, 'type', { ref: refOf(fields, /textbox "Nested"/), text: 'abcdef', submit: true })
  check('a limit lowered on focus prevents insertion and Enter', /maxlength/i.test(changed.error) && changed.unknown === true && await evaluate(pg, `root.firstChild.value === 'hello' && !entered`), changed)
  const delegated = await call(A, 'press', { ref: refOf(fields, /combobox "Delegate"/), key: 'x' })
  check('press refuses a closed shadow host that delegates focus to another input', /did not take focus/.test(delegated.error) && await evaluate(pg, `inner.activeElement === inner.firstChild && !inner.firstChild.value`), delegated)
  await evaluate(pg, `root.firstChild.onfocus = null; root.firstChild.maxLength = 6
    root.firstChild.onbeforeinput = () => { root.firstChild.maxLength = 3 }`)
  const cut = await call(A, 'fill', { ref: refOf(fields, /textbox "Nested"/), value: 'abcdef', submit: true })
  check('a limit lowered in beforeinput leaves a partial edit but never sends Enter', cut.unknown === true && await evaluate(pg, `root.firstChild.value === 'abc' && !entered`), cut)
  await evaluate(pg, `root.firstChild.onbeforeinput = e => e.preventDefault(); window.entered = false`)
  const ignored = await call(A, 'type', { ref: refOf(fields, /textbox "Nested"/), text: 'xyz', submit: true })
  check('a cancelled replacement of the same length does not submit the old value', ignored.unknown === true && /didn't keep/.test(ignored.error) && await evaluate(pg, `root.firstChild.value === 'abc' && !entered`), ignored)
  const multiline = await call(A, 'fill', { ref: refOf(fields, /textbox "Lines"/), value: 'a\r\nb' })
  check('a textarea keeps a normalized line break', multiline.result && await evaluate(pg, `root.querySelector('textarea').value === 'a\\nb'`), multiline)
}
{
  const pg = cdp((await pageTarget()).webSocketDebuggerUrl)
  await evaluate(pg, `document.body.insertAdjacentHTML('afterbegin', '<input type="email" multiple id="recipients" aria-label="Recipients">')
    window.submissions = []; recipients.onkeydown = e => { if (e.key === 'Enter') submissions.push(recipients.value) }`)
  const ref = refOf((await call(A, 'snapshot')).result, /textbox "Recipients"/)
  const value = 'first@example.com, next@example.com'
  const kept = await call(A, 'fill', { ref, value, submit: true })
  check('Chrome can trim email separators without suppressing Enter', kept.result?.submitted && await evaluate(pg, `submissions.length === 1 && submissions[0] === 'first@example.com,next@example.com'`), kept)
  await evaluate(pg, `recipients.oninput = () => { recipients.value = 'first@example.com' }`)
  const lost = await call(A, 'type', { ref, text: value, submit: true })
  check('losing a recipient still prevents Enter', lost.unknown === true && await evaluate(pg, `recipients.value === 'first@example.com' && submissions.length === 1`), lost)
  await evaluate(pg, `recipients.oninput = null; submissions.length = 0`)
  const international = 'First@bücher.de, next@example.com'
  const encoded = await call(A, 'type', { ref, text: international, submit: true })
  check('Chrome can encode an international email domain without suppressing Enter', encoded.result?.submitted && await evaluate(pg, `submissions.length === 1 && submissions[0] === 'First@xn--bcher-kva.de,next@example.com'`), encoded)
  await evaluate(pg, `recipients.oninput = () => { recipients.value = 'first@xn--bcher-kva.de,next@example.com' }`)
  const rewritten = await call(A, 'fill', { ref, value: international, submit: true })
  check('a changed mailbox still prevents Enter on an international domain', rewritten.unknown === true && await evaluate(pg, `submissions.length === 1 && recipients.value.startsWith('first@')`), rewritten)
}
{
  const pg = cdp((await pageTarget()).webSocketDebuggerUrl)
  await evaluate(pg, `document.body.insertAdjacentHTML('afterbegin', '<div role="button" tabindex="0" id="switcher" aria-label="Switcher"></div><input id="destination" type="number" aria-label="Count">')
    switcher.attachShadow({mode:'closed'}).innerHTML = '<span>Switcher</span>'`)
  const fields = (await call(A, 'snapshot')).result
  const invalid = await call(A, 'type', { ref: refOf(fields, /spinbutton "Count"/), text: 'oops' })
  check('typing rejected by a number field is not reported as successful', invalid.unknown === true && /didn't keep/.test(invalid.error) && await evaluate(pg, `destination.value === ''`), invalid)
  const host = refOf(fields, /button "Switcher"/)
  const steady = await call(A, 'press', { ref: host, key: '7' })
  check('a closed shadow host can receive a key itself', steady.result && await evaluate(pg, `document.activeElement === switcher`), steady)
  await evaluate(pg, `switcher.blur()`)
  // Move focus between the real Chrome replies for the host and its shadow root.
  await evaluate(sw, `globalThis.send = chrome.debugger.sendCommand
    chrome.debugger.sendCommand = async (target, method, params) => {
      const reply = await send(target, method, params)
      if (method === 'DOM.describeNode' && reply.node.attributes?.includes('switcher')) {
        await send(target, 'Runtime.evaluate', {expression: 'if (document.activeElement === switcher) destination.focus()'})
      }
      return reply
    }`)
  try {
    const moved = await call(A, 'press', { ref: host, key: '7' })
    check('a host that lost focus during inspection cannot send a key to the next field', moved.unknown === true && await evaluate(pg, `document.activeElement === destination && !destination.value`), moved)
  } finally {
    await evaluate(sw, `chrome.debugger.sendCommand = globalThis.send; delete globalThis.send`)
  }
}
check('navigate to another site refused', /limited to http:\/\/127.0.0.1:8765/.test((await call(A, 'navigate', { url: 'https://example.com/' })).error ?? ''))
const staleRef = refOf(snap, /button "Press me"/)
check('navigate on the same site', (await call(A, 'navigate', { url: `${PAGE}/other.html` })).result?.url === `${PAGE}/other.html`)
check('stale ref refused after navigation', /changed|Unknown ref/.test((await call(A, 'click', { ref: staleRef })).error ?? ''))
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
  check('another domain is not', /limited to http:\/\/bridge.localhost/.test((await call(A, 'navigate', { url: 'http://notbridge.localhost:8765/' })).error ?? ''))
  await message({ action: 'access', tabId, access: 'any' })
}
await call(A, 'navigate', { url: `${PAGE}/` })
await message({ action: 'lend', tabId })
await message({ action: 'access', tabId, access: 'site' })

// Handoff: the card appears, and only a trusted click on Continue finishes it.
const id = (await call(A, 'handoff', { message: 'Sign in, then click Continue' })).result?.handoff_id
const page = cdp((await pageTarget()).webSocketDebuggerUrl)
const suppressed = () => evaluate(page, `document.querySelector('#q, #admin').hasAttribute('data-1p-ignore')`)
check('the user gets autofill during handoff', !await suppressed())
const badgeIs = (want: string) => until(async () => { ({ send: sw } = await wakeWorker()); return (await evaluate(sw, `chrome.action.getBadgeText({tabId: ${tabId}})`)) === want })
check('badge shows WAIT', typeof id === 'string' && (await badgeIs('WAIT')))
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
await evaluate(page, `(() => { const p = Object.assign(document.createElement('input'), {type: 'password', ariaLabel: 'Password', value: 'handoff-s3cret'}); document.body.append(p) })()`)
await trustedClick(page, r.left + 30, r.bottom - 26)
const finished = await api(`/handoff/${id}?wait=3000`, A)
check('trusted click on Continue finishes the handoff', finished.result?.continued === true, finished)
check('Continue suppresses suggestions again', await suppressed())
const afterContinue = (await call(A, 'snapshot')).result
check('card removed and post-handoff snapshot hides password entered during handoff', (await until(async () => !(await evaluate(page, `!!document.getElementById('__amp_handoff')`)))) && !!afterContinue?.outline && !afterContinue.outline.includes('handoff-s3cret'), afterContinue?.outline)
check('badge back to ON', await badgeIs('ON'))

// Long smooth-scrolling and pinch-zoomed pages: acting works across viewport offsets and browser_scroll is instant.
{
  await call(A, 'navigate', { url: `${PAGE}/long.html` })
  await showTab(`${PAGE}/long.html`)
  const value = (fieldId: string) => evaluate(page, `document.getElementById(${JSON.stringify(fieldId)}).value`)
  const scrollY = () => evaluate(page, 'scrollY')
  const longSnap = (await call(A, 'snapshot')).result
  const far = await call(A, 'type', { ref: refOf(longSnap, /textbox "Model API URL"/), text: 'https://ampcode.com' })
  check('type into a field below the fold', far.result?.typed && (await value('model-field')) === 'https://ampcode.com', { far, scrollY: await scrollY() })
  const before = await scrollY()
  const scrolled = await call(A, 'scroll', { delta_y: -1000 })
  const y = await scrollY()
  check('scroll has moved a smooth-scrolling page when it returns', scrolled.result && y === before - 1000, { scrolled, before, y })
  await evaluate(page, `window.scrollTo({top: 40, behavior: 'instant'})`)
  const visible = await call(A, 'type', { ref: refOf((await call(A, 'snapshot')).result, /textbox "Name"/), text: 'Amp' })
  check('type into a visible field of a page scrolled a little', visible.result?.typed && (await value('name-field')) === 'Amp', visible)
  await page('Input.synthesizePinchGesture', { x: 200, y: 100, scaleFactor: 2, relativeSpeed: 2000 })
  const zoomed = await call(A, 'type', { ref: refOf((await call(A, 'snapshot')).result, /textbox "Name"/), text: 'Zoomed' })
  check('type into a visible field of a pinch-zoomed page', zoomed.result?.typed && (await value('name-field')) === 'Zoomed', zoomed)
  await evaluate(page, `document.getElementById('overlay').style.display = 'block'`)
  const covered = await call(A, 'type', { ref: refOf((await call(A, 'snapshot')).result, /textbox "Name"/), text: 'Overlay' })
  check('type refused when an overlay covers the field of a scrolled page', /covers/.test(covered.error ?? '') && (await value('name-field')) === 'Zoomed', covered)
}

// A password manager can open its extension frame on focus or while input arrives. Either ends
// the lend. On the next manual focus it should be free to offer suggestions again.
{
  await call(A, 'navigate', { url: `${PAGE}/` })
  if (!await until(suppressed)) throw new Error('Missing field hint after navigation')
  await evaluate(page, `
    document.dispatchEvent(new Event('turbo:before-cache'));
    new Promise(resolve => setTimeout(() => {
      window.cachedBody = document.body.cloneNode(true);
      resolve();
    }, 0))
  `)
  check('a page cache snapshot excludes Amp’s hint', await evaluate(page, `!cachedBody.querySelector('#q').hasAttribute('data-1p-ignore')`))
  check('suggestions stay suppressed if caching does not trigger a render', await until(suppressed))
  await evaluate(page, `
    document.body.replaceWith(document.createElement('body'));
    document.body.innerHTML = '<form><input id="username" autocomplete="username" aria-label="Username"><textarea id="notes" aria-label="Notes" data-1p-ignore></textarea><textarea id="extra"></textarea></form><input id="admin">';
    admin.onfocus = () => {
      if (!admin.hasAttribute('data-1p-ignore')) postMessage('other-extension-frame', '*');
    };
    queueMicrotask(() => {
      window.marked = [admin, username, extra].every(el => el.hasAttribute('data-1p-ignore'));
      admin.focus();
    });
  `)
  check('direct and nested fields in a replacement body get hints by the next microtask', await evaluate(page, 'window.marked'))
  await evaluate(page, `
    extra.setAttributeNode(document.createAttribute('data-1p-ignore'));
    // Exercise the fill/type fallback when the page removes a hint.
    username.removeAttribute('data-1p-ignore');
    const offer = () => {
      if (!username.hasAttribute('data-1p-ignore')) postMessage('other-extension-frame', '*');
    };
    username.addEventListener('focus', offer);
    username.addEventListener('input', offer);
  `)
  const fields = (await call(A, 'snapshot')).result
  check('Advanced suppresses page-initiated focus after navigation', fields && await suppressed() && await evaluate(page, `document.activeElement === admin`) && !await frame())
  const ref = refOf(fields, /textbox "Username"/)
  const filled = await call(A, 'fill', { ref, value: 'first' })
  check('fill keeps focus and the lend without opening the autofill frame', filled.result?.filled && await lent() && await evaluate(page, `document.activeElement === username && username.value === 'first'`), filled)
  const notes = await call(A, 'fill', { ref: refOf(fields, /textbox "Notes"/), value: 'note' })
  check('moving to another field restores autofill', notes.result?.filled && await evaluate(page, `!username.hasAttribute('data-1p-ignore')`), notes)
  const replaced = await call(A, 'type', { ref, text: 'second' })
  check('type keeps autofill suppressed through input', replaced.result?.typed && await evaluate(page, `username.value === 'second' && username.hasAttribute('data-1p-ignore')`), replaced)
  check('the page keeps its own autofill opt-out', await evaluate(page, `notes.hasAttribute('data-1p-ignore')`))
}

await message({ action: 'stop', tabId })
check('stop lending clears the tab', !(await lent()))
check('Stop removes only Amp’s hints', !await suppressed() && await evaluate(page, `notes.hasAttribute('data-1p-ignore') && extra.hasAttribute('data-1p-ignore')`))
await evaluate(page, `admin.focus()`)
check('the same focus opens the simulated menu after Stop', await until(frame))
await evaluate(page, `postMessage('other-extension-frame-remove', '*')`)
if (!await until(async () => !await frame())) throw new Error('Menu did not close after Stop')
check('a tab lent three times leaves no Amp group behind', (await evaluate(sw, `chrome.tabs.get(${tabId}).then(t => t.groupId)`)) === -1)
await message({ action: 'lend', tabId, mode: 'advanced' })
if (!await lent()) throw new Error('Could not re-lend before autofill')
await evaluate(page, `username.onfocus = () => postMessage('other-extension-frame', '*'); username.focus()`)
check('a manager can ignore the hint and open anyway', await until(frame))
check('a debugger detach replaces the earlier Stop with Chrome’s reason', await until(async () => {
  const { tabs, last_ended_lend: last } = await api('/status', null)
  return !tabs.length && last?.tab === tabId && last.detach_reason === 'target_closed' && Object.keys(last).length === 4
}))

// The same tab, with the other extension still open. A page can trigger another menu just
// by opening a row and focusing a field, without any Bridge typing.
check('a detach preserves the site’s own field opt-out', !await suppressed() && await evaluate(page, `notes.hasAttribute('data-1p-ignore')`))
await evaluate(page, `username.onfocus = null`)
await message({ action: 'lend', tabId })
check('Standard leaves page suggestions alone', !await suppressed())
if ((await lent())?.mode !== 'standard' || !await frame()) throw new Error('Could not lend with the menu open')
check('Standard can wait for a field before the first snapshot', !!(await call(A, 'wait_for', {role: 'textbox', name: 'Username', timeout_ms: 0})).result?.matched)
check('Standard reads past an extension frame without reading inside it', (await call(A, 'snapshot')).result?.outline.includes('Username'))
await evaluate(page, `postMessage('other-extension-frame-remove', '*')`)
if (!await until(async () => !await frame())) throw new Error('Menu did not close')
await evaluate(page, `
  username.blur();
  document.body.insertAdjacentHTML('afterbegin', '<table><tr onclick="username.focus()"><td>Demo admin</td></tr></table><label>Choice<select><option>A</option><option>B</option></select></label><input type="password" aria-label="Passcode"><div contenteditable>private edit</div>');
  username.oninput = () => document.title = 'Edited';
`)
const standard = (await call(A, 'snapshot')).result
check('Standard omits field contents and editable text', !/private edit|second|Other extension/.test(standard.outline))
const row = refOf(standard, /row "Demo admin"/)
await message({action: 'access', tabId, access: 'read'})
check('Standard honours read-only', /read only/.test((await call(A, 'click', {ref: row})).error) && !await frame())
await message({action: 'access', tabId, access: 'site'})
await evaluate(page, `document.body.insertAdjacentHTML('beforeend', '<div id="cover" style="position:fixed;inset:0;z-index:9999"></div>')`)
check('Standard refuses a covered row', /covered/.test((await call(A, 'click', {ref: row})).error) && !await frame())
await evaluate(page, `cover.remove()`)
const opened = await call(A, 'click', {ref: row})
check('Standard reports a synthetic row click and stays lent through autofill', opened.result?.synthetic && await until(frame) && (await lent())?.mode === 'standard', opened)
const details = (await call(A, 'snapshot')).result
const alias = refOf(details, /textbox "Username"/)
const secret = refOf(details, /textbox "Passcode"/)
const description = await call(A, 'describe', {ref: secret})
const filled = await call(A, 'fill', {ref: secret, value: 'fixture'})
check('Standard marks a password for redaction and omits its value from the result', description.result?.secret && filled.result?.filled === secret && !JSON.stringify(filled).includes('fixture') && !(await call(A, 'snapshot')).result.outline.includes('fixture'))
check('a fresh snapshot invalidates old refs', /snapshot/.test((await call(A, 'type', {ref: alias, text: 'wrong'})).error) && await evaluate(page, `username.value === 'second'`))
const fresh = (await call(A, 'snapshot')).result
const field = refOf(fresh, /textbox "Username"/)
check('Standard wait_for sees the row without replacing refs', !!(await call(A, 'wait_for', {role: 'row', name: 'demo', text: 'admin', timeout_ms: 0})).result?.matched)
const edited = await call(A, 'type', {ref: field, text: 'local'})
check('Standard replaces text and dispatches input with the frame present', edited.result?.typed === field && await evaluate(page, `username.value === 'local' && document.title === 'Edited'`), edited)
check('Standard selects by label', (await call(A, 'select', {ref: refOf(fresh, /combobox "Choice"/), value: 'B'})).result?.value === 'B' && await evaluate(page, `document.querySelector('select').value === 'B'`))
for (const [tool, args] of [['screenshot', {}], ['click', {x: 1, y: 1}], ['press', {key: 'Enter'}], ['type', {ref: field, text: 'wrong', submit: true}]] as const) {
  const refused = await call(A, tool, args)
  check(`Standard refuses ${tool} requiring Advanced before any input`, /Advanced/.test(refused.error) && !refused.unknown && await evaluate(page, `username.value === 'local'`), refused)
}
await evaluate(page, `username.replaceWith(username.cloneNode())`)
check('Standard cannot act on a replacement with the same label', /snapshot/.test((await call(A, 'fill', {ref: field, value: 'wrong'})).error) && await evaluate(page, `username.value === 'local'`))
const replacement = refOf((await call(A, 'snapshot')).result, /textbox "Username"/)
await evaluate(page, `username.onfocus = () => username.readOnly = true`)
const lostFocus = await call(A, 'fill', {ref: replacement, value: 'wrong'})
check('Standard reports unknown after focus changes the field and sends no text', lostFocus.unknown === true && await evaluate(page, `username.readOnly && username.value === 'local'`))
if (!(await call(A, 'handoff', {message: 'Check the field'})).result?.handoff_id) throw new Error('Standard handoff failed')
check('Standard blocks reads and input during handoff', /handoff/.test((await call(A, 'snapshot')).error) && /handoff/.test((await call(A, 'click', {ref: replacement})).error))
await message({action: 'continue', tabId})
await message({action: 'stop', tabId})
await message({action: 'lend', tabId, mode: 'standard'})
check('Standard rejects refs from an earlier lend of the same document', /snapshot/.test((await call(A, 'describe', {ref: replacement})).error))
check('Standard refuses navigation to another origin', /limited to/.test((await call(A, 'navigate', {url: 'http://localhost:8765/'})).error))
await call(A, 'navigate', {url: `${PAGE}/challenge.html`})
check('Standard detects the bot check after navigation', (await call(A, 'snapshot')).result?.challenge?.vendor === 'cloudflare')
done()
