import type { PluginAPI, PluginToolContext } from '@ampcode/plugin'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { Database } from 'bun:sqlite'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { createKeyClient, createMachineClient, generateMachineKey, machineIdentity, pairingCode, parseAddress, type BridgeClient } from './crypto'

export const description = 'Lets Amp threads across orbs and runners use the Chrome tabs you lend, and background tabs they open, end-to-end encrypted through a blind reflector.'

// ---- Which browser, as which machine ----
//
// A paired machine keeps its own private key and the browser's address in its state directory,
// never in Amp secrets or env vars, so a runner that passes no secrets to its threads can still
// pair. Orbs are thrown away and recreated, so they share one credential instead, the orbs key
// (abb2o_…) in BROWSER_BRIDGE_KEY, which Chrome grants its own limits. The old shared setup key
// (abb1_…) still works where Chrome still accepts it.

/**
 * key is this machine's own key. address is the browser it uses; candidate a browser it asked to
 * pair with that Chrome hasn't allowed yet. A machine with only a candidate keeps using
 * BROWSER_BRIDGE_KEY (if set) until Chrome allows it.
 */
type Saved = { key: string; address?: string; candidate?: string }
const stateDir = () => process.env.AMP_BROWSER_BRIDGE_HOME || join(homedir(), '.amp-browser-bridge')
const stateFile = () => join(stateDir(), 'machine.json')
/** The name Chrome shows when this machine asks to pair. */
const machineName = () => (process.env.AMP_BROWSER_BRIDGE_NAME || hostname() || 'Unnamed machine').slice(0, 60)

function readSaved(): Saved | null {
  try {
    const s = JSON.parse(readFileSync(stateFile(), 'utf8'))
    return typeof s?.key === 'string' ? s : null
  } catch {
    return null
  }
}

function writeSaved(saved: Saved) {
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 })
  const tmp = `${stateFile()}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(saved), { mode: 0o600 })
  renameSync(tmp, stateFile())
}

/**
 * Runs fn holding a lock shared by every process on the machine: an exclusive SQLite transaction,
 * which the OS releases if the process dies, so no process ever has to judge a lock stale.
 */
function withStateLock<T>(fn: () => T): T {
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 })
  const db = new Database(join(stateDir(), 'lock.db'))
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    db.exec('BEGIN EXCLUSIVE')
    try {
      return fn()
    } finally {
      db.exec('COMMIT')
    }
  } finally {
    db.close()
  }
}

/** Records a browser address to pair with, after checking its key, and returns what it saved. Nothing in use changes yet. */
function savePairing(raw: string): Saved {
  const address = raw.trim()
  const parsed = parseAddress(address)
  return withStateLock(() => {
    const old = readSaved()
    const key = old?.key ?? generateMachineKey()
    try {
      machineIdentity(key, parsed.browserPk)
    } catch {
      throw new Error('That browser address has an invalid key. Ask the user to copy it again (Setup and status → Copy browser address).')
    }
    const next: Saved = { ...old, key }
    if (old?.address === address) delete next.candidate
    else next.candidate = address
    writeSaved(next)
    return next
  })
}

type Client = BridgeClient & { kind: 'machine' | 'orbs' | 'legacy'; code?: string }
const clients = new Map<string, Client>()

const NOT_SET_UP =
  "This machine isn't paired with the user's Chrome. Ask the user for their browser address (Amp Browser Bridge icon → Setup and status → Copy browser address, starting abb2a_; it is not a secret), then call browser_status with it as address. On an orb, the user can instead save the orbs key (Setup and status → Copy orbs key) as the personal secret BROWSER_BRIDGE_KEY: call `manage_amp` (`topic: \"secrets\"`, `operation: \"set\"`, `parameters: { scope: \"personal\", name: \"BROWSER_BRIDGE_KEY\" }`) so they can paste it into Amp's secret dialog, then run `amp orb restart-processes`."

function machineClient(key: string, address: string): Client {
  const id = `machine ${key} ${address}`
  let c = clients.get(id)
  if (!c) {
    const parsed = parseAddress(address)
    const m = createMachineClient(parsed, key, machineName())
    c = { ...m, kind: 'machine', code: pairingCode(parsed.browserPk, m.machine.pk) }
    clients.set(id, c)
  }
  return c
}

