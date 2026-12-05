// Several lent tabs, shared by every thread: with one lent a thread needs no tab id, with several it
// must name one; each thread keeps its own refs on a shared tab; each tab has its own permissions,
// handoff and Stop lending; the popup shows the tab it opens on and lists the others; and the
// plugin's allowances cover one tab.
import { PAGE, api, call, cdp, check, done, evaluate, message, openPopup, pair, readSetupKey, refOf, shot, showTab, targets, until, wakeWorker } from './lib'

const A = 'T-00000000-0000-0000-0000-0000000000a1', B = 'T-00000000-0000-0000-0000-0000000000b1'
let { send: sw } = await wakeWorker()
const ev = (expression: string) => evaluate(sw, expression)
await pair()
check('extension pairs and connects', await until(async () => (await api('/status', null)).extension_connected))

const FIRST = `${PAGE}/`, SECOND = `${PAGE}/?second`
const first = await ev(`chrome.tabs.query({url: '${PAGE}/*'}).then(t => t[0].id)`)
const second = await ev(`chrome.tabs.create({url: '${SECOND}'}).then(t => t.id)`)
await until(async () => (await ev(`chrome.tabs.get(${second}).then(t => t.status)`)) === 'complete')
const urlOf = async (thread: string, args: object = {}) => (await call(thread, 'snapshot', args)).result?.url

// One lent tab: every thread uses it without naming it.
await showTab(FIRST)
await message({ action: 'lend', tabId: first })
check('with one tab lent, A uses it without naming it', (await urlOf(A)) === FIRST)
check('…and so does B, at the same time', (await urlOf(B)) === FIRST)
check("status names it as this thread's default", (await api('/status', A)).tab?.tab === first)

// Each thread's refs are its own: B's snapshot of a changed page doesn't renumber A's.
{
  const refA = refOf((await call(A, 'snapshot')).result, /button "Press me"/)
  const page = cdp((await targets()).find((t) => t.type === 'page' && t.url === FIRST).webSocketDebuggerUrl)
  await page('Runtime.evaluate', { expression: `document.body.prepend(Object.assign(document.createElement('button'), {id: 'extra', textContent: 'Inserted'}))` })
  const refB = refOf((await call(B, 'snapshot')).result, /button "Press me"/)
  check("B's snapshot numbers the page differently", !!refA && !!refB && refA !== refB, { refA, refB })
  check("A's ref still names A's element", (await call(A, 'describe', { ref: refA })).result?.name === 'Press me')
  check("B's ref names B's", (await call(B, 'describe', { ref: refB })).result?.name === 'Press me')
  await page('Runtime.evaluate', { expression: `document.getElementById('extra').remove()` })
}
// Only the 8 threads with the latest snapshots keep refs on a tab, however many threads use it.
{
  const many = Array.from({ length: 9 }, (_, i) => `T-00000000-0000-0000-0000-0000000001${String(i).padStart(2, '0')}`)
  const refs: (string | undefined)[] = []
  for (const t of many) refs.push(refOf((await call(t, 'snapshot')).result, /button "Press me"/))
  const kept = await ev(`chrome.storage.session.get('refs:${first}').then(r => Object.keys(r['refs:${first}'] ?? {}).length)`)
  check('a tab keeps refs for at most 8 threads', kept === 8, kept)
  check('the oldest is told to take a new snapshot', /Unknown ref/.test((await call(many[0], 'describe', { ref: refs[0] })).error ?? ''))
  check('the newest keeps its refs', (await call(many[8], 'describe', { ref: refs[8] })).result?.name === 'Press me')
  await call(B, 'snapshot')
}

