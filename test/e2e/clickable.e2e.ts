// Many apps draw controls as plain divs with a click handler or a pointer cursor and no role. A
// snapshot must give those a ref, named by their text, without turning every container into one.
import { PAGE, call as callTool, cdp, check, done, evaluate, message, pageTarget, connect, refOf, showTab, until, wakeWorker } from './lib'

const A = 'T-00000000-0000-0000-0000-00000000000a'
const { send: sw } = await wakeWorker()
await connect()
const page = cdp((await pageTarget()).webSocketDebuggerUrl)
await page('Page.navigate', { url: `${PAGE}/apps.html` })
await until(async () => (await evaluate(page, 'document.readyState')) === 'complete')
const tabId = await evaluate(sw, `chrome.tabs.query({url: '${PAGE}/apps.html'}).then(t => t[0].id)`)
// Every page tool names its Amp tab.
const call = (thread: string, tool: string, args: object = {}) => callTool(thread, tool, { tab: tabId, ...args })
await showTab(`${PAGE}/apps.html`)
await message({ action: 'lend', tabId, mode: 'advanced' })
await message({ action: 'access', tabId, access: 'site' })
const out = () => evaluate(page, `document.getElementById('out').textContent`)

const snap = (await call(A, 'snapshot')).result
const o: string = snap.outline
const clickables = o.split('\n').filter((l) => / clickable/.test(l)).map((l) => l.trim())
check('tiles under a pointer cursor get refs named by their text', refOf(o, /clickable "Shared Folder"$/) && refOf(o, /clickable "Network"$/), o)
check('a div with its own click handler gets a ref', refOf(o, /clickable "Open logs"$/), o)
check('an icon with no text keeps BEM and semantic classes as its hint', refOf(o, /clickable \(class "win-close button__icon-close"\)$/), o)
check('a role-less delegated span/svg icon bar and a shared-cursor focusable bar give each icon button its own ref and keep sc-/css-/svelte- words', refOf(o, /clickable "Help"$/) && refOf(o, /clickable \(class "sc-menu css-chevron svelte-button"\)$/) && refOf(o, /clickable "Pin"$/) && refOf(o, /clickable \(class "bar-a"\)$/) && refOf(o, /clickable \(class "bar-b"\)$/), o)
check('a grid header that listens for its cells gives each cell a ref', refOf(o, /clickable "Name"$/) && refOf(o, /clickable "Size"$/), o)
check('a grid body that listens for its rows gives each row a ref', refOf(o, /clickable "alpha 1 GB"$/) && refOf(o, /clickable "beta 2 GB"$/), o)
check('a generic element in the Tab order gets a ref; roving-focus cells, groups and headings do not', refOf(o, /clickable "Focusable cell"$/) && /^\s*heading "Section heading"$/m.test(o) && !/\[e\d+\][^\n]*(Log cell|Control Panel|Logs)/.test(o), o)
check('a single clickable chip with two decorative icons stays one ref named by its image alt, and a body-delegated icon keeps its ref', refOf(o, /clickable "Alice"$/) && !/online-dot/.test(o) && refOf(o, /clickable \(class "body-delegated"\)$/), o)
check('nothing else: no titled badge inside a card, scrollbar, large mask, CSS-in-JS hash, editable draft, hidden or aria-hidden element, region holding a control, drag handle, mousedown-only table, container, plain text or link twice', clickables.length === 16 && !/clickable "New"|y-bar|module-list-mask|sc-f752c3ab|sc-abcdef|bXyzAb|sc-aXZVg|css-1a2b3c|css-abcdef|css-shdwab|svelte-dvinuz|svelte-1abc23|typed draft/.test(o) && /\[e\d+\] button "Save"/.test(o) && /\[e\d+\] link "A link"/.test(o) && !o.includes('Secret') && !/\[e\d+\][^\n]*(Closed menu item|Hidden menu item|Region text|menu-item)/.test(o) && /\[e\d+\] button "Inner button"/.test(o) && !/\[e\d+\][^\n]*(Server name|Uptime)/.test(o), clickables)

