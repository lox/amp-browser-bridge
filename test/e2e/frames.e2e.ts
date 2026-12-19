// Pages embed forms, consent banners and widgets in iframes, from their own site or another (a
// separate process). Snapshots must read inside them, and actions must land there and nowhere else.
import { PAGE, api, call as callTool, cdp, check, done, evaluate, message, pageTarget, connect, refOf, restartWorker, showTab, until, wakeWorker } from './lib'

const A = 'T-00000000-0000-0000-0000-00000000000a'
const CROSS = 'http://localhost:8765'
let { send: sw } = await wakeWorker()
await connect()
const page = cdp((await pageTarget()).webSocketDebuggerUrl)
await page('Page.navigate', { url: `${PAGE}/frames.html` })
await until(async () => (await evaluate(page, 'document.readyState')) === 'complete')
const tabId = await evaluate(sw, `chrome.tabs.query({url: '${PAGE}/frames.html'}).then(t => t[0].id)`)
// Every page tool names its Amp tab.
const call = (thread: string, tool: string, args: object = {}) => callTool(thread, tool, { tab: tabId, ...args })
await showTab(`${PAGE}/frames.html`)
await message({ action: 'lend', tabId, mode: 'advanced' })
await message({ action: 'access', tabId, access: 'site' })

// The test reads each frame's state through the page's own CDP session: same-site frames by
// contentDocument, the cross-site one through its own target.
const same = (expr: string) => evaluate(page, `(() => { const d = document.getElementById('same').contentDocument; return ${expr} })()`)
const crossTarget = async () => cdp((await (await fetch('http://127.0.0.1:9333/json')).json()).find((t: any) => t.url.startsWith(`${CROSS}/frame-inner.html`)).webSocketDebuggerUrl)
let crossPage = await crossTarget()
const cross = (expr: string) => evaluate(crossPage, `(() => { const d = document; return ${expr} })()`)

// The snapshot puts each frame's outline under its <iframe>, with its address.
let o: string = (await call(A, 'snapshot')).result.outline
const block = (url: string) => o.slice(o.indexOf(`Iframe "${url}"`)).split("\n").slice(0, 30).join('\n')
check('same-site frame is read under its iframe, shown by its origin', /Iframe "http:\/\/127\.0\.0\.1:8765"\n\s+RootWebArea "Inner"/.test(o) && /\[e\d+\] button "Inner button"/.test(block(PAGE)), o)
check('a frame address never shows its query or fragment', !/s3cret|frag|frame-inner/.test(o), o)
check('cross-site frame is read under its iframe', /\[e\d+\] button "Inner button"/.test(block(CROSS)) && /\[e\d+\] clickable "Inner tile"/.test(block(CROSS)), o)
const refIn = (url: string, pattern: RegExp) => refOf(block(url), pattern)

// Compare the cursor tip in the tab to the click the frame actually received.
const cursor = () => evaluate(page, `(() => {
  const marker = document.querySelector('[data-amp-cursor]')
  if (!marker) return null
  const {x, y} = marker.getBoundingClientRect()
  return {x, y, hit: document.elementFromPoint(x, y)?.id, focus: document.activeElement.id}
})()`)
for (const [label, url, read] of [['same-site', PAGE, same], ['cross-site', CROSS, cross]] as const) {
  o = (await call(A, 'snapshot')).result.outline
  const d = (await call(A, 'describe', { ref: refIn(url, /button "Inner button"/) })).result
  check(`${label}: approval names the frame's address`, d?.url === url && d.name === 'Inner button', d)
  await read(`d.addEventListener('click', e => d.point = [e.clientX, e.clientY], {once:true})`)
  const c = await call(A, 'click', { ref: refIn(url, /button "Inner button"/) })
  const tip = await cursor()
  const id = url === PAGE ? 'same' : 'cross'
  const frame = await evaluate(page, `(() => { const f = document.getElementById('${id}'); const r = f.getBoundingClientRect(); return {x:r.x + f.clientLeft, y:r.y + f.clientTop} })()`)
  const point = await read('d.point')
  check(`${label}: cursor marks the click without taking focus or input`, tip?.hit === id && tip.focus === id && point && Math.abs(tip.x - frame.x - point[0]) <= 1 && Math.abs(tip.y - frame.y - point[1]) <= 1, { tip, frame, point })
  check(`${label}: click lands in the frame`, c.result && (await read(`d.getElementById('out').textContent`)) === 'Inner clicked', { c, out: await read(`d.getElementById('out').textContent`) })
  const t = await call(A, 'fill', { ref: refIn(url, /textbox "Inner field"/), value: 'hello' })
  check(`${label}: fill types into the frame's field`, t.result && (await read(`d.getElementById('f').value`)) === 'hello', t)
  await call(A, 'click', { ref: refIn(url, /checkbox "Inner box"/) })
  check(`${label}: checkbox ticks`, (await read(`d.getElementById('c').checked`)) === true)
  const s = await call(A, 'select', { ref: refIn(url, /combobox "Inner size"/), value: 'Large' })
  check(`${label}: select picks an option`, s.result && (await read(`d.getElementById('s').value`)) === 'Large', s)
  const k = await call(A, 'click', { ref: refIn(url, /clickable "Inner tile"/) })
  check(`${label}: a role-less clickable in the frame`, (await read(`d.getElementById('out').textContent`)) === 'Tile opened', { k, block: block(url) })
}