// A second lent tab: the first stays lent, and calls must name one.
await showTab(SECOND)
await message({ action: 'lend', tabId: second })
let st = await api('/status', A)
check('lending a second tab keeps the first lent', st.tabs?.length === 2, st.tabs)
check('status lists both, newest first, with the thread that used each last', st.tabs?.[0]?.tab === second && st.tabs[1]?.tab === first && st.tabs[1].last_used_by === B && st.tabs[0].last_used_by === null, st.tabs)
check('with several lent, there is no default tab', st.tab === null)
const unnamed = (await call(A, 'snapshot')).error ?? ''
check('a call that names no tab is refused, listing the ids', unnamed.includes('2 tabs are lent') && unnamed.includes(String(first)) && unnamed.includes(String(second)), unnamed)
check('A names the second tab', (await urlOf(A, { tab: second })) === SECOND)
check('B names the first', (await urlOf(B, { tab: first })) === FIRST)
check('B can use the tab A used too', (await urlOf(B, { tab: second })) === SECOND)

// Permissions belong to one tab.
await message({ action: 'permissions', tabId: first, allowActions: false, anyOrigin: false })
const refFirst = refOf((await call(B, 'snapshot', { tab: first })).result, /button "Press me"/)
check('read-only on the first tab refuses a click there', /read-only/.test((await call(B, 'click', { tab: first, ref: refFirst })).error ?? ''))
const refSecond = refOf((await call(A, 'snapshot', { tab: second })).result, /button "Press me"/)
const clicked = await call(A, 'click', { tab: second, ref: refSecond })
check('the second tab still allows clicks', clicked.result?.clicked && (await call(A, 'snapshot', { tab: second })).result.outline.includes('"Clicked!"'), clicked)
await message({ action: 'permissions', tabId: first, allowActions: true, anyOrigin: false })

// A handoff on each tab at once; one per tab, and Continue ends only its own.
const hA = (await call(A, 'handoff', { tab: second, message: 'A: sign in here' })).result?.handoff_id
const hB = (await call(B, 'handoff', { tab: first, message: 'B: approve here' })).result?.handoff_id
check('both threads hand off at once, on different tabs', typeof hA === 'string' && typeof hB === 'string', { hA, hB })
check('a second handoff on the same tab is refused', /already waiting/.test((await call(B, 'handoff', { tab: second, message: 'me too' })).error ?? ''))
check('nobody reads a tab during its handoff', /handoff/.test((await call(B, 'snapshot', { tab: second })).error ?? ''))
check('WAIT on both lent tabs', (await ev(`chrome.action.getBadgeText({tabId: ${first}})`)) === 'WAIT' && (await ev(`chrome.action.getBadgeText({tabId: ${second}})`)) === 'WAIT')
let popup = await openPopup(FIRST)
check("the popup on the first tab shows that tab's handoff", (await popup.text('status')) === 'Amp is waiting for you' && (await popup.text('detail')) === 'B: approve here')
check('…and lists the other lent tab with its own Continue', (await evaluate(popup.page, `document.querySelectorAll('#otherTabs li').length`)) === 1 && /Amp needs you: A: sign in here/.test(await popup.text('otherTabs')))
await shot('1-two-handoffs')
await popup.click('continue')
check("this tab's Continue ends B's handoff", (await api(`/handoff/${hB}?wait=3000`, B)).result?.continued === true)
check("…and leaves A's waiting", (await api(`/handoff/${hA}?wait=300`, A)).result?.waiting === true)
popup = await openPopup(FIRST)
check('the header then points at the other tab', (await popup.text('status')) === 'Amp is waiting for you in another tab')
await popup.clickQuery(`#otherTabs li[data-tab="${second}"] button`) // Continue
check("the other tab's row ends A's", (await api(`/handoff/${hA}?wait=3000`, A)).result?.continued === true)
check('badges back to ON', await until(async () => (await ev(`chrome.action.getBadgeText({tabId: ${first}})`)) === 'ON' && (await ev(`chrome.action.getBadgeText({tabId: ${second}})`)) === 'ON'))
await popup.close()

