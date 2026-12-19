// Two lent tabs shared by two threads: every call names its tab; each thread keeps its own refs on a
// shared tab; each tab has its own access, handoff and Stop lending; one green Amp group holds both,
// so dragging a tab in lends it and dragging it out stops lending; WAIT shows everywhere while any
// handoff waits; the popup shows the tab it opens on and lists the others; and the plugin's
// allowances cover one thread on one site, in every Amp tab.
import { PAGE, api, call, cdp, check, connect, done, evaluate, message, openPopup, readOrbsKey, refOf, shot, showTab, targets, until, wakeWorker } from './lib'

const A = 'T-00000000-0000-0000-0000-0000000000a1', B = 'T-00000000-0000-0000-0000-0000000000b1'
let { send: sw } = await wakeWorker()
const ev = async (expression: string) => {
  ;({ send: sw } = await wakeWorker())
  return evaluate(sw, expression)
}
await connect()

const FIRST = `${PAGE}/`, SECOND = `${PAGE}/?second`, THIRD = `${PAGE}/?third`
const first = await ev(`chrome.tabs.query({url: '${PAGE}/*'}).then(t => t[0].id)`)
const second = await ev(`chrome.tabs.create({url: '${SECOND}'}).then(t => t.id)`)
await until(async () => (await ev(`chrome.tabs.get(${second}).then(t => t.status)`)) === 'complete')
const urlOf = async (thread: string, tab: number) => (await call(thread, 'snapshot', { tab })).result?.url
const ampTabs = async () => ((await api('/status', null)).tabs ?? []) as any[]
const groupOf = (tab: number) => ev(`chrome.tabs.get(${tab}).then(t => t.groupId)`)

// One lent tab: every thread uses it, naming it.
await showTab(FIRST)
await message({ action: 'lend', tabId: first, mode: 'advanced' })
check('A uses the lent tab', (await urlOf(A, first)) === FIRST)
check('…and so does B, at the same time', (await urlOf(B, first)) === FIRST)
{
  const old = (await api('/status', A)).tab
  check('with one tab lent, a call naming none (an older plugin) uses it and status.tab describes it', (await call(A, 'snapshot')).result?.url === FIRST && old?.url === FIRST && old.allow_actions === true && old.any_origin === false, old)
}

// Each thread's refs are its own: B's snapshot of a changed page doesn't renumber A's.
{
  const refA = refOf((await call(A, 'snapshot', { tab: first })).result, /button "Press me"/)
  const page = cdp((await targets()).find((t) => t.type === 'page' && t.url === FIRST).webSocketDebuggerUrl)
  await page('Runtime.evaluate', { expression: `document.body.prepend(Object.assign(document.createElement('button'), {id: 'extra', textContent: 'Inserted'}))` })
  const refB = refOf((await call(B, 'snapshot', { tab: first })).result, /button "Press me"/)
  check("B's snapshot numbers the page differently", !!refA && !!refB && refA !== refB, { refA, refB })
  check("A's ref still names A's element", (await call(A, 'describe', { tab: first, ref: refA })).result?.name === 'Press me')
  check("B's ref names B's", (await call(B, 'describe', { tab: first, ref: refB })).result?.name === 'Press me')
  await page('Runtime.evaluate', { expression: `document.getElementById('extra').remove()` })
}
// Only the 8 threads with the latest snapshots keep refs on a tab, however many threads use it.
{
  const many = Array.from({ length: 9 }, (_, i) => `T-00000000-0000-0000-0000-0000000001${String(i).padStart(2, '0')}`)
  const refs: (string | undefined)[] = []
  for (const t of many) refs.push(refOf((await call(t, 'snapshot', { tab: first })).result, /button "Press me"/))
  check('a tab evicts refs older than the 8 latest threads', /Unknown ref/.test((await call(many[0], 'describe', { tab: first, ref: refs[0] })).error ?? ''))
  check('the 8 newest threads keep their refs', (await call(many[1], 'describe', { tab: first, ref: refs[1] })).result?.name === 'Press me' && (await call(many[8], 'describe', { tab: first, ref: refs[8] })).result?.name === 'Press me')
  await call(B, 'snapshot', { tab: first })
}