/** The browser every tool uses: the paired one, else BROWSER_BRIDGE_KEY's. */
function clientFor(): Client {
  const saved = readSaved()
  if (saved?.address) return machineClient(saved.key, saved.address)
  const env = (process.env.BROWSER_BRIDGE_KEY ?? '').trim()
  if (!env) {
    if (saved?.candidate) throw new Error("Chrome hasn't approved this machine yet. Call browser_status and ask the user to allow it in the extension popup.")
    throw new Error(NOT_SET_UP)
  }
  const id = `env ${env}`
  let c = clients.get(id)
  if (!c) clients.set(id, (c = createKeyClient(env)))
  return c
}

/** browser_status, with what the agent should tell the user next. */
async function status(ctx: PluginToolContext, address: unknown) {
  // With an address, probe exactly what this call saved, not whatever the file says later.
  const saved = typeof address === 'string' && address.trim() ? savePairing(address) : readSaved()
  // A browser waiting to pair reports for itself; the browser in use stays in use until it pairs.
  if (saved?.candidate) {
    const candidate = machineClient(saved.key, saved.candidate)
    const kept = saved.address || process.env.BROWSER_BRIDGE_KEY ? ' This machine keeps using the browser it used before until then.' : ''
    let s: any
    try {
      s = await candidate.request(ctx.thread.id, '/status', { signal: ctx.signal })
    } catch (error: any) {
      // Chrome is open or not, but the request failed on the way: opening Chrome won't help.
      const why = error?.rejected
        ? `Chrome didn't accept the request to that address: the address may be from another Chrome profile, or a self-hosted reflector may be older than the extension (redeploy it from relay/).`
        : `Could not reach the browser at that address (${error?.message ?? error}).`
      return JSON.stringify({ candidate: true, error: why, next: `${why}${kept}` })
    }
    // Only if no other thread picked another browser meanwhile: otherwise this status is for a browser that is no longer chosen.
    const current = () => {
      const now = readSaved()
      return now?.key === saved.key && now.candidate === saved.candidate
    }
    if (s.paired === true) {
      const promoted = withStateLock(() => current() && (writeSaved({ key: saved.key, address: saved.candidate }), true))
      if (!promoted) return superseded()
      return report(candidate, s)
    }
    if (!current()) return superseded()
    if (!s.extension_connected) return JSON.stringify({ ...s, candidate: true, next: `The browser at that address isn't connected: ask the user to open Chrome there.${kept}` })
    return report(candidate, s, kept)
  }
  const client = saved?.address ? machineClient(saved.key, saved.address) : clientFor()
  return report(client, await client.request(ctx.thread.id, '/status', { signal: ctx.signal }))
}

const superseded = () =>
  JSON.stringify({ conflict: true, next: 'Another thread on this machine chose a different browser while this one was checked. Call browser_status again.' })

function report(client: Client, s: any, kept = '') {
  const out = (next?: string) => JSON.stringify(next ? { ...s, next } : s)
  if (!s.extension_connected) return out('Ask the user to open Chrome; the extension connects by itself.')
  if (s.error) return out(s.error)
  if (s.paired === false) {
    const name = s.pairing?.machine ?? machineName()
    if (s.pairing?.state === 'denied') return out(`The user denied “${name}” in Chrome. Tell them, and don't ask again unless they want to pair it.${kept}`)
    const code = client.code ? ` Its code is ${client.code}: the popup must show the same code, or they should click Deny.` : ''
    return out(`Ask the user to click the Amp Browser Bridge icon in Chrome and click Allow next to “${name}”.${code} Then call browser_status again. The request shows in the popup for up to 10 minutes after each browser_status call, and Chrome keeps only the 5 newest: if the user can't find it, call browser_status again to show it again and have them reopen the popup. When pairing several machines, pair them one at a time.${kept}`)
  }
  // Still on the old shared key: say how to move off it, without stopping the thread.
  if (client.kind === 'legacy' && s.address) {
    s.upgrade = process.env.AMP_ORB
      ? 'This orb uses the old shared setup key. When convenient, ask the user to copy the orbs key (Setup and status → Copy orbs key) into BROWSER_BRIDGE_KEY.'
      : `This machine uses the old shared setup key. To pair it with its own key, call browser_status with address ${JSON.stringify(s.address)} and have the user allow it in Chrome.`
  }
  delete s.address
  if (!s.tabs?.length && !s.can_open_tabs) return out('Ask the user to open the page and click Lend this tab in the extension popup.')
  if (s.handoff?.state === 'waiting') return out('Your handoff card is still waiting for the user. Call browser_handoff again to wait for it; the tab stays theirs until they click Continue.')
  return out()
}