// Waiting sees text that appears inside a cross-site frame.
setTimeout(() => cross(`d.getElementById('out').textContent = 'Late news'`), 500)
const w = await call(A, 'wait_for', { text: 'Late news', timeout_ms: 5000 })
check('wait_for sees text inside a cross-site frame', w.result?.matched, w)

// An overlay on the page around a frame covers the frame's elements too.
await until(async () => !(await cursor()))
o = (await call(A, 'snapshot')).result.outline
await evaluate(page, `document.getElementById('overlay').style.display = 'block'`)
for (const url of [PAGE, CROSS]) {
  const r = await call(A, 'click', { ref: refIn(url, /button "Inner button"/) })
  check(`an overlay over the ${url.includes('localhost') ? 'cross' : 'same'}-site frame is refused`, /covers/.test(r.error ?? '') && (await evaluate(page, 'document.title')) === 'Frames', r)
}
check('refused clicks show no cursor', !(await cursor()))
await evaluate(page, `document.getElementById('overlay').style.display = 'none'`)

// A cross-site frame scaled by CSS still gets the click where the approved element is; a rotated
// one, which has no simple mapping, is refused.
await evaluate(page, `document.getElementById('cross').style.transform = 'scale(0.6)'`)
await cross(`d.getElementById('out').textContent = 'Inner nothing'`)
o = (await call(A, 'snapshot')).result.outline
const scaled = await call(A, 'click', { ref: refIn(CROSS, /button "Inner button"/) })
check('a click lands in a scaled cross-site frame', scaled.result && (await cross(`d.getElementById('out').textContent`)) === 'Inner clicked', scaled)
await cross(`d.getElementById('out').textContent = 'Inner nothing'`)
// A coordinate click maps the other way, from the page into the scaled frame (transform-origin 0 0, no border).
const scaledFrame = await evaluate(page, `(() => { const r = document.getElementById('cross').getBoundingClientRect(); return {left: r.left, top: r.top}; })()`)
const scaledButton = await cross(`(() => { const r = d.querySelector('button').getBoundingClientRect(); return {x: r.left + r.width / 2, y: r.top + r.height / 2}; })()`)
// Aim off-centre so a leftover cursor from the preceding ref click can't pass.
const scaledPt = { x: Math.round(scaledFrame.left + scaledButton.x * 0.6) + 12, y: Math.round(scaledFrame.top + scaledButton.y * 0.6) }
const scaledDesc = (await call(A, 'describe', scaledPt)).result
const scaledPtClick = await call(A, 'click', { ...scaledPt, token: scaledDesc?.token })
const tip = await cursor()
check('the new cursor marks the requested point, not the button centre', tip?.x === scaledPt.x && tip.y === scaledPt.y && tip.hit === 'cross', tip)
check('a coordinate click lands in a scaled cross-site frame', scaledDesc?.name === 'Inner button' && scaledPtClick.result?.clicked_at && (await cross(`d.getElementById('out').textContent`)) === 'Inner clicked', { scaledDesc, scaledPtClick })
await cross(`d.getElementById('out').textContent = 'Inner nothing'`)
await evaluate(page, `document.getElementById('cross').style.transform = 'rotate(20deg)'`)
o = (await call(A, 'snapshot')).result.outline
const rotated = await call(A, 'click', { ref: refIn(CROSS, /button "Inner button"/) })
check('a click in a rotated cross-site frame is refused', /covers/.test(rotated.error ?? '') && (await cross(`d.getElementById('out').textContent`)) === 'Inner nothing', rotated)
await evaluate(page, `document.getElementById('cross').style.transform = 'rotateY(25deg)'`)
o = (await call(A, 'snapshot')).result.outline
const tilted = await call(A, 'click', { ref: refIn(CROSS, /button "Inner button"/) })
check('a click in a perspective-tilted cross-site frame (top and left edges straight) is refused', /covers/.test(tilted.error ?? '') && (await cross(`d.getElementById('out').textContent`)) === 'Inner nothing', tilted)
await evaluate(page, `document.getElementById('cross').style.transform = ''`)