// A second lent tab: the first stays lent, in the same Amp group.
await showTab(SECOND)
await message({ action: 'lend', tabId: second, mode: 'advanced' })
let st = await api('/status', A)
check('lending a second tab keeps the first lent', st.tabs?.length === 2, st.tabs)
check('status lists both, newest first, with the thread that used each last', st.tabs?.[0]?.tab === second && st.tabs[1]?.tab === first && st.tabs[1].last_used_by === B && st.tabs[0].last_used_by === null, st.tabs)
check('both sit in one green Amp group', (await groupOf(first)) >= 0 && (await groupOf(first)) === (await groupOf(second)))
check('both threads can use either lent tab', (await urlOf(A, second)) === SECOND && (await urlOf(B, first)) === FIRST && (await urlOf(B, second)) === SECOND)
check('with two lent, a call naming no tab is refused', /Pass tab/.test((await call(A, 'snapshot')).error ?? ''))
check('…and status has no single lent tab', (await api('/status', A)).tab === null)

// Access belongs to one tab.
await message({ action: 'access', tabId: first, access: 'read' })
const refFirst = refOf((await call(B, 'snapshot', { tab: first })).result, /button "Press me"/)
check('read only on the first tab refuses a click there', /read only/.test((await call(B, 'click', { tab: first, ref: refFirst })).error ?? ''))
const refSecond = refOf((await call(A, 'snapshot', { tab: second })).result, /button "Press me"/)
const clicked = await call(A, 'click', { tab: second, ref: refSecond })
check('the second tab still allows clicks', clicked.result?.clicked && (await call(A, 'snapshot', { tab: second })).result.outline.includes('"Clicked!"'), clicked)
await message({ action: 'access', tabId: first, access: 'site' })

// A handoff on each tab at once; one per tab, and Continue ends only its own.
const hA = (await call(A, 'handoff', { tab: second, message: 'A: sign in here' })).result?.handoff_id
const hB = (await call(B, 'handoff', { tab: first, message: 'B: approve here' })).result?.handoff_id
check('both threads hand off at once, on different tabs', typeof hA === 'string' && typeof hB === 'string', { hA, hB })
check('a second handoff on the same tab is refused', /already waiting/.test((await call(B, 'handoff', { tab: second, message: 'me too' })).error ?? ''))
check('WAIT on both lent tabs', (await ev(`chrome.action.getBadgeText({tabId: ${first}})`)) === 'WAIT' && (await ev(`chrome.action.getBadgeText({tabId: ${second}})`)) === 'WAIT')
let popup = await openPopup(FIRST)
check("the popup on the first tab shows that tab's handoff", (await popup.text('status')) === 'Amp is waiting for you' && (await popup.text('detail')) === 'B: approve here')
check('…and lists the other Amp tab with its own Continue', (await evaluate(popup.page, `document.querySelectorAll('#ampTabs li').length`)) === 1 && /Amp needs you: A: sign in here/.test(await popup.text('ampTabs')))
await shot('1-two-handoffs')
await popup.click('continue')
check("this tab's Continue ends B's handoff", (await api(`/handoff/${hB}?wait=3000`, B)).result?.continued === true)
check("…and leaves A's waiting", (await api(`/handoff/${hA}?wait=300`, A)).result?.waiting === true)
check("WAIT stays on the first tab while A's handoff waits elsewhere", (await ev(`chrome.action.getBadgeText({tabId: ${first}})`)) === 'WAIT')
popup = await openPopup(FIRST)
check('the header then points at the other tab', (await popup.text('status')) === 'Amp is waiting for you in another tab')
await popup.clickQuery(`#ampTabs li[data-tab="${second}"] button`) // Continue
check("the other tab's row ends A's", (await api(`/handoff/${hA}?wait=3000`, A)).result?.continued === true)
check('badges back to ON', await until(async () => (await ev(`chrome.action.getBadgeText({tabId: ${first}})`)) === 'ON' && (await ev(`chrome.action.getBadgeText({tabId: ${second}})`)) === 'ON'))
await popup.close()