async function call(client: BridgeClient, ctx: PluginToolContext, tool: string, args: Record<string, unknown>) {
  const reply = await client.call(ctx.thread.id, tool, args, ctx.signal)
  if (reply.error) throw new Error(reply.unknown ? `${reply.error} Check the page before retrying.` : reply.error)
  return reply.result
}

// ---- Approval, once per thread ----
//
// A person answers once for each thread: whether it may read the Amp tabs, and whether it may also
// act in them. Chrome still applies each machine's grant and each tab's setting to every command;
// this is the person's say over which threads use their browser at all.

/** What a person let each thread do, scoped to browser key and thread, on every Amp tab. */
const grants = new Map<string, 'read' | 'act'>()
/** Tools that show a thread what is on a page; the thread's first one asks to read. */
const READING = new Set(['snapshot', 'screenshot', 'wait_for'])
const READ = 'Allow reading'
const READ_ACT = 'Allow reading and acting'
const ACT = 'Allow acting'

async function approve(amp: PluginAPI, client: BridgeClient, ctx: PluginToolContext, tool: string, input: Record<string, unknown>) {
  const key = `${client.gateId} ${ctx.thread.id}`
  const granted = grants.get(key)
  const acting = MUTATING.has(tool) || tool === 'open_tab'
  // Reading needs no check of its own once the thread may read; the extension refuses what it must.
  if (!acting && granted) return
  if (tool === 'click') {
    const hasRef = input.ref != null
    const hasXY = input.x != null || input.y != null
    if (hasRef === hasXY) {
      throw new Error('Pass either ref (from browser_snapshot) or finite x and y viewport coordinates (from browser_screenshot), not both.')
    }
    if (hasXY) {
      if (!Number.isFinite(Number(input.x)) || !Number.isFinite(Number(input.y))) {
        throw new Error('x and y must be finite viewport pixel numbers.')
      }
      input.x = Math.round(Number(input.x))
      input.y = Math.round(Number(input.y))
    }
  }
  // Don't ask the user to approve something the extension will refuse anyway.
  const { extension_connected, tabs = [], can_open_tabs, machine, error, paired } = await client.request(ctx.thread.id, '/status', { signal: ctx.signal })
  if (!extension_connected) throw new Error('The browser extension is not connected to the reflector. Ask the user to open Chrome.')
  if (error) throw new Error(error)
  if (paired === false) throw new Error("Chrome hasn't approved this machine yet. Call browser_status and ask the user to allow it in the extension popup.")
  type AmpTab = { tab: number; title?: string; url?: string; site: string; domain?: string; access: 'read' | 'site' | 'any'; opened_by_amp: boolean }
  if (!acting) {
    const tab: AmpTab | undefined = tabs.find((t: AmpTab) => t.tab === input.tab)
    if (!tab) throw new Error(`Tab ${input.tab} isn't an Amp tab. browser_status lists the tabs the user lent and the tabs Amp opened; ask the user to lend the page, or open it with browser_open_tab.`)
    // A machine Chrome keeps read only can't act, so don't offer it.
    const canAct = !machine || machine.access === 'act'
    const answer = await ctx.ui.select({
      title: 'Amp wants to read your browser',
      message: `Read your Amp tabs, starting with “${(tab.title || 'Untitled').slice(0, 100)}” (${tab.url || tab.site}).${canAct ? '\n\nActing also lets it click, type and navigate there without asking again.' : ''}`,
      options: canAct ? [READ, READ_ACT, 'Deny'] : [READ, 'Deny'],
      requireHuman: true,
    })
    if (answer === READ || answer === READ_ACT) grants.set(key, answer === READ ? 'read' : 'act')
    else throw new Error('The user denied this thread access to their browser.')
    return
  }
  // The machine's own grant comes before any tab's setting: no tab setting unlocks a read only machine.
  if (machine && machine.access !== 'act') {
    const who = machine.kind === 'orbs' ? 'Orbs' : machine.kind === 'legacy' ? 'Old shared setup key' : `“${machine.name}”`
    throw new Error(`Chrome lets this machine read Amp tabs but not change them. Ask the user to choose Can act for ${who} under Machines in the extension popup.`)
  }
  let tab: AmpTab | undefined
  if (tool === 'open_tab') {
    if (!can_open_tabs) throw new Error('The user has not let Amp open tabs. Ask them to turn on "Let Amp open tabs" in the extension popup, or to lend a tab.')
  } else {
    tab = tabs.find((t: AmpTab) => t.tab === input.tab)
    if (!tab) throw new Error(`Tab ${input.tab} isn't an Amp tab. browser_status lists the tabs the user lent and the tabs Amp opened; ask the user to lend the page, or open it with browser_open_tab.`)
    if (tab.access === 'read') throw new Error(`Tab ${tab.tab} is read only. Ask the user to let Amp act on it in the extension popup.`)
  }
  let url: URL | null = null
  let d: { role?: string; name?: string; url: string; secret?: boolean; doc?: string; focused?: number; token?: string; crop?: string } | null = null
  if (tool === 'navigate' || tool === 'open_tab') {
    try {
      url = new URL(String(input.url))
    } catch {
      throw new Error('navigate needs an absolute http(s) URL.')
    }
    // The extension refuses these too; say so before asking the user to approve.
    if (isWebStore(url)) {
      throw new Error("Chrome never lets extensions control Chrome Web Store pages (chromewebstore.google.com and chrome.google.com/webstore), so Amp can't open or use this page, now or on a retry. Ask the user to do this step in Chrome by hand.")
    }
    // The extension refuses other schemes on every tab, so no access setting would help.
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('navigate needs an absolute http(s) URL.')
    // The extension refuses another site on a tab limited to one; say so before asking the user.
    if (tab?.access === 'site' && tab.domain != null && !onTabSite(tab, url)) {
      throw new Error(`Tab ${tab.tab} is limited to ${tab.site}. Ask the user to choose Any site for it in the extension popup.`)
    }
  } else {
    // Without a ref (press on whatever has focus), describe returns only the page's URL.
    d = await call(client, ctx, 'describe', { ref: input.ref, x: input.x, y: input.y, tab: input.tab })
    // A key for whatever has focus goes only to the page the user approved it on.
    if (tool === 'press' && !input.ref && d?.doc) Object.assign(input, { doc: d.doc, url: d.url, focused: d.focused })
    // A coordinate click locks the hit element and scroll offsets that the user approved.
    if (tool === 'click' && input.ref == null) {
      if (!d?.token) throw new Error('Could not verify the target at those coordinates.')
      input.token = d.token
    }
    // A value the prompt hid stays hidden in the result, even if the field stops being a password.
    if (tool === 'fill' && d?.secret) input.secret = true
  }
  if (granted === 'act') return
  let what: string
  if (url) {
    what =
      tool === 'open_tab'
        ? `Open ${url.href} (site **${url.origin}**) in a new background tab.`
        : `Open ${url.href} (site **${url.origin}**) in tab ${tab!.tab}.`
  } else {
    const element = d!.role ? `${d!.role}${d!.name ? ` “${d!.name}”` : ''}` : 'the focused element'
    const enter = input.submit ? ', then press Enter' : ''
    const text = String((tool === 'fill' ? input.value : input.text) ?? '')
    // Fill never shows what goes into a password or one-time-code field.
    const shown = tool === 'fill' && d!.secret ? `(hidden: ${[...text].length} characters)` : text.slice(0, 300) || '(clear the field)'
    what = {
      click: () => input.ref == null ? `Click ${element} at (${input.x}, ${input.y}) on ${d!.url}.` : `Click ${element} on ${d!.url}.`,
      press: () => `Press ${String(input.key)} on ${element} on ${d!.url}.`,
      select: () => `Select “${String(input.value)}” in ${element} on ${d!.url}.`,
      fill: () => `Fill ${element} on ${d!.url}${enter}:\n\n> ${shown}`,
      type: () => `Type into ${element} on ${d!.url}${enter}:\n\n> ${shown}`,
    }[tool]!()
    if (tool === 'click' && input.ref == null) {
      if (!d?.crop) throw new Error('Could not capture a visual preview for this coordinate click.')
      let cropUrl: string
      try {
        ;({ url: cropUrl } = await amp.attachments.upload({ data: Buffer.from(d.crop, 'base64'), mimeType: 'image/jpeg' }))
      } catch {
        throw new Error('Could not upload the visual preview for this coordinate click, so no prompt was shown.')
      }
      what += `\n\n![Click target](${cropUrl})`
    }
  }
  const answer = await ctx.ui.select({
    title: `Amp wants to ${tool} in your browser`,
    message: `${what}\n\nAllowing lets this thread act in every Amp tab without asking again.`,
    options: [ACT, 'Deny'],
    requireHuman: true,
  })
  if (answer === ACT) grants.set(key, 'act')
  else throw new Error('The user denied this browser action.')
}

