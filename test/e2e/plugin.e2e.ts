// Runs the real plugin against the blind reflector: tool registration, approval dialogs, per-site
// thread approvals, screenshot inline fallback, and handoff polling and cancelling.
import { PAGE, cdp, check, done, evaluate, message, pageTarget, pair, readOrbsKey, showTab, trustedClick, until, wakeWorker } from './lib'

const { send: sw } = await wakeWorker()
await pair()
process.env.BROWSER_BRIDGE_KEY = await readOrbsKey()

const plugin = (await import('../../plugin/index')).default
const tools = new Map<string, any>()
let uploadCrop = false
let lastUploaded: Buffer | null = null
await plugin({
  registerTool: (t: any) => tools.set(t.name, t),
  logger: { log() {} },
  onDispose() {},
  attachments: {
    upload: async ({ data }: { data: Buffer }) => {
      if (!uploadCrop) throw new Error('offline')
      lastUploaded = Buffer.from(data)
      return { url: 'https://ampcode.com/user-content/attachments/test-crop.jpg' }
    },
  },
} as any)
const dialogs: any[] = []
const READ = 'Allow this thread to read', READ_ACT = 'Allow this thread to read and act', ACT = 'Allow this thread to act'
let answer = READ
const ctx = (thread = 'T-00000000-0000-0000-0000-0000000000c1') => ({ thread: { id: thread }, signal: new AbortController().signal, ui: { select: async (o: any) => (dialogs.push(o), answer) }, logger: { log() {} } })
// Every page tool names its Amp tab; tests that pass another tab override it.
const run = async (name: string, input: any = {}, c: any = ctx()) => { try { return { ok: await tools.get(name).execute(['browser_status', 'browser_open_tab'].includes(name) ? input : { tab: tabId, ...input }, c) } } catch (e: any) { return { err: e.message as string } } }
const snapshot = async () => (await run('browser_snapshot')).ok as string
const ref = (re: RegExp, s: string) => s.split('\n').find((l) => re.test(l))?.match(/\[(e\d+)\]/)?.[1]

{
  const names = [...tools.keys()]
  const core = ['status', 'snapshot', 'screenshot', 'scroll', 'click', 'type', 'navigate', 'handoff', 'open_tab', 'close_tab'].map((t) => `browser_${t}`)
  check('registers only the page tools (no host-only pair, publish or custom secret tools)', core.every((t) => tools.has(t)) && names.every((t) => t.startsWith('browser_') && !t.startsWith('browser_bridge_')), names)
  // A thread only sees undeferred tools before it searches, so "I lent you a tab" has to land on browser_status.
  const upFront = names.filter((t) => tools.get(t).defer === false)
  check('only browser_status is in the tool list up front, and it says what lending means', upFront.join() === 'browser_status' && /lent \(or will lend\) you a tab/.test(tools.get('browser_status').description), upFront)
  const optional = names.filter((t) => !['browser_status', 'browser_open_tab'].includes(t) && !tools.get(t).inputSchema.required.includes('tab'))
  check('every page tool requires tab', optional.length === 0, optional)
}

check('extension connects through the reflector', await until(async () => JSON.parse((await run('browser_status')).ok ?? '{}').extension_connected))
const lend = (tabId: number) => message({ action: 'lend', tabId })
const access = (to: 'read' | 'site' | 'any') => message({ action: 'access', tabId, access: to })
const tabId = await evaluate(sw, `chrome.tabs.query({url: '${PAGE}/*'}).then(t => t[0].id)`)
// A person lends the tab they're looking at; Chrome drops input to a tab that was never shown.
await showTab(`${PAGE}/`)
await lend(tabId)
await access('read')