// The popup's top part acts only on the tab it opened on.
popup = await openPopup(FIRST)
await shot('2-two-lent-tabs')
await popup.clickQuery('#access [data-access="read"]')
check('Read only there limits only this tab', await until(async () => {
  const tabs = await ampTabs()
  return tabs.find((t) => t.tab === first)?.access === 'read' && tabs.find((t) => t.tab === second)?.access === 'site'
}))
await popup.clickQuery('#access [data-access="site"]')
check('with nothing waiting, the popup lists no other tab', (await evaluate(popup.page, `document.querySelectorAll('#ampTabs li').length`)) === 0)
await popup.click('stop')
check('Stop lending ends only this tab', await until(async () => {
  const tabs = await ampTabs()
  return tabs.length === 1 && tabs[0].tab === second
}))
check('…and takes it out of the group', await until(async () => (await groupOf(first)) === -1))
check('the other stays in the Amp group', (await ev(`chrome.tabs.get(${second}).then(t => t.groupId < 0 ? null : chrome.tabGroups.get(t.groupId)).then(g => g?.title)`)) === 'Amp')
check('the popup on an unlent tab offers to lend it and counts the other', await until(async () => (await popup.text('detail')) === "This tab isn't lent; 1 other tab is in Amp." && (await popup.visible('lend')) && !(await popup.visible('stop'))))
await popup.close()