// ---- Site scope ----
//
// Copies of extension/scope.js, so the plugin refuses before asking the user what the extension
// would refuse anyway. test/scope.test.ts runs both on the same cases to keep them in step.

/** Whether a URL is a Chrome Web Store page, which Chrome never lets an extension control. */
export const isWebStore = (url: URL) => url.hostname === 'chromewebstore.google.com' || (url.hostname === 'chrome.google.com' && /^\/webstore(\/|$)/.test(url.pathname))

/** Whether a URL is on an Amp tab's site: its scheme and registrable domain, or exactly its origin when it has no domain. */
export function onTabSite(tab: { site: string; domain?: string }, url: URL): boolean {
  return tab.domain ? url.protocol === new URL(tab.site).protocol && (url.hostname === tab.domain || url.hostname.endsWith(`.${tab.domain}`)) : url.origin === tab.site
}

// ---- Bot challenges ----

type Challenge = { vendor: string; kind: 'non-interactive' | 'interactive' | 'block'; signal: string; url: string; waited_ms: number }

/** What the agent should do about a bot challenge the extension found on the page (extension/challenge.js). */
export function challengeAdvice(c: Challenge): string {
  let site = c.url
  try {
    site = new URL(c.url).origin
  } catch {}
  if (c.kind === 'block') {
    return `${site} refused the visit (${c.vendor} block page, ${c.signal}). Don't retry or reload: that makes the block worse for the user's IP and account. Stop and tell the user.`
  }
  const still = c.waited_ms > 0 ? `, still there after ${Math.round(c.waited_ms / 1000)} s` : ''
  return `${site} shows a ${c.vendor} bot check (${c.signal}${still}). Don't retry, reload or try to solve it: call browser_handoff with a message like "Complete the security check on ${site}, then click Continue", then take a new snapshot.`
}

