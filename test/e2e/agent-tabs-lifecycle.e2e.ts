// Tabs Amp opens, with two threads: off by default, opening in the background in the window's one
// green Amp group next to the lent tab, page tools in them, shared by every thread, a handoff in one
// ended from the popup, idle close by the extension's own alarm, turning it off, and tabs that
// become the user's.
import { PAGE, api, call, check, done, known, evaluate, message, openPopup, pair, refOf, shot, until, wakeWorker } from './lib'

const A = 'T-00000000-0000-0000-0000-00000000000a', B = 'T-00000000-0000-0000-0000-00000000000b'
const IDLE_MS = 10 * 60_000 // AGENT_TAB_IDLE_MS in extension/background.js
let { send: sw } = await wakeWorker()
const ev = async (expression: string) => {
  ;({ send: sw } = await wakeWorker())
  return evaluate(sw, expression)
}
const exists = (id: number) => ev(`chrome.tabs.get(${id}).then(() => true, () => false)`)
const records = () => ev(`chrome.storage.session.get('ampTabs').then(r => r.ampTabs ?? {})`)
const setRecord = (id: number, change: string) => ev(`chrome.storage.session.get('ampTabs').then(r => { const t = r.ampTabs ?? {}; t[${id}] = {...t[${id}], ...${change}}; return chrome.storage.session.set({ampTabs: t}) })`)
const ampTabs = async () => ((await api('/status', null)).tabs ?? []) as any[]
// The extension's idle sweep runs on the "close-idle-agent-tabs" alarm; fire it now, then put the minute alarm back.
async function sweep() {
  await ev(`chrome.alarms.create('close-idle-agent-tabs', {when: Date.now()})`)
  await until(async () => !(await ev(`chrome.alarms.get('close-idle-agent-tabs')`)))
  await Bun.sleep(500)
  await ev(`chrome.alarms.create('close-idle-agent-tabs', {periodInMinutes: 1})`)
}

await pair()
check('extension pairs', await until(async () => (await api('/status', null)).extension_connected))

