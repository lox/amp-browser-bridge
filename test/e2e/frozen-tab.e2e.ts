// Chrome freezes background tabs, and tabs Amp opens sit hidden in a collapsed group. A frozen page
// runs no injected script, timer or event handler, yet snapshots must answer, clicks take effect,
// waits see the page change and handoff cards appear.
import { PAGE, api, call, cdp, check, connect, done, evaluate, message, refOf, targets, until, wakeWorker } from './lib'

const A = 'T-00000000-0000-0000-0000-00000000000a'

const { send: sw } = await wakeWorker()
await connect()
await message({ action: 'openTabs', enabled: true, advanced: true })
const tab = (await call(A, 'open_tab', { url: `${PAGE}/?frozen` })).result?.tab

const page = cdp((await targets()).find((t) => t.url === `${PAGE}/?frozen`).webSocketDebuggerUrl)
const frozen = () => evaluate(sw, `chrome.tabs.get(${tab}).then(t => t.frozen)`)
const forceFreeze = () => page('Page.setWebLifecycleState', { state: 'frozen' })
async function freeze() {
  await forceFreeze()
  if (!(await until(frozen))) throw new Error('the tab did not freeze')
}
const runsTasks = () => Promise.race([evaluate(page, 'new Promise((r) => setTimeout(() => r(true), 0))'), Bun.sleep(2000).then(() => false)])

await freeze()
const handoff = (await call(A, 'handoff', { tab, message: 'Please check' })).result?.handoff_id
const card = () => evaluate(page, '!!document.getElementById("__amp_handoff")')
check('a handoff on a frozen tab shows its card', handoff && (await until(card, 50)), handoff)
await api(`/handoff/${handoff}/cancel`, A, { method: 'POST' })
const button = refOf((await call(A, 'snapshot', { tab })).result, /button "Press me"/)

await freeze()
// The bridge gives up after 60s and reports the outcome as unknown.
const started = Date.now()
const snap = await call(A, 'snapshot', { tab })
check('snapshot of a frozen tab answers within 5s', snap.result?.outline.includes('"Nothing yet"') && Date.now() - started < 5000, { ...snap, ms: Date.now() - started })

// The handler runs during dispatch either way; a page like React's renders the result in a later
// task, and a frozen page runs none.
await freeze()
const clicked = await call(A, 'click', { tab, ref: button })
check('after a click on a frozen tab, the page runs its tasks', clicked.result && (await runsTasks()), clicked)

// The page changes on a timer that comes due after the tab froze again during the wait.
await evaluate(page, `setTimeout(() => document.getElementById('out').textContent = 'Later', 1500)`)
const waiting = call(A, 'wait_for', { tab, text: 'Later', timeout_ms: 8000 })
await Bun.sleep(300)
await forceFreeze()
const waited = await waiting
check('wait_for sees a change the page makes after it froze again', waited.result?.matched, waited)

// The bot-check probe reads the page the same way.
await call(A, 'navigate', { tab, url: `${PAGE}/challenge.html` })
await freeze()
const challenge = (await call(A, 'snapshot', { tab })).result?.challenge
check('snapshot of a frozen tab reports a bot check', challenge?.vendor === 'cloudflare' && challenge.kind === 'interactive', challenge)
await call(A, 'close_tab', { tab })

// Stop must return before a frozen renderer can acknowledge page cleanup.
const lent = await evaluate(sw, `chrome.tabs.create({url: '${PAGE}/?stop', active: false}).then(t => t.id)`)
await until(async () => (await evaluate(sw, `chrome.tabs.get(${lent}).then(t => t.status)`)) === 'complete')
const bg = cdp((await targets()).find((t) => t.url === `${PAGE}/?stop`).webSocketDebuggerUrl)
await message({ action: 'lend', tabId: lent, mode: 'advanced' })
if (!await evaluate(bg, `document.querySelector('#q').hasAttribute('data-1p-ignore')`)) throw new Error('Missing field hint before freeze')
await bg('Page.setWebLifecycleState', { state: 'frozen' })
if (!await until(() => evaluate(sw, `chrome.tabs.get(${lent}).then(t => t.frozen)`))) throw new Error('Lent tab did not freeze')
const stop = message({ action: 'stop', tabId: lent })
check('Stop answers without waiting for a frozen page', await Promise.race([stop.then(r => r.ok), Bun.sleep(2000).then(() => false)]))
await bg('Page.setWebLifecycleState', { state: 'active' })
await stop
check('the page restores suggestions on thaw', await until(() => evaluate(bg, `!document.querySelector('#q').hasAttribute('data-1p-ignore')`)))
done()