// ---- Tools ----

const ref = { type: 'string', description: 'Element ref such as e12 from the latest browser_snapshot of the same tab.' }
const tab = { type: 'number', description: 'The Amp tab to use: an id from browser_status (tabs the user lent and tabs Amp opened) or from browser_open_tab.' }
/** Tools that change the page: the extension refuses them on a read only tab, and the user lets each thread act. */
const MUTATING = new Set(['click', 'type', 'fill', 'press', 'select', 'navigate'])
const tools: { name: string; title: string; description: string; properties?: Record<string, object>; required?: string[]; defer?: boolean }[] = [
  // The only tool in every thread's tool list, so a thread knows what "I lent you a tab" means
  // without first searching for the deferred browser_* tools.
  { name: 'status', title: 'Browser status', defer: false, description: "Amp Browser Bridge: the user can lend you tabs in their own Chrome through its extension. Call this first when the user says they lent (or will lend) you a tab, or asks you to use their browser, their Chrome or a site they're signed in to; don't use agent-browser or a sandbox browser for that. It reports whether their Chrome is connected, every Amp tab (\`tabs\`: id, title, URL, access, site, whether Amp opened it, and the thread that last used it), whether you may open tabs (\`can_open_tabs\`), and how this thread's latest handoff stands (waiting, continued or ended). Amp tabs are shared: any thread may use any of them. Every other browser_* tool takes the \`tab\` id; pick the one the user meant, ask if it isn't clear, and don't use a tab another thread is working in. Call it again after a browser_handoff call fails. When it returns `next`, tell the user that step and wait for them; don't retry. The other browser_* tools (snapshot, screenshot, click, type, navigate, handoff and more) may come through tool_search. To pair this machine, pass the browser address (abb2a_…) the user copies from Chrome as address; it is not a secret.", properties: { address: { type: 'string', description: "The user's browser address (abb2a_…), from Chrome's Setup and status page, to pair this machine. Only when browser_status asks for it." } } },
  { name: 'open_tab', title: 'Open tab', description: "Open a URL in a new background tab in the green Amp tab group, and return its `tab` id for the other tools. Like every Amp tab, any thread may use it; it closes after 10 idle minutes. Needs the user's approval and their \"Let Amp open tabs\" setting. Close it with browser_close_tab when done. Like browser_navigate, it reports a bot check or block page in challenge and next.", properties: { url: { type: 'string' } }, required: ['url'] },
  { name: 'close_tab', title: 'Close tab', description: 'Close a tab Amp opened. Tabs the user lent stay open; only they can stop lending them.', properties: { tab }, required: ['tab'] },
  { name: 'snapshot', title: 'Read page', description: "Outline of a tab's accessibility tree, with refs (e1, e2, ...) on interactive elements for the action tools; refs expire when the page changes. Work in a loop: read the page, act with the narrowest tool, then read it again to check, since an action that returned may not have worked. If the page is a bot check or block page, the outline starts with what to do instead.", properties: { tab }, required: ['tab'] },
  { name: 'screenshot', title: 'Screenshot', description: "JPEG of a tab's viewport, plus its CSS pixel dimensions for coordinate clicks.", properties: { tab }, required: ['tab'] },
  { name: 'wait_for', title: 'Wait for page', description: 'Wait until the page shows text, its URL contains url, or an element with role (and name) appears; all given conditions must hold. Fails after timeout_ms. Read the page again afterwards.', properties: { text: { type: 'string', description: 'Text on the page; case-insensitive.' }, url: { type: 'string', description: 'A substring of the URL.' }, role: { type: 'string', description: 'A role as browser_snapshot shows it, such as button or heading.' }, name: { type: 'string', description: "Part of the element's name; needs role." }, timeout_ms: { type: 'number', description: 'Default 10000, at most 20000.' }, tab }, required: ['tab'] },
  { name: 'scroll', title: 'Scroll', description: 'Scroll the page by delta_y pixels (negative scrolls up).', properties: { delta_y: { type: 'number' }, tab }, required: ['delta_y', 'tab'] },
  { name: 'click', title: 'Click', description: 'Click an element by ref (preferred, from browser_snapshot), or at viewport CSS coordinates x and y (from browser_screenshot, for canvas or unlabelled UI). Needs the user\'s approval, which they give once for each thread.', properties: { ref, x: { type: 'number', description: 'Horizontal CSS viewport pixel coordinate from browser_screenshot (omit ref).' }, y: { type: 'number', description: 'Vertical CSS viewport pixel coordinate from browser_screenshot (omit ref).' }, tab }, required: ['tab'] },
  { name: 'type', title: 'Type', description: "Replace a field's contents by ref; submit presses Enter afterwards. For a code editor (CodeMirror, Ace), pass the ref of its textbox, which replaces all of its text. Fails rather than reporting success when the field doesn't take the text. Needs the user's approval. Use browser_fill for passwords and one-time codes.", properties: { ref, text: { type: 'string' }, submit: { type: 'boolean' }, tab }, required: ['ref', 'text', 'tab'] },
  { name: 'fill', title: 'Fill field', description: "Like browser_type, but on password and one-time-code fields the value is hidden in the approval prompt and the result. Only enter credentials the user gave you; otherwise hand off. Needs the user's approval.", properties: { ref, value: { type: 'string' }, submit: { type: 'boolean' }, tab }, required: ['ref', 'value', 'tab'] },
  { name: 'press', title: 'Press key', description: "Press a key such as Enter, Escape, Tab or ArrowDown, optionally with Shift+, Control+, Alt+ or Meta+. With ref it focuses that element first; without, the key goes to whatever has focus. Shortcuts follow the user's platform: select all is Meta+a on macOS. Needs the user's approval.", properties: { key: { type: 'string' }, ref, tab }, required: ['key', 'tab'] },
  { name: 'select', title: 'Select option', description: "Choose an option of a <select> by ref, by its value or label. For a custom dropdown, click it, then click the option. Needs the user's approval.", properties: { ref, value: { type: 'string', description: "The option's value or label." }, tab }, required: ['ref', 'value', 'tab'] },
  { name: 'navigate', title: 'Navigate', description: "Load an HTTP(S) URL in a tab and wait for it to load. Needs the user's approval; a tab limited to one site stays on it unless the user allows any site. Returns url and title, plus download when the URL started a download instead of loading a page (the tab stays where it was); when the page is a bot check (Cloudflare, a captcha wall) or an \"access denied\" block page, also challenge and next: follow next, usually browser_handoff, and never retry the navigation.", properties: { url: { type: 'string' }, tab }, required: ['url', 'tab'] },
  { name: 'handoff', title: 'Hand tab to user', description: 'Show the user a card on a tab and wait (up to 30 minutes) until they click Continue. Use for logins, 2FA, captchas, bot checks and payments; never solve a captcha or do those yourself, and don\'t retry a site that blocks you. If an earlier call failed while this thread\'s card was still showing, calling it again waits for that card instead of showing a new one.', properties: { message: { type: 'string', description: 'What the user should do, e.g. "Sign in to GitHub, then click Continue".' }, tab }, required: ['message', 'tab'] },
]