// Off by default: nothing opens.
const before = await ev(`chrome.tabs.query({}).then(t => t.length)`)
check('open_tab refused while off', /hasn't let Amp open/.test((await call(A, 'open_tab', { url: `${PAGE}/` })).error ?? ''))
check('no tab opened while off', (await ev(`chrome.tabs.query({}).then(t => t.length)`)) === before)

// A lends the page tab (read only); B opens tabs that every thread may use.
const lentId = await ev(`chrome.tabs.query({url: '${PAGE}/'}).then(t => t[0].id)`)
await message({ action: 'lend', tabId: lentId })
await message({ action: 'access', tabId: lentId, access: 'read' })
await call(A, 'snapshot', { tab: lentId })
await message({ action: 'openTabs', enabled: true })
check('status reports that Amp may open tabs', (await api('/status', B)).can_open_tabs === true)
const opened = await call(B, 'open_tab', { url: `${PAGE}/other.html` })
const tabB = opened.result?.tab
check('B opens a tab while a tab is lent', Number.isInteger(tabB), opened)
const info = await ev(`chrome.tabs.get(${tabB}).then(async t => ({active: t.active, status: t.status, url: t.url, group: t.groupId < 0 ? null : await chrome.tabGroups.get(t.groupId)}))`)
check('it opens in the background, loaded', info.active === false && info.status === 'complete' && info.url.endsWith('/other.html'), info)
check('in the green Amp group', info.group?.title === 'Amp' && info.group.color === 'green', info.group)
check("in the lent tab's group: one Amp group per window", info.group?.id === (await ev(`chrome.tabs.get(${lentId}).then(t => t.groupId)`)))
check('badge ON on the opened tab', (await ev(`chrome.action.getBadgeText({tabId: ${tabB}})`)) === 'ON')
const tabB2 = (await call(B, 'open_tab', { url: `${PAGE}/` })).result?.tab
check('a second tab joins the same group', (await ev(`chrome.tabs.get(${tabB2}).then(t => t.groupId)`)) === info.group?.id)
await shot('1-agent-tabs')

let snap = (await call(B, 'snapshot', { tab: tabB2 })).result
const button = refOf(snap, /button "Press me"/), box = refOf(snap, /textbox "Search"/)
check('snapshot of a background tab', !!button && !!box, snap)
// A real window drops mouse and key input to a tab that was never shown, though the tools report success.
const NEVER_SHOWN = 'input to a never-shown background tab is dropped'
check('click reports success in an opened tab (any site, not read only)', (await call(B, 'click', { tab: tabB2, ref: button })).result?.clicked === button)
known('…and the page got the click', /"Clicked!"/.test((await call(B, 'snapshot', { tab: tabB2 })).result?.outline), NEVER_SHOWN)
const typed = await call(B, 'type', { tab: tabB2, ref: box, text: 'hub', submit: true })
check('type works in a background tab', typed.result?.typed === box, typed)
snap = (await call(B, 'snapshot', { tab: tabB2 })).result
known('…and Enter submitted the form', /Submitted: hub/.test(snap?.outline), NEVER_SHOWN)
const nav = await call(B, 'navigate', { tab: tabB2, url: 'http://localhost:8765/other.html' })
check('navigate to another site in an opened tab', nav.result?.url?.includes('localhost'), nav)
const shotB = (await call(B, 'screenshot', { tab: tabB })).result
check('screenshot of a never-shown background tab', shotB?.mime_type === 'image/jpeg' && shotB.data.length > 2000, shotB?.data?.length ?? shotB)

// Every Amp tab is shared, and each keeps its own access.
check("A can use the tab B opened", !!(await call(A, 'snapshot', { tab: tabB })).result?.outline)
check('B can use the lent tab', !!(await call(B, 'snapshot', { tab: lentId })).result?.outline)
check('lent tab still read only', /read only/.test((await call(A, 'click', { tab: lentId, ref: 'e1' })).error ?? ''))
check('a tab B opened, limited to read only, refuses B too', await (async () => {
  await message({ action: 'access', tabId: tabB2, access: 'read' })
  const r = /read only/.test((await call(B, 'click', { tab: tabB2, ref: 'e1' })).error ?? '')
  await message({ action: 'access', tabId: tabB2, access: 'any' })
  return r
})())
const sA = await api('/status', A)
check("an older plugin's agent_tabs lists only the calling thread's opened tabs", sA.agent_tabs.tabs.length === 0 && (await api('/status', B)).agent_tabs.tabs.length === 2, [sA.agent_tabs, (await api('/status', B)).agent_tabs])
check('status shows every thread every Amp tab, with the thread that used each last', sA.tabs.length === 3 && sA.tabs.find((t: any) => t.tab === tabB)?.last_used_by === A && sA.tabs.find((t: any) => t.tab === tabB2)?.opened_by_amp === true, sA.tabs)

// A handoff in a background tab: its group opens, WAIT shows everywhere, the popup says where, and
// its Continue button ends it.
await ev(`chrome.tabGroups.update(${info.group.id}, {collapsed: true})`)
const h = await call(B, 'handoff', { tab: tabB, message: 'Sign in here' })
check('handoff on an opened tab starts', !!h.result?.handoff_id, h)
check('its group expands', await until(async () => (await ev(`chrome.tabGroups.get(${info.group.id}).then(g => g.collapsed)`)) === false))
check('WAIT on the opened tab', (await ev(`chrome.action.getBadgeText({tabId: ${tabB}})`)) === 'WAIT')
check('WAIT shown on other tabs too', (await ev(`chrome.action.getBadgeText({})`)) === 'WAIT')
check('lent tab shows WAIT too', (await ev(`chrome.action.getBadgeText({tabId: ${lentId}})`)) === 'WAIT')
const st = await message({ action: 'state' })
check('popup state names the waiting tab', st.handoffs[0]?.tabId === tabB && st.tabs.length === 3, { w: st.handoffs, n: st.tabs.length })
check("the tab is the user's during the handoff", /handoff/.test((await call(A, 'snapshot', { tab: tabB })).error ?? ''))
check('close_tab refused during its handoff', /handoff/.test((await call(B, 'close_tab', { tab: tabB })).error ?? ''))
check('the lent tab still works for A', !!(await call(A, 'snapshot', { tab: lentId })).result?.outline)
const popup = await openPopup(`${PAGE}/`)
check('the popup says Amp waits in another tab', (await popup.text('status')) === 'Amp is waiting for you in another tab')
check('…and marks that tab in its list', /Amp needs you/.test(await popup.text('ampTabs')))
await shot('2-handoff-in-agent-tab')
await popup.clickText('Continue')
check('Continue in the popup ends it', (await api(`/handoff/${h.result.handoff_id}?wait=5000`, B)).result?.continued === true)
check('global WAIT cleared', await until(async () => (await ev(`chrome.action.getBadgeText({})`)) === ''))
check('lent tab back to ON', (await ev(`chrome.action.getBadgeText({tabId: ${lentId}})`)) === 'ON')

// Close, idle close, and turning it off.
check('any thread may close a tab Amp opened', (await call(A, 'close_tab', { tab: tabB2 })).result?.closed === tabB2 && !(await exists(tabB2)))
check('close_tab refuses a lent tab', /only they can stop lending/.test((await call(A, 'close_tab', { tab: lentId })).error ?? '') && (await exists(lentId)))
await setRecord(tabB, `{touched: Date.now() - ${IDLE_MS} + 60_000}`)
await sweep()
check('not closed before 10 idle minutes', await exists(tabB))
await setRecord(tabB, `{touched: Date.now() - ${IDLE_MS}}`)
await setRecord(lentId, `{touched: 0}`)
await sweep()
check('closed by the idle alarm after 10 idle minutes', await until(async () => !(await exists(tabB))))
check('the idle alarm never closes a lent tab', (await exists(lentId)) && (await ampTabs()).some((t) => t.tab === lentId))
const t3 = (await call(B, 'open_tab', { url: `${PAGE}/` })).result?.tab
const userTab = await ev(`chrome.tabs.create({url: '${PAGE}/other.html', active: false}).then(t => t.id)`)
await message({ action: 'openTabs', enabled: false })
check('turning it off closes the tabs Amp opened', !(await exists(t3)))
check("…but not the user's or the lent tab", (await exists(userTab)) && (await exists(lentId)))
check('lent tab still lent', (await ampTabs()).find((t) => t.tab === lentId)?.url === `${PAGE}/`)

// The user closing a tab Amp opened by hand.
await message({ action: 'openTabs', enabled: true })
const t4 = (await call(B, 'open_tab', { url: `${PAGE}/` })).result?.tab
await ev(`chrome.tabs.remove(${t4})`)
check('a tab the user closed is forgotten', await until(async () => !(await ampTabs()).some((t) => t.tab === t4)))

// A stale record naming one of the user's tabs, outside the Amp group: never used, never closed.
const mine = await ev(`chrome.tabs.create({url: '${PAGE}/', active: false}).then(t => t.id)`)
await setRecord(mine, `{tabId: ${mine}, opened: true, access: 'any', site: '${PAGE}', lentAt: 0, touched: 0, groupId: 999999}`)
check('stale record: the user tab is refused', /isn't an Amp tab/.test((await call(B, 'snapshot', { tab: mine })).error ?? ''))
await setRecord(mine, `{tabId: ${mine}, opened: true, access: 'any', site: '${PAGE}', lentAt: 0, touched: 0, groupId: 999999}`)
await sweep()
await message({ action: 'openTabs', enabled: false })
await message({ action: 'openTabs', enabled: true })
check('stale record: the user tab is never closed', await exists(mine))
check('stale record: forgotten', !((mine as number) in (await records())))

// Dragging a tab out of the group makes it the user's.
const t5 = (await call(B, 'open_tab', { url: `${PAGE}/` })).result?.tab
await ev(`chrome.tabs.ungroup(${t5})`)
check('dragged out of the group: refused', await until(async () => /isn't an Amp tab/.test((await call(B, 'snapshot', { tab: t5 })).error ?? '')))
check('dragged out of the group: still open', await exists(t5))

// Keep on a tab that isn't one Amp opened does nothing, not even clearing threads' refs.
{
  const r = refOf((await call(A, 'snapshot', { tab: lentId })).result, /button "Press me"/)
  await message({ action: 'lend', tabId: lentId, keep: true })
  check('a Keep on a lent tab leaves its refs alone', !!r && (await call(A, 'describe', { tab: lentId, ref: r })).result?.name === 'Press me')
}
// Keeping a read only tab Amp opened leaves it read only.
{
  const t7 = (await call(B, 'open_tab', { url: `${PAGE}/` })).result?.tab
  await message({ action: 'access', tabId: t7, access: 'read' })
  // The user takes it to another site by hand; Amp can't read it there.
  await ev(`chrome.tabs.update(${t7}, {url: 'http://localhost:8765/'})`)
  await until(async () => (await ev(`chrome.tabs.get(${t7}).then(t => t.status === 'complete' && t.url.startsWith('http://localhost'))`)) === true)
  // Two Keep clicks at once, the second before the popup redraws, must not move the site either.
  await Promise.all([message({ action: 'lend', tabId: t7, keep: true }), message({ action: 'lend', tabId: t7, keep: true })])
  await message({ action: 'lend', tabId: t7, keep: true })
  const kept = (await ampTabs()).find((t) => t.tab === t7)
  check('keeping a read only opened tab keeps it, read only, on its site', kept?.opened_by_amp === false && kept.access === 'read' && kept.site === PAGE, kept)
  check('…so Amp still cannot read the other site', /left/.test((await call(A, 'snapshot', { tab: t7 })).error ?? ''))
  await message({ action: 'stop', tabId: t7 })
}
// Lending a tab Amp opened keeps it, limited to its site; Stop leaves it ungrouped.
const t6 = (await call(B, 'open_tab', { url: `${PAGE}/` })).result?.tab
await message({ action: 'lend', tabId: t6 })
const lent6 = (await ampTabs()).find((t) => t.tab === t6)
check('a lent tab Amp opened is lent now, limited to its site', lent6?.opened_by_amp === false && lent6.access === 'site', lent6)
await message({ action: 'openTabs', enabled: false })
check('…so turning off opened tabs leaves it open', (await exists(t6)) && (await ampTabs()).some((t) => t.tab === t6))
await message({ action: 'stop', tabId: t6 })
check('…and Stop leaves it ungrouped', (await ev(`chrome.tabs.get(${t6}).then(t => t.groupId)`)) === -1)
done()