// The Amp group is the source of truth: dragging a tab in lends it, dragging it out stops lending.
const third = await ev(`chrome.tabs.create({url: '${THIRD}'}).then(t => t.id)`)
await until(async () => (await ev(`chrome.tabs.get(${third}).then(t => t.status)`)) === 'complete')
await ev(`chrome.tabs.group({tabIds: [${third}], groupId: ${await groupOf(second)}})`)
check('dragging a tab into the Amp group lends it, limited to its site', await until(async () => (await ampTabs()).find((t) => t.tab === third)?.access === 'site'))
check('a dragged tab uses Standard even in an Advanced tab’s group', (await ampTabs()).find(t => t.tab === third)?.mode === 'standard' && /Advanced/.test((await call(A, 'screenshot', {tab: third})).error ?? ''))
check('…and threads can use it', (await urlOf(A, third)) === THIRD)
await ev(`chrome.tabs.ungroup(${third})`)
check('dragging it out stops lending', await until(async () => !(await ampTabs()).some((t) => t.tab === third)))
check('…and Amp is refused there at once', /isn't an Amp tab/.test((await call(A, 'snapshot', { tab: third })).error ?? ''))
const userGroup = await ev(`chrome.tabs.group({tabIds: [${third}]}).then(id => chrome.tabGroups.update(id, {title: 'Amp', color: 'green'})).then(g => g.id)`)
check("a green group the user named Amp lends nothing", (await Bun.sleep(500), !(await ampTabs()).some((t) => t.tab === third)), userGroup)
await ev(`chrome.tabs.remove(${third})`)

// The plugin: every page tool needs a tab, and an allowance covers one thread on one site, in every Amp tab.
await showTab(FIRST)
await message({ action: 'lend', tabId: first })
process.env.BROWSER_BRIDGE_KEY = await readOrbsKey()
const tools = new Map<string, any>()
await (await import('../../plugin/index')).default({ registerTool: (t: any) => tools.set(t.name, t), logger: { log() {} }, onDispose() {}, attachments: { upload: async () => { throw new Error('offline') } } } as any)
const dialogs: any[] = []
const ctxFor = (id: string) => ({ thread: { id }, signal: new AbortController().signal, ui: { select: async (o: any) => (dialogs.push(o), o.options[0]) }, logger: { log() {} } })
const run = async (name: string, input: any = {}, thread = A) => { try { return { ok: await tools.get(name).execute(input, ctxFor(thread)) } } catch (e: any) { return { err: e.message as string } } }
const status = JSON.parse((await run('browser_status')).ok ?? '{}')
check('browser_status through the plugin lists both Amp tabs', status.tabs?.length === 2 && !status.next && status.tabs.every((t: any) => t.access === 'site' && t.opened_by_amp === false), status)
const typeIn = async (tab: number, thread = A) => {
  const snap = (await run('browser_snapshot', { tab }, thread)).ok as string
  return run('browser_type', { ref: refOf(snap, /textbox "Search"/), text: 'hi', tab }, thread)
}
const noTab = await run('browser_type', { ref: 'e1', text: 'x' })
check('an action naming no tab is refused before the user is asked', /isn't an Amp tab/.test(noTab.err ?? '') && dialogs.length === 0, noTab)
await typeIn(first)
check('the thread is asked once to read and once to act', dialogs.length === 2 && dialogs[0].options[0] === 'Allow reading' && dialogs[1].options[0] === 'Allow acting', dialogs.map((d) => d.options))
check('…and that covers another Amp tab', !!(await typeIn(second)).ok && dialogs.length === 2, dialogs.length)
await message({ action: 'stop', tabId: first })
await message({ action: 'stop', tabId: second })
// Two tabs lent at once in a window with no Amp group start only one group.
await Promise.all([message({ action: 'lend', tabId: first }), message({ action: 'lend', tabId: second })])
check('two tabs lent at once share one Amp group', (await groupOf(first)) >= 0 && (await groupOf(first)) === (await groupOf(second)), [await groupOf(first), await groupOf(second)])

// Chrome gives a target=_blank link no opener, and a popup no toolbar or tab group.
async function child(source: string, url: string, link = false): Promise<number> {
  await showTab(source)
  const page = cdp((await targets()).find((t) => t.url === source).webSocketDebuggerUrl)
  const expression = link ? `Object.assign(document.createElement('a'), {target: '_blank', href: '${url}'}).click()` : `window.open('${url}', '_blank', 'popup,width=420,height=400')`
  await page('Runtime.evaluate', { expression, userGesture: true })
  page.close()
  let id = 0
  if (!await until(async () => id = await ev(`chrome.tabs.query({url: '${url}', status: 'complete'}).then(t => t[0]?.id)`))) throw new Error(`Child did not load: ${url}`)
  return id
}
const listed = async (id: number) => (await ampTabs()).find(t => t.tab === id)
const link = await child(FIRST, `${PAGE}/?link`, true)
check('a new link tab is usable without another lend', await until(() => listed(link)) && await urlOf(A, link) === `${PAGE}/?link`)
const offSite = await child(FIRST, 'http://localhost:8765/?private', true)
const nested = await child(`${PAGE}/?link`, `${PAGE}/?nested`, true)
check('a lent link can open another tab', await until(() => listed(nested)))
await message({ action: 'access', tabId: first, access: 'read' })
check('restricting a parent also restricts existing descendants', (await listed(nested))?.access === 'read')
const small = await child(FIRST, `${PAGE}/?popup`)
check('a toolbar-less popup inherits read only', await until(() => listed(small)) && await urlOf(A, small) === `${PAGE}/?popup` && /read only/.test((await call(A, 'click', { tab: small, ref: 'e1' })).error ?? ''))
if (!(await call(A, 'handoff', { tab: first, message: 'Sign in' })).result?.handoff_id) throw new Error('Could not start handoff')
const signIn = await child(FIRST, `${PAGE}/?signin`, true)
await message({ action: 'continue', tabId: first })
await message({ action: 'access', tabId: second, access: 'any' })
const other = await child(SECOND, 'http://localhost:8765/?allowed')
check('Any site includes another site', await until(() => listed(other)) && await urlOf(A, other) === 'http://localhost:8765/?allowed')
check('an off-site link stays private and outside the group', !await listed(offSite) && await groupOf(offSite) === -1)
check('a link opened during handoff stays private after Continue', !await listed(signIn) && await groupOf(signIn) === -1)
await message({ action: 'stop', tabId: first })
check('taking back the parent ends only its child lends, leaving their pages open', !await listed(link) && !await listed(nested) && !await listed(small) && await groupOf(link) === -1 && await groupOf(small) === -1 && await listed(other))
await message({ action: 'access', tabId: second, access: 'site' })
check('removing Any site releases the cross-site popup', !await listed(other) && /isn't an Amp tab/.test((await call(A, 'snapshot', { tab: other })).error ?? ''))
const reclaimed = await child(SECOND, `${PAGE}/?reclaimed`, true)
if (!await until(() => listed(reclaimed))) throw new Error('Child not lent before group rename')
const group = await groupOf(second)
await ev(`chrome.tabGroups.update(${group}, {title: 'Mine'})`)
check('renaming the group releases parent and child without splitting them up', await until(async () => !(await ampTabs()).length && (await ev(`chrome.action.getBadgeText({tabId: ${reclaimed}})`)) === '') && await groupOf(second) === group && await groupOf(reclaimed) === group)
await message({ action: 'stop', tabId: second })
await message({ action: 'lend', tabId: first, mode: 'standard' })
await message({ action: 'access', tabId: first, access: 'any' })
const standardChild = await child(FIRST, 'http://localhost:8765/?standard', true)
check('Any site does not upgrade a Standard link to Advanced', await until(async () => (await listed(standardChild))?.mode === 'standard') && /Advanced/.test((await call(A, 'screenshot', { tab: standardChild })).error ?? ''))
done()
