// Several lent tabs, each used by its own thread: the newest free tab goes to a thread that names
// none, a thread keeps its tab, each tab has its own permissions, lease, handoff and popup row,
// Release and Stop lending act on one tab only, and the plugin's allowances cover one tab.
import { PAGE, api, call, check, done, evaluate, message, openPopup, pair, readSetupKey, refOf, shot, showTab, until, wakeWorker } from './lib'

const A = 'T-00000000-0000-0000-0000-0000000000a1', B = 'T-00000000-0000-0000-0000-0000000000b1', C = 'T-00000000-0000-0000-0000-0000000000c1'
let { send: sw } = await wakeWorker()
const ev = (expression: string) => evaluate(sw, expression)
await pair()
check('extension pairs and connects', await until(async () => (await api('/status', null)).extension_connected))

const FIRST = `${PAGE}/`, SECOND = `${PAGE}/?second`
const first = await ev(`chrome.tabs.query({url: '${PAGE}/*'}).then(t => t[0].id)`)
const second = await ev(`chrome.tabs.create({url: '${SECOND}'}).then(t => t.id)`)
await until(async () => (await ev(`chrome.tabs.get(${second}).then(t => t.status)`)) === 'complete')
// A person lends each tab while looking at it.
await showTab(FIRST)
await message({ action: 'lend', tabId: first })
await showTab(SECOND)
await message({ action: 'lend', tabId: second })

let st = await api('/status', null)
check('lending a second tab keeps the first lent', st.tabs?.length === 2, st.tabs)
check('status lists both, newest first, with id, title and no thread', st.tabs?.[0]?.tab === second && st.tabs[1]?.tab === first && st.tabs[1].title === 'Bridge test page' && st.tabs.every((t: any) => t.used_by === null), st.tabs)
check("a thread's status names the tab it would get: the newest free one", (await api('/status', A)).tab?.tab === second)

// Two threads that name no tab each get their own.
const urlOf = async (thread: string, args: object = {}) => (await call(thread, 'snapshot', args)).result?.url
check('A, naming no tab, gets the newest lent tab', (await urlOf(A)) === SECOND)
check('B, naming no tab, gets the other one', (await urlOf(B)) === FIRST)
check('A keeps its tab on the next call', (await urlOf(A)) === SECOND)
check('B keeps its tab too', (await urlOf(B)) === FIRST)
st = await api('/status', C)
check('status shows which thread uses which tab', st.tabs.find((t: any) => t.tab === second)?.used_by === A && st.tabs.find((t: any) => t.tab === first)?.used_by === B, st.tabs)
const busy = (await call(C, 'snapshot')).error ?? ''
check('a third thread is told both are in use', /in use by thread/.test(busy) && /browser_status/.test(busy), busy)
check("B can't take A's tab by naming it", /in use by thread T-0{8}-0{4}-0{4}-0{4}-0{10}a1/.test((await call(B, 'snapshot', { tab: second })).error ?? ''))
check('B can name its own tab', (await urlOf(B, { tab: first })) === FIRST)

// Permissions belong to one tab.
await message({ action: 'permissions', tabId: first, allowActions: false, anyOrigin: false })
const snapB = (await call(B, 'snapshot')).result
check("read-only on B's tab refuses B's click", /read-only/.test((await call(B, 'click', { ref: refOf(snapB, /button "Press me"/) })).error ?? ''))
const snapA = (await call(A, 'snapshot')).result
const clicked = await call(A, 'click', { ref: refOf(snapA, /button "Press me"/) })
check("A's tab still allows clicks", clicked.result?.clicked && (await call(A, 'snapshot')).result.outline.includes('"Clicked!"'), clicked)
await message({ action: 'permissions', tabId: first, allowActions: true, anyOrigin: false })

// A handoff on each tab at once; Continue ends only its own.
const hA = (await call(A, 'handoff', { message: 'A: sign in here' })).result?.handoff_id
const hB = (await call(B, 'handoff', { message: 'B: approve here' })).result?.handoff_id
check('both threads hand off at once', typeof hA === 'string' && typeof hB === 'string', { hA, hB })
check('each card is on its own tab', (await call(A, 'snapshot')).error?.includes('handoff') && (await call(B, 'snapshot')).error?.includes('handoff'))
check('WAIT on both lent tabs', (await ev(`chrome.action.getBadgeText({tabId: ${first}})`)) === 'WAIT' && (await ev(`chrome.action.getBadgeText({tabId: ${second}})`)) === 'WAIT')
check("each thread's status reports its own handoff", (await api('/status', A)).handoff?.message === 'A: sign in here' && (await api('/status', B)).handoff?.message === 'B: approve here')
let popup = await openPopup(FIRST)
check('the popup lists both lent tabs', (await evaluate(popup.page, `document.querySelectorAll('#lent li').length`)) === 2)
check('…each with its own Continue', (await evaluate(popup.page, `[...document.querySelectorAll('#lent .continue')].filter(b => b.offsetParent).length`)) === 2)
await shot('1-two-handoffs')
await popup.clickQuery(`#lent li[data-tab="${first}"] .continue`)
check("Continue on B's row ends B's handoff", (await api(`/handoff/${hB}?wait=3000`, B)).result?.continued === true)
check("…and leaves A's waiting", (await api(`/handoff/${hA}?wait=300`, A)).result?.waiting === true)
check('B reads its tab again while A waits', (await urlOf(B)) === FIRST)
await popup.clickQuery(`#lent li[data-tab="${second}"] .continue`)
check("A's Continue ends A's", (await api(`/handoff/${hA}?wait=3000`, A)).result?.continued === true)
check('badges back to ON', await until(async () => (await ev(`chrome.action.getBadgeText({tabId: ${first}})`)) === 'ON' && (await ev(`chrome.action.getBadgeText({tabId: ${second}})`)) === 'ON'))
await popup.close()