async function handoff(client: BridgeClient, ctx: PluginToolContext, message: string, tab: unknown) {
  // If this thread's earlier call lost its wait, Chrome hands back that card instead of a new one.
  const { handoff_id: id, resumed, message: shown } = await call(client, ctx, 'handoff', { message, tab })
  // Poll in 25s slices so idle HTTP timeouts on proxies never cut off a 30-minute wait.
  let outage = 0
  while (!ctx.signal.aborted) {
    let reply: any
    try {
      reply = await client.request(ctx.thread.id, `/handoff/${id}?wait=25000`, { signal: ctx.signal })
      outage = 0
    } catch (error: any) {
      if (ctx.signal.aborted) break
      if (error?.transient && ++outage <= 40) {
        await Bun.sleep(3000)
        continue
      }
      throw new Error(`Lost the wait for the handoff (${error?.message ?? error}). The card may still be showing: call browser_handoff again to keep waiting for it, or browser_status to see whether the user continued.`)
    }
    if (reply.error) throw new Error(reply.error)
    if (!reply.result?.waiting) return JSON.stringify(resumed ? { ...reply.result, resumed_handoff: shown } : reply.result)
  }
  await client.request(ctx.thread.id, `/handoff/${id}/cancel`, { method: 'POST' }).catch(() => {})
  throw new Error('Cancelled.')
}