// A key press without a ref is approved for the focused frame's site, refuses if focus moves inside
// that frame, and refuses when focus sits in a sandboxed frame.
await cross(`d.getElementById('f').focus()`)
const cf = (await call(A, 'describe', {})).result
check('focus in a cross-site frame describes that frame, not the parent page', cf?.url === CROSS && cf.focused > 0, cf)
await cross(`d.querySelector('button').focus()`)
const movedFocus = await call(A, 'press', { key: 'Enter', doc: cf?.doc, url: cf?.url, focused: cf?.focused })
check('press without ref refuses when focus moved inside the frame', /changed since this key press was approved/.test(movedFocus.error ?? ''), movedFocus)
await evaluate(page, `document.getElementById('sandboxed').focus()`)
await evaluate(sw, `(async () => { const {frameTree} = await chrome.debugger.sendCommand({tabId: ${tabId}}, 'Page.getFrameTree'); const sf = frameTree.childFrames.find(c => c.frame.securityOrigin === '://'); const {executionContextId} = await chrome.debugger.sendCommand({tabId: ${tabId}}, 'Page.createIsolatedWorld', {frameId: sf.frame.id, worldName: 't'}); await chrome.debugger.sendCommand({tabId: ${tabId}}, 'Runtime.evaluate', {contextId: executionContextId, expression: "document.getElementById('sb')?.focus()"}); })()`)
const sbFocus = await call(A, 'describe', {})
const sbPress = await call(A, 'press', { key: 'Enter' })
check('focus in a sandboxed frame refuses both describe and press without ref', /sandboxed/.test(sbFocus.error ?? '') && /sandboxed/.test(sbPress.error ?? ''), { sbFocus, sbPress })
await evaluate(page, `document.querySelector('button').focus()`)

// A srcdoc frame is approved as this page's site; a sandboxed one has no site to approve.
o = (await call(A, 'snapshot')).result.outline
const sd = (await call(A, 'describe', { ref: refOf(o, /button "Srcdoc button"/) })).result
check('a srcdoc frame is approved as the page around it', sd?.url === PAGE, { sd, srcdoc: o.slice(o.indexOf('Srcdoc') - 300, o.indexOf('Srcdoc') + 300) })
const sb = await call(A, 'describe', { ref: refOf(o, /button "Sandboxed button"/) })
check('a sandboxed frame is read but no action is offered in it', /\(no origin\)/.test(o) && /sandboxed/.test(sb.error ?? ''), { sb, o })