// The popup's rows: their threads, their own boxes, Release and Stop lending.
popup = await openPopup(FIRST)
const row = (tab: number, cls: string) => `#lent li[data-tab="${tab}"] .${cls}`
check("each row names the thread using it", (await evaluate(popup.page, `document.querySelector('${row(second, 'thread')}').title`)) === A && (await evaluate(popup.page, `document.querySelector('${row(first, 'thread')}').title`)) === B)
await shot('2-two-lent-tabs')
await popup.clickQuery(row(second, 'show'))
check("a row's Show brings its tab to the front", await until(async () => (await ev(`chrome.tabs.get(${second}).then(t => t.active)`)) === true))
popup = await openPopup(FIRST)
await popup.clickQuery(row(first, 'allowActions'))
check("unticking one row's box makes only that tab read-only", await until(async () => {
  const tabs = (await api('/status', null)).tabs
  return tabs.find((t: any) => t.tab === first)?.allow_actions === false && tabs.find((t: any) => t.tab === second)?.allow_actions === true
}))
await popup.clickQuery(row(first, 'allowActions'))
const waiting = (await call(A, 'handoff', { message: 'A: waiting when released' })).result?.handoff_id
await popup.close()
popup = await openPopup(FIRST)
await popup.clickQuery(row(second, 'release'))
check('Release ends the handoff waiting on that tab', /released the tab/.test((await api(`/handoff/${waiting}?wait=3000`, A)).error ?? ''))
check("Release frees A's tab and leaves B's", await until(async () => {
  const tabs = (await api('/status', null)).tabs
  return tabs.find((t: any) => t.tab === second)?.used_by === null && tabs.find((t: any) => t.tab === first)?.used_by === B
}))
check('C now gets the released tab', (await urlOf(C)) === SECOND)
check('A is told it is in use', /in use by thread/.test((await call(A, 'snapshot')).error ?? ''))
await popup.clickQuery(row(first, 'stop'))
check('Stop lending ends only that tab', await until(async () => {
  const tabs = (await api('/status', null)).tabs
  return tabs.length === 1 && tabs[0].tab === second
}))
check('…and ungroups it', await until(async () => (await ev(`chrome.tabs.get(${first}).then(t => t.groupId)`)) === -1))
check('the other stays in its Amp group', (await ev(`chrome.tabs.get(${second}).then(t => t.groupId < 0 ? null : chrome.tabGroups.get(t.groupId)).then(g => g?.title)`)) === 'Amp')
check('B lost its tab with it', /in use by thread/.test((await call(B, 'snapshot')).error ?? ''))
await popup.close()

// The plugin: an allowance for one lent tab doesn't cover another.
await showTab(FIRST)
await message({ action: 'lend', tabId: first })
process.env.BROWSER_BRIDGE_KEY = await readSetupKey()
const tools = new Map<string, any>()
await (await import('../../plugin/index')).default({ registerTool: (t: any) => tools.set(t.name, t), logger: { log() {} }, onDispose() {}, attachments: { upload: async () => { throw new Error('offline') } } } as any)
const dialogs: any[] = []
const ctx = { thread: { id: A }, signal: new AbortController().signal, ui: { select: async (o: any) => (dialogs.push(o), o.options[1]) }, logger: { log() {} } }
const run = async (name: string, input: any = {}) => { try { return { ok: await tools.get(name).execute(input, ctx) } } catch (e: any) { return { err: e.message as string } } }
const status = JSON.parse((await run('browser_status')).ok ?? '{}')
check('browser_status through the plugin lists the lent tabs and the one A gets', status.tabs?.length === 2 && status.tab?.tab === first, status)
const typeIn = async (tab?: number) => {
  const snap = (await run('browser_snapshot', tab == null ? {} : { tab })).ok as string
  return run('browser_type', { ref: snap.split('\n').find((l) => /textbox "Search"/.test(l))?.match(/\[(e\d+)\]/)?.[1], text: 'hi', ...(tab == null ? {} : { tab }) })
}
await typeIn()
check('the allowance names the lent tab', dialogs.length === 1 && dialogs[0].options[1] === `Allow on ${PAGE} in lent tab ${first} for this thread`, dialogs[0]?.options)
await typeIn()
check('…and covers that tab', dialogs.length === 1, dialogs.length)
await message({ action: 'release', tabId: second })
check('another lent tab on the same site asks again', !!(await typeIn(second)).ok && dialogs.length === 2, dialogs.length)
await message({ action: 'stop', tabId: first })
await message({ action: 'stop', tabId: second })
check('nothing lent at the end', (await api('/status', null)).tabs.length === 0)
done()