export default async function (amp: PluginAPI) {
  if (process.env.AMP_BROWSER_BRIDGE_ROLE === 'off') return

  for (const t of tools) {
    amp.registerTool({
      name: `browser_${t.name}`,
      title: t.title,
      defer: t.defer,
      transcriptGroup: { active: 'Using your browser', complete: 'Used your browser' },
      description: `${t.description} Acts in the user's real, signed-in Chrome.`,
      inputSchema: { type: 'object', properties: t.properties ?? {}, required: t.required ?? [], additionalProperties: false },
      async execute(input, ctx) {
        if (t.name === 'status') return status(ctx, input.address)
        const client = clientFor()
        if (t.name === 'handoff') return handoff(client, ctx, String(input.message ?? ''), input.tab)
        if (MUTATING.has(t.name) || t.name === 'open_tab' || READING.has(t.name)) await approve(amp, client, ctx, t.name, input)
        if (ctx.signal.aborted) throw new Error('Cancelled.')
        const result = await call(client, ctx, t.name, input)
        if (t.name === 'screenshot') {
          const meta = result.width && result.height
            ? [{ type: 'text' as const, text: `Viewport: ${result.width}x${result.height} CSS px (use 0..${result.width}, 0..${result.height} if passing x, y to browser_click).` }]
            : []
          try {
            const { url } = await amp.attachments.upload({ data: Buffer.from(result.data, 'base64'), mimeType: 'image/jpeg' })
            return [{ type: 'image', mimeType: 'image/jpeg', url }, ...meta]
          } catch {
            return [{ type: 'image', mimeType: 'image/jpeg', data: result.data }, ...meta]
          }
        }
        const advice = result.challenge ? challengeAdvice(result.challenge) : ''
        if (t.name === 'snapshot') return `${advice ? `${advice}\n\n` : ''}${result.title}\n${result.url}${result.truncated ? '\n(truncated)' : ''}\n\n${result.outline}`
        return JSON.stringify(advice ? { ...result, next: advice } : result)
      },
    })
  }
}