// The popup shows only the tab it opened on: its boxes and Stop lending act on that tab.
popup = await openPopup(FIRST)
check('the popup shows this tab, lent', (await popup.text('status')) === 'Lent' && (await popup.visible('allowActions')))
check('…and who used it last', (await evaluate(popup.page, `document.querySelector('#lastUsed .thread')?.title`)) === B)
await shot('2-two-lent-tabs')
await popup.click('allowActions')
check("unticking its box makes only this tab read-only", await until(async () => {
  const tabs = (await api('/status', null)).tabs
  return tabs.find((t: any) => t.tab === first)?.allow_actions === false && tabs.find((t: any) => t.tab === second)?.allow_actions === true
}))
await popup.click('allowActions')
await popup.clickQuery(`#otherTabs li[data-tab="${second}"] button`) // Show
check("the other tab's Show brings it to the front", await until(async () => (await ev(`chrome.tabs.get(${second}).then(t => t.active)`)) === true))
popup = await openPopup(FIRST)
await popup.click('stop')
check('Stop lending ends only this tab', await until(async () => {
  const tabs = (await api('/status', null)).tabs
  return tabs.length === 1 && tabs[0].tab === second
}))
check('…and ungroups it', await until(async () => (await ev(`chrome.tabs.get(${first}).then(t => t.groupId)`)) === -1))
check('the other stays in its Amp group', (await ev(`chrome.tabs.get(${second}).then(t => t.groupId < 0 ? null : chrome.tabGroups.get(t.groupId)).then(g => g?.title)`)) === 'Amp')
check('the popup on an unlent tab offers to lend it and counts the other', await until(async () => (await popup.text('detail')) === "This tab isn't lent; 1 other tab is." && (await popup.visible('lend')) && !(await popup.visible('stop'))))
check('with one tab left, calls need no tab id again', (await urlOf(B)) === SECOND)
await popup.close()

// The plugin: several lent tabs need a tab id, and an allowance for one lent tab doesn't cover another.
await showTab(FIRST)
await message({ action: 'lend', tabId: first })
process.env.BROWSER_BRIDGE_KEY = await readSetupKey()
const tools = new Map<string, any>()
await (await import('../../plugin/index')).default({ registerTool: (t: any) => tools.set(t.name, t), logger: { log() {} }, onDispose() {}, attachments: { upload: async () => { throw new Error('offline') } } } as any)
const dialogs: any[] = []
const ctx = { thread: { id: A }, signal: new AbortController().signal, ui: { select: async (o: any) => (dialogs.push(o), o.options[1]) }, logger: { log() {} } }
const run = async (name: string, input: any = {}) => { try { return { ok: await tools.get(name).execute(input, ctx) } } catch (e: any) { return { err: e.message as string } } }
const status = JSON.parse((await run('browser_status')).ok ?? '{}')
check('browser_status through the plugin lists both lent tabs', status.tabs?.length === 2 && status.tab === null && !status.next, status)
const typeIn = async (tab?: number) => {
  const snap = (await run('browser_snapshot', tab == null ? {} : { tab })).ok as string
  return run('browser_type', { ref: refOf(snap, /textbox "Search"/), text: 'hi', ...(tab == null ? {} : { tab }) })
}
const noTab = await run('browser_type', { ref: 'e1', text: 'x' })
check('an action naming no tab is refused before the user is asked', /2 tabs are lent/.test(noTab.err ?? '') && dialogs.length === 0, noTab)
await typeIn(first)
check('the allowance names the lent tab', dialogs.length === 1 && dialogs[0].options[1] === `Allow on ${PAGE} in lent tab ${first} for this thread`, dialogs[0]?.options)
await typeIn(first)
check('…and covers that tab', dialogs.length === 1, dialogs.length)
check('another lent tab on the same site asks again', !!(await typeIn(second)).ok && dialogs.length === 2, dialogs.length)
await message({ action: 'stop', tabId: first })
await message({ action: 'stop', tabId: second })
check('nothing lent at the end', (await api('/status', null)).tabs.length === 0)
done()