const tile = refOf(o, /clickable "Network"$/)
const d = (await call(A, 'describe', { ref: tile })).result
check('approval names it by its text', d?.role === 'clickable' && d.name === 'Network', d)
const c1 = await call(A, 'click', { ref: tile })
check('clicking a tile reaches the container listener', c1.result && (await out()) === 'Opened Network', { c1, out: await out() })
await call(A, 'click', { ref: refOf(o, /clickable "Open logs"$/) })
check('clicking a div with its own handler', (await out()) === 'Logs opened', await out())
await call(A, 'click', { ref: refOf(o, /clickable \(class "win-close button__icon-close"\)$/) })
check('clicking an icon with no text', (await out()) === 'Closed', await out())
await call(A, 'click', { ref: refOf(o, /clickable "Help"$/) })
check('clicking a titled span icon in a role-less delegated toolbar', (await out()) === 'Help opened', await out())
await call(A, 'click', { ref: refOf(o, /clickable \(class "sc-menu css-chevron svelte-button"\)$/) })
check('clicking a semantic sc-menu/css-chevron/svelte-button span icon in a delegated toolbar', (await out()) === 'Menu opened', await out())
await call(A, 'click', { ref: refOf(o, /clickable "Pin"$/) })
check('clicking an svg-titled icon in a shared-cursor toolbar', (await out()) === 'Pinned', await out())
await call(A, 'click', { ref: refOf(o, /clickable "Size"$/) })
check('clicking a header cell', (await out()) === 'Sorted by Size', await out())
await call(A, 'click', { ref: refOf(o, /clickable "beta 2 GB"$/) })
check('clicking a row', (await out()) === 'Selected beta', await out())
{
  // A page that renames a clickable div (or its title) after the snapshot can't get a click approved by its old name.
  const s2 = (await call(A, 'snapshot')).result
  const ref = refOf(s2, /clickable "Shared Folder"$/)
  await evaluate(page, `document.querySelector('[data-app="Shared Folder"] span').textContent = 'Delete everything'`)
  const renamed = await call(A, 'click', { ref })
  check('a clickable renamed after the snapshot is refused', /changed since the snapshot/.test(renamed.error ?? '') && !/Shared Folder|Delete/.test(await out()), { renamed, out: await out() })
  const helpRef = refOf(s2, /clickable "Help"$/)
  await evaluate(page, `document.getElementById('help-btn').setAttribute('title', 'Wipe disk')`)
  const retitled = await call(A, 'click', { ref: helpRef })
  check('a synthetic clickable whose title changed after the snapshot is refused', /changed since the snapshot/.test(retitled.error ?? ''), retitled)
  const ceRef = refOf(s2, /textbox$/)
  const typed = await call(A, 'type', { ref: ceRef, text: 'updated note' })
  check('a generic contenteditable gets a textbox ref without leaking its text and accepts typing', typed.result?.typed === ceRef && (await evaluate(page, `document.querySelector('[contenteditable]').textContent`)) === 'updated note', typed)
}
{
  // MDN's sidebar puts a link inside the summary: the arrow opens the list, the link navigates.
  await evaluate(page, `document.body.innerHTML = '<details><summary style="width:240px"><a href="#guides" style="display:inline-block;width:180px">Guides</a></summary>Topics</details>'`)
  const before = (await call(A, 'snapshot')).result
  const summary = refOf(before, /DisclosureTriangle "Guides"/)
  const opened = await call(A, 'click', { ref: summary })
  check('the summary expands without following its nested link', opened.result && await evaluate(page, `document.querySelector('details').open && !location.hash`), { opened, before })
  const after = (await call(A, 'snapshot')).result
  const link = await call(A, 'click', { ref: refOf(after, /link "Guides"/) })
  check('the link inside an expanded summary remains independently clickable', link.result && await until(() => evaluate(page, `location.hash === '#guides' && document.querySelector('details').open`)), link)
  await evaluate(page, `document.body.innerHTML = '<div role="button" aria-label="Card"><a href="#other" style="display:block">Other</a></div>'`)
  const card = refOf((await call(A, 'snapshot')).result, /button "Card"/)
  const covered = await call(A, 'click', { ref: card })
  check('a nested link covering the whole button never receives its click', /covers/.test(covered.error) && covered.unknown === false && await evaluate(page, `location.hash === '#guides'`), covered)
}
{
  await evaluate(page, `document.body.innerHTML = \`
    <style>button {position:relative} button:focus::before, #cover::after {content:"";position:absolute;inset:-4px;z-index:2}</style>
    <button aria-pressed="false" onclick="this.ariaPressed = this.ariaPressed !== 'true'">Mute</button>
    <button aria-pressed="mixed">Bold</button><button>Play</button><div></div>\``)
  const before = (await call(A, 'snapshot')).result
  const toggle = await call(A, 'click', { ref: refOf(before, /button "Mute"/) })
  const after = (await call(A, 'snapshot')).result
  check('a toggle with an unchanged label reports the switch from off to on', toggle.result && before.outline.includes('button "Mute" (not pressed)') && after.outline.includes('button "Mute" (pressed)'), { before, after })
  check('a mixed toggle is distinct from an ordinary button', after.outline.includes('button "Bold" (mixed)') && /button "Play"$/m.test(after.outline), after)
  const ref = refOf(after, /button "Mute"/)
  const off = await call(A, 'press', { ref, key: 'Space' })
  check('a button’s own CSS focus ring does not block Space', off.result && await evaluate(page, `document.querySelector('button').ariaPressed === 'false'`), off)
  await evaluate(page, `document.querySelector('div').id = 'cover'`)
  const blocked = await call(A, 'click', { ref })
  check('another element’s CSS overlay still blocks the toggle', blocked.unknown === false && /covers/.test(blocked.error), blocked)
}
done()