const status = JSON.parse((await run('browser_status')).ok)
check('status: connected, one Amp tab, read only', status.extension_connected && status.tabs?.length === 1 && status.tabs[0].tab === tabId && status.tabs[0].access === 'read' && status.can_open_tabs === false, status)
answer = 'Deny'
const unread = await run('browser_snapshot')
check('deny: a thread the user turns away reads nothing', /denied/.test(unread.err ?? '') && !unread.ok, unread)
check('the first read asks, naming the tab, offering read or read and act, and requires a human', dialogs.length === 1 && /tab \d+: “Bridge test page” on http:\/\/127.0.0.1:8765\//.test(dialogs[0]?.message) && dialogs[0]?.options?.join('|') === `${READ}|${READ_ACT}|Deny` && dialogs[0]?.requireHuman === true, dialogs[0])
answer = READ
const snap = await snapshot()
check('snapshot text has title, url and outline', snap.startsWith(`Bridge test page\n${PAGE}/`) && ref(/button "Press me"/, snap), snap)
await snapshot()
await run('browser_screenshot')
check('after allowing reading, reads ask nothing more', dialogs.length === 2, dialogs.length)
const ro = await run('browser_click', { ref: ref(/button "Press me"/, snap) })
check('read only: refused before asking the user', /read only/.test(ro.err ?? '') && dialogs.length === 2, ro)

await access('site')
answer = 'Deny'
const denied = await run('browser_click', { ref: ref(/button "Press me"/, snap) })
check('deny: tool fails and nothing is clicked', /denied/.test(denied.err ?? '') && !(await snapshot()).includes('Clicked!'), denied)
check('the first action asks to act, naming the element, and requires a human', /button “Press me” on http:\/\/127.0.0.1:8765\//.test(dialogs[2]?.message) && dialogs[2]?.options?.join('|') === `${ACT}|Deny` && dialogs[2]?.requireHuman === true, dialogs[2])
answer = ACT
check('allow: click lands', (await run('browser_click', { ref: ref(/button "Press me"/, await snapshot()) })).ok && (await snapshot()).includes('"Clicked!"'))
const before = dialogs.length
await run('browser_type', { ref: ref(/textbox "Search"/, await snapshot()), text: 'from plugin', submit: true })
await run('browser_type', { ref: ref(/textbox "Search"/, await snapshot()), text: 'again' })
check('once the thread may act, later actions ask nothing', dialogs.length === before, dialogs.length - before)
check('and they land', (await evaluate(cdp((await pageTarget()).webSocketDebuggerUrl), `document.getElementById('q').value`)) === 'again')
{
  const c2 = ctx('T-00000000-0000-0000-0000-0000000000c2')
  const n = dialogs.length
  answer = 'Deny'
  const unread2 = await run('browser_snapshot', {}, c2)
  check('another thread shares the tab but asks for itself', /denied/.test(unread2.err ?? '') && dialogs.length === n + 1, unread2)
  answer = READ_ACT
  const typed = await run('browser_type', { ref: ref(/textbox "Search"/, (await run('browser_snapshot', {}, c2)).ok as string), text: 'c2' }, c2)
  check('read and act covers its later actions', !!typed.ok && dialogs.length === n + 2, { typed, asked: dialogs.length - n })
}
// Acting covers every Amp tab and every site, including a tab Amp opens; Chrome still applies each tab's setting.
{
  await message({ action: 'openTabs', enabled: true })
  const n = dialogs.length
  const opened = JSON.parse((await run('browser_open_tab', { url: `${PAGE}/other.html` })).ok ?? '{}').tab
  const s = JSON.parse((await run('browser_status')).ok)
  check('status lists the opened tab next to the lent one', s.tabs.length === 2 && s.tabs.some((t: any) => t.tab === opened && t.opened_by_amp) && s.can_open_tabs === true, s)
  await run('browser_navigate', { tab: opened, url: `${PAGE}/` })
  check('acting covers a tab Amp opened, with no new dialog', Number.isInteger(opened) && dialogs.length === n, dialogs.length - n)
  check('the thread may close a tab Amp opened', /closed/.test((await run('browser_close_tab', { tab: opened })).ok ?? ''))
  check('but not one the user lent', /only they can stop lending/.test((await run('browser_close_tab')).err ?? ''))
  await message({ action: 'openTabs', enabled: false })
}

const shot = (await run('browser_screenshot')).ok as any
check('screenshot falls back to inline base64 when upload fails and reports CSS viewport size', shot?.[0]?.type === 'image' && shot[0].data?.length > 1000 && shot?.[1]?.type === 'text' && /Viewport: \d+x\d+ CSS px/.test(shot[1].text), shot?.map((b: any) => b.type))

// Coordinate clicks: validate inputs, prompt with hit element + visual crop on a fresh thread, and refuse mid-approval DOM swaps.
{
  const page = cdp((await pageTarget()).webSocketDebuggerUrl)
  check('click rejects missing or combined ref and coordinates', /either ref/.test((await run('browser_click', {})).err ?? '') && /either ref/.test((await run('browser_click', { ref: 'e1', x: 10, y: 10 })).err ?? ''))
  const c3 = () => ctx('T-00000000-0000-0000-0000-0000000000c3')
  const box = JSON.parse((await page('Runtime.evaluate', { expression: 'JSON.stringify(document.getElementById("pad").getBoundingClientRect())', returnByValue: true })).result.value)
  const cx = Math.round(box.left + 30), cy = Math.round(box.top + 20)
  // Without a working crop upload, a coordinate click that needs approval fails closed before prompting.
  const beforeFail = dialogs.length
  const noCrop = await run('browser_click', { x: cx, y: cy }, c3())
  check('coordinate click fails closed without prompting when crop upload fails', /visual preview/.test(noCrop.err ?? '') && dialogs.length === beforeFail, noCrop)
  uploadCrop = true
  answer = ACT
  // Fractional coordinate near the left edge canonicalizes to the integer coordinate for both hit-testing and dispatch.
  const edgeX = Math.ceil(box.left) - 0.3
  const clickedPad = await run('browser_click', { x: edgeX, y: cy }, c3())
  const cropCopy = lastUploaded ? Buffer.from(lastUploaded) : null
  if (process.env.SAVE_CROP && cropCopy) await Bun.write(process.env.SAVE_CROP, cropCopy)
  check('coordinate click canonicalizes fractional coordinates, prompts with hit element and crop image, then clicks canvas', !!clickedPad.ok && /Click <canvas#pad> at \(\d+, \d+\) on http:\/\/127\.0\.0\.1:8765\/\.[\s\S]*!\[Click target\]\(https:\/\/ampcode\.com\/user-content\/attachments\/test-crop\.jpg\)/.test(dialogs.at(-1)?.message ?? '') && (cropCopy?.length ?? 0) > 500 && ((await run('browser_snapshot', {}, c3())).ok ?? '').includes('Canvas '), { clickedPad, msg: dialogs.at(-1)?.message })
  // If an overlay covers the spot while the user is answering the prompt, execution refuses.
  const swapCtx = {
    thread: { id: 'T-00000000-0000-0000-0000-0000000000c4' },
    signal: new AbortController().signal,
    ui: {
      select: async (o: any) => {
        dialogs.push(o)
        await page('Runtime.evaluate', { expression: 'document.getElementById("overlay").style.display = "block"' })
        return ACT
      },
    },
    logger: { log() {} },
  }
  const swapped = await run('browser_click', { x: cx, y: cy }, swapCtx)
  await page('Runtime.evaluate', { expression: 'document.getElementById("overlay").style.display = "none"' })
  check('coordinate click refuses when the target under (x, y) changed during approval', /changed since the click was approved/.test(swapped.err ?? '') && !((await run('browser_snapshot', {}, c3())).ok ?? '').includes('Overlay got it'), swapped)
  uploadCrop = false
  await snapshot()
}

// Handoff through the plugin: it polls until a trusted click on Continue.
const handoff = run('browser_handoff', { message: 'Please click Continue' })
const page = cdp((await pageTarget()).webSocketDebuggerUrl)
let rect: any
for (let i = 0; i < 50 && !rect; i++) {
  await Bun.sleep(100)
  rect = JSON.parse((await page('Runtime.evaluate', { expression: 'JSON.stringify(document.getElementById("__amp_handoff")?.getBoundingClientRect() ?? null)', returnByValue: true })).result.value)
}
await Bun.sleep(1500)
await page('Page.bringToFront')
await trustedClick(page, rect.left + 30, rect.bottom - 26)
const h = await handoff
check('handoff tool returns after Continue', JSON.parse(h.ok ?? '{}').continued === true, h)

// Cancelling the tool call cancels the handoff and removes the card.
const ac = new AbortController()
const cancelled = run('browser_handoff', { message: 'will be cancelled' }, { ...ctx(), signal: ac.signal })
await Bun.sleep(800)
ac.abort()
const cr = await cancelled
await Bun.sleep(500)
const cardLeft = (await page('Runtime.evaluate', { expression: '!!document.getElementById("__amp_handoff")', returnByValue: true })).result.value
check('aborted handoff tool cancels and removes the card', cr.err && cardLeft === false, { cr, cardLeft })

// Chrome keeps a site-limited tab on its site, whatever the thread may do.
{
  const n = dialogs.length
  const off = await run('browser_navigate', { url: 'http://localhost:8765/' })
  const mail = await run('browser_navigate', { url: 'mailto:someone@example.com' })
  check('a non-http URL is refused as such, not as off-site', /http\(s\) URL/.test(mail.err ?? '') && dialogs.length === n, mail)
  check('navigating off a site-limited tab is refused before the user is asked', /limited to http:\/\/127.0.0.1:8765/.test(off.err ?? '') && dialogs.length === n, off)
}
await access('any')
{
  const c5 = ctx('T-00000000-0000-0000-0000-0000000000c5')
  answer = 'Deny'
  const n = dialogs.length
  const asked = await run('browser_navigate', { url: 'http://localhost:8765/' }, c5)
  check('navigate dialog shows the normalised URL and site', /denied/.test(asked.err ?? '') && dialogs.length === n + 1 && /http:\/\/localhost:8765\/ \(site \*\*http:\/\/localhost:8765\*\*\)/.test(dialogs.at(-1)?.message ?? ''), dialogs.at(-1)?.message)
}
const n0 = dialogs.length
const moved = await run('browser_navigate', { url: 'http://localhost:8765/' })
await Bun.sleep(500)
await lend(tabId)
await access('site')
const there = await run('browser_click', { ref: ref(/button "Press me"/, await snapshot()) })
check('a thread that may act goes to and acts on another site without asking again', !!moved.ok && !!there.ok && dialogs.length === n0, { moved, there, asked: dialogs.length - n0 })
await message({ action: 'stop', tabId })
done()