// Coordinate clicks walk into cross-site frames for site scoping and refuse sandboxed frames.
await evaluate(page, `document.getElementById('cross').scrollIntoView({behavior: 'instant'})`)
const crossRect = await evaluate(page, `(() => { const r = document.getElementById('cross').getBoundingClientRect(); return {left: r.left, top: r.top}; })()`)
const innerRect = await cross(`(() => { const r = d.querySelector('button').getBoundingClientRect(); return {x: r.left + r.width / 2, y: r.top + r.height / 2}; })()`)
await cross(`d.getElementById('out').textContent = 'Inner nothing'`)
const crossPtX = Math.round(crossRect.left + innerRect.x), crossPtY = Math.round(crossRect.top + innerRect.y)
const crossPtDesc = (await call(A, 'describe', { x: crossPtX, y: crossPtY })).result
check('coordinate describe inside a cross-site frame scopes approval to that frame origin', crossPtDesc?.url === CROSS && crossPtDesc.role === 'button' && crossPtDesc.name === 'Inner button', crossPtDesc)
const crossPtClick = await call(A, 'click', { x: crossPtX, y: crossPtY, token: crossPtDesc?.token })
check('coordinate click lands inside a cross-site frame', crossPtClick.result?.clicked_at && (await cross(`d.getElementById('out').textContent`)) === 'Inner clicked', crossPtClick)
await evaluate(page, `document.getElementById('sandboxed').scrollIntoView({behavior: 'instant'})`)
const sbRect = await evaluate(page, `(() => { const r = document.getElementById('sandboxed').getBoundingClientRect(); return {x: Math.round(r.left + 30), y: Math.round(r.top + 20)}; })()`)
const sbPtDesc = await call(A, 'describe', { x: sbRect.x, y: sbRect.y })
const sbPtClick = await call(A, 'click', { x: sbRect.x, y: sbRect.y })
check('coordinate click into a sandboxed frame refuses both describe and click', /sandboxed/.test(sbPtDesc.error ?? '') && /sandboxed/.test(sbPtClick.error ?? ''), { sbPtDesc, sbPtClick })

// A frame that loads another document makes its refs stale, even though the page didn't change.
o = (await call(A, 'snapshot')).result.outline
const stale = refIn(CROSS, /button "Inner button"/)
await evaluate(crossPage, `location.reload()`)
await Bun.sleep(1000)
crossPage = await crossTarget()
const r = await call(A, 'click', { ref: stale })
check('a ref in a frame that reloaded is refused', /changed since the snapshot/.test(r.error ?? ''), r)

// A restarted worker finds the cross-site frame again.
;({ send: sw } = await restartWorker())
await until(async () => (await api('/status', null)).extension_connected)
o = (await call(A, 'snapshot')).result.outline
const again = await call(A, 'click', { ref: refIn(CROSS, /button "Inner button"/) })
check('after a worker restart the cross-site frame is read and clicked', again.result && (await cross(`d.getElementById('out').textContent`)) === 'Inner clicked', { again, o: block(CROSS) })

// A modal sits above even the highest z-index. Trusted Types also rules out injecting HTML strings.
await until(async () => !(await cursor()))
await evaluate(page, `(() => {
  const policy = document.createElement('meta')
  policy.httpEquiv = 'Content-Security-Policy'
  policy.content = "require-trusted-types-for 'script'; style-src 'none'"
  const style = document.createElement('style')
  style.textContent = '::backdrop { background: black }'
  document.head.append(style, policy)
  const dialog = document.createElement('dialog')
  const button = document.createElement('button')
  button.id = 'confirm'
  button.textContent = 'Confirm delivery'
  dialog.append(document.createElement('input'), button)
  document.body.append(dialog)
  dialog.showModal()
})()`)
o = (await call(A, 'snapshot')).result.outline
await call(A, 'click', { ref: refOf(o, /button "Confirm delivery"/) })
const modalTip = await cursor()
check('on a Trusted Types page the cursor joins the top layer above the modal without taking input',
  modalTip?.focus === 'confirm' && modalTip.hit === 'confirm' && await evaluate(page, `!!document.querySelector('[data-amp-cursor]:popover-open')`), modalTip)
check('only the dialog paints a backdrop when the page blocks inline styles', await evaluate(page, `
  getComputedStyle(document.querySelector('dialog'), '::backdrop').backgroundColor === 'rgb(0, 0, 0)' &&
  getComputedStyle(document.querySelector('[data-amp-cursor]'), '::backdrop').display === 'none'`))
done()
