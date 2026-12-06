// Per-machine pairing: a runner pairs from the browser address, the user compares the code and
// allows it in the real popup, and Chrome holds each machine to its grant even when a client skips
// the plugin's prompts. Also the orbs key, revoking, denying, and migrating from the old shared key.
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createClient, createKeyClient, createMachineClient, generateMachineKey, machineIdentity, parseAddress, sealMachineRequest } from '../../plugin/crypto'
import { BRIDGE, PAGE, check, done, evaluate, message, openPopup, openSetupPage, pair, reloadExtension, shot, showTab, until, wakeWorker } from './lib'

const T = 'T-00000000-0000-0000-0000-0000000000d1'
let { send: sw } = await wakeWorker()
await pair()
await until(async () => (await message({ action: 'state' })).connected === true)
const tabId = await evaluate(sw, `chrome.tabs.query({url: '${PAGE}/*'}).then(t => t[0].id)`)
await showTab(`${PAGE}/`)
await message({ action: 'lend', tabId })
await message({ action: 'access', tabId, access: 'site' })

// A new install: one Orbs entry on Read only, and no old shared key.
{
  const s = await message({ action: 'state' })
  check('a new install lists only Orbs, read only', s.machines.length === 1 && s.machines[0].kind === 'orbs' && s.machines[0].access === 'read', s.machines)
  const old = await message({ action: 'setupKey' })
  check('a new install hands out no old shared setup key', old.ok === false && !old.setupKey, old)
}

// The plugin on a runner that passes no secrets to its threads.
delete process.env.BROWSER_BRIDGE_KEY
const runnerHome = join(process.env.E2E_HOME!, 'runner')
process.env.AMP_BROWSER_BRIDGE_HOME = runnerHome
process.env.AMP_BROWSER_BRIDGE_NAME = 'wandi-gateway'
const plugin = (await import('../../plugin/index')).default
const tools = new Map<string, any>()
await plugin({ registerTool: (t: any) => tools.set(t.name, t), logger: { log() {} }, onDispose() {}, attachments: { upload: async () => ({ url: 'https://ampcode.com/x.jpg' }) } } as any)
let prompts = 0
let lastPrompt: any = null
// Allows whatever the prompt offers first: reading, or acting.
const ctx = { thread: { id: T }, signal: new AbortController().signal, logger: { log() {} }, ui: { select: async (o: any) => (prompts++, (lastPrompt = o), o.options[0]) } }
const run = async (name: string, input: any = {}) => {
  try {
    return { ok: await tools.get(name).execute(name === 'browser_status' ? input : { tab: tabId, ...input }, ctx) }
  } catch (e: any) {
    return { err: e.message as string }
  }
}
const status = async (input: any = {}) => JSON.parse((await run('browser_status', input)).ok ?? '{}')

const unset = await run('browser_status')
check('an unpaired machine is told to ask for the browser address', /Copy browser address/.test(unset.err ?? '') && /address/.test(unset.err ?? ''), unset)
check('and nothing is written before the user gives one', !existsSync(runnerHome))

const { address } = await message({ action: 'address' })
check('the browser address names the local reflector', /^abb2a_[A-Za-z0-9_-]{87}@http:\/\/127\.0\.0\.1:19989$/.test(address), address)
const asked = await status({ address })
const file = join(runnerHome, 'machine.json')
check('browser_status with the address saves this machine\'s own key, readable only by its user, as a candidate', existsSync(file) && (statSync(file).mode & 0o077) === 0 && JSON.parse(readFileSync(file, 'utf8')).candidate === address && !JSON.parse(readFileSync(file, 'utf8')).address)
const code = /code is (\d{3} \d{3})/.exec(asked.next ?? '')?.[1]
check('it says to allow wandi-gateway in Chrome, with a code', asked.paired === false && /Allow next to “wandi-gateway”/.test(asked.next) && !!code, asked)
const early = await run('browser_snapshot')
check('an unpaired machine can\'t read tabs', /hasn't approved/.test(early.err ?? ''), early)

// The popup shows the request with the same code; the badge asks for you.
{
  const popup = await openPopup(`${PAGE}/`)
  const row = `#pairRequests li`
  const shown = await evaluate(popup.page, `(() => { const li = document.querySelector('${row}'); return li && {name: li.querySelector('.title').textContent, code: li.querySelector('.code').textContent} })()`)
  check('the popup shows the machine\'s name and the same code', shown?.name === 'wandi-gateway' && shown?.code === code, { shown, code })
  check('the badge says PAIR', (await evaluate(sw, `chrome.action.getBadgeText({})`)) === 'PAIR')
  await shot('1-pair-request')
  await popup.clickQuery(`${row} button.primary`)
  check('Allow takes the request away and counts the machine', await until(async () => !(await popup.visible('pairing')) && /2 machines/.test(await popup.text('summary'))))
  await popup.close()
  const setup = await openSetupPage()
  check('the setup page lists it under Machines, read only', await until(async () => (await evaluate(setup.page, `(() => { const li = document.querySelector('#machines li:not([data-machine="orbs"])'); return li ? li.querySelector('.title').textContent + '|' + li.querySelector('[aria-pressed="true"]').textContent : '' })()`)) === 'wandi-gateway|Read only'))
  await evaluate(setup.page, `document.getElementById('machines').scrollIntoView({block: 'center'})`)
  await shot('2-machines')
}

const paired = await status()
check('once Chrome allows it, the address becomes the one in use', JSON.parse(readFileSync(file, 'utf8')).address === address && !JSON.parse(readFileSync(file, 'utf8')).candidate)
check('once allowed, it is read only, apart from the tab\'s own setting', paired.paired === true && paired.machine?.name === 'wandi-gateway' && paired.machine.access === 'read' && paired.tabs?.[0]?.access === 'site', paired)
check('plugins from before pairing don\'t see the tab as actionable', paired.tab?.allow_actions === false && paired.tab?.any_origin === false, paired.tab)
check('a read only machine reads the page', ((await run('browser_snapshot')).ok ?? '').includes('Bridge test page'))
check('after the user lets the thread read, without being offered acting', prompts === 1 && lastPrompt?.options?.join('|') === 'Allow this thread to read|Deny', lastPrompt?.options)
const refused = await run('browser_click', { ref: 'e1' })
check('the plugin refuses to act before asking, and points to Can act for this machine, not the tab', /Can act for “wandi-gateway”/.test(refused.err ?? '') && prompts === 1, refused)

// A compromised machine skips the plugin and its prompts: Chrome still refuses what its grant doesn't allow.
const saved = JSON.parse(readFileSync(file, 'utf8'))
const direct = createMachineClient(parseAddress(address), saved.key, 'wandi-gateway')
const bypass = await direct.call(T, 'navigate', { tab: tabId, url: `${PAGE}/other.html` })
check('Chrome refuses actions from a read only machine that skips the plugin', /read Amp tabs but not change them/.test(bypass.error ?? ''), bypass)
check('the tab stayed where it was', !(await evaluate(sw, `chrome.tabs.get(${tabId}).then(t => t.url)`)).includes('other.html'))
for (const tool of ['open_tab', 'close_tab', 'click', 'type', 'fill', 'press', 'select', 'scroll']) {
  const r = await direct.call(T, tool, { tab: tabId, url: `${PAGE}/`, ref: 'e1', text: 'x', value: 'x', key: 'Enter', delta_y: 300 })
  if (!/not change them/.test(r.error ?? '')) check(`Chrome refuses ${tool} from a read only machine`, false, r)
}

// Someone claiming the paired machine's public key without its private key is turned away.
{
  const browserPk = parseAddress(address).browserPk
  const realPk = machineIdentity(saved.key, browserPk).pk
  const impostor = { ...machineIdentity(generateMachineKey(), browserPk), pk: realPk }
  const banner = (await (await fetch(`${BRIDGE}/banner`, { headers: { 'x-bridge-addr': parseAddress(address).gate } })).json()).banner
  const sealed = sealMachineRequest(impostor, banner, { thread: T, method: 'GET', path: '/status', body: '', name: 'wandi-gateway' })
  const res = await fetch(`${BRIDGE}/forward`, { method: 'POST', headers: { 'x-bridge-addr': parseAddress(address).gate, 'content-type': 'application/json' }, body: JSON.stringify(sealed.envelope) })
  check('a request with a forged machine proof is rejected', res.status === 401, res.status)
}

// Can act, clicked on the setup page: the tab's own setting applies again, with the plugin's prompts.
const machineId = (await message({ action: 'state' })).machines.find((m: any) => m.kind === 'machine').id
await (await openSetupPage()).clickQuery(`#machines li[data-machine="${machineId}"] [data-access="act"]`)
await until(async () => (await message({ action: 'state' })).machines.find((m: any) => m.id === machineId)?.access === 'act')
const acting = await status()
check('Can act shows the tab\'s own setting', acting.tabs?.[0]?.access === 'site' && acting.tab?.allow_actions === true, acting)
const snap = (await run('browser_snapshot')).ok as string
const btn = snap.split('\n').find((l) => /button "Press me"/.test(l))?.match(/\[(e\d+)\]/)?.[1]
const clicked = await run('browser_click', { ref: btn })
check('a machine that can act clicks after the user lets the thread act', !!clicked.ok && prompts === 2 && lastPrompt?.options?.[0] === 'Allow this thread to act', clicked)
{
  const s = await message({ action: 'state' })
  const m = s.machines.find((m: any) => m.kind === 'machine')
  check('Machines shows when it was last used', m.lastUsed > Date.now() - 60_000, m)
}

// A handoff belongs to its thread on the machine that started it. Thread ids show in every
// machine's status, so another machine using the same id can't resume, poll or cancel it.
{
  const orbs = createKeyClient((await message({ action: 'orbsKey' })).orbsKey)
  const started = await direct.call(T, 'handoff', { tab: tabId, message: 'Sign in, then click Continue' })
  const id = started.result?.handoff_id
  const resumed = await orbs.call(T, 'handoff', { tab: tabId, message: 'x' })
  check('another machine with the same thread id can\'t resume the handoff', !!id && !resumed.result?.handoff_id && /already waiting/.test(resumed.error ?? ''), { started, resumed })
  const poll = await orbs.request(T, `/handoff/${id}?wait=0`)
  const cancel = await orbs.request(T, `/handoff/${id}/cancel`, { method: 'POST' })
  check('nor poll or cancel it', /another thread/.test(poll.error ?? '') && /another thread/.test(cancel.error ?? ''), { poll, cancel })
  check('the card is still up', (await message({ action: 'state' })).handoffs.length === 1)
  check('its own machine sees it waiting', (await direct.request(T, '/status')).handoff?.state === 'waiting')
  await direct.request(T, `/handoff/${id}/cancel`, { method: 'POST' })
}

// Trying another browser's address keeps this one in use until that browser allows the machine.
{
  const { formatAddress } = await import('../../plugin/crypto')
  const { createECDH, randomBytes } = await import('node:crypto')
  const e = createECDH('prime256v1')
  e.generateKeys()
  const elsewhere = formatAddress({ gate: randomBytes(32).toString('base64url'), browserPk: e.getPublicKey(null, 'compressed'), relay: BRIDGE })
  const s = await status({ address: elsewhere })
  check('an offline candidate browser reports itself, not the working browser\'s tabs', s.extension_connected === false && s.candidate === true && /keeps using the browser it used before/.test(s.next) && !s.tabs?.length, s)
  check('and doesn\'t replace the working one', JSON.parse(readFileSync(file, 'utf8')).address === address)
  // This browser's gate with another browser's key: Chrome is open but can't read the request (HTTP 401).
  const wrongKey = formatAddress({ ...parseAddress(address), browserPk: e.getPublicKey(null, 'compressed') })
  const rejected = await status({ address: wrongKey })
  check('a rejected request is reported as such, not as Chrome being closed', /didn't accept/.test(rejected.next ?? '') && !/open Chrome/.test(rejected.next ?? '') && !rejected.tabs, rejected)
  const back = await status({ address })
  check('giving the working address again drops the candidate', back.paired === true && !JSON.parse(readFileSync(file, 'utf8')).candidate, back)
  check('and every tool still reaches the working browser', ((await run('browser_snapshot')).ok ?? '').includes('Bridge test page'))
  // 0x05 is never a valid compressed-point prefix.
  const bad = await run('browser_status', { address: `abb2a_${Buffer.concat([Buffer.alloc(32, 7), Buffer.from([5]), Buffer.alloc(32, 9)]).toString('base64url')}` })
  check('an address with an invalid key is refused before it is saved', /invalid key/.test(bad.err ?? '') && JSON.parse(readFileSync(file, 'utf8')).address === address, bad)
}

// Revoke: the machine has to pair again.
{
  const setup = await openSetupPage()
  await setup.clickQuery(`#machines li[data-machine="${machineId}"] > button`) // Revoke
  check('Revoke on the setup page removes it from the list', await until(async () => !(await evaluate(setup.page, `!!document.querySelector('#machines li[data-machine="${machineId}"]')`))))
}
const revoked = await status()
check('a revoked machine is asked to pair again', revoked.paired === false && /Allow next to/.test(revoked.next), revoked)
check('and can no longer read tabs', /hasn't approved/.test((await run('browser_snapshot')).err ?? ''))

// Deny: the thread stops asking.
await message({ action: 'denyMachine', id: (await message({ action: 'state' })).pairRequests[0].id })
const denied = await status()
check('a denied machine is told so, and to stop asking', denied.paired === false && /denied/.test(denied.next) && (await message({ action: 'state' })).pairRequests.length === 0, denied)

// Orbs: one shared credential, read only until the user says otherwise, and a new key on revoke.
{
  const orbsKey = (await message({ action: 'orbsKey' })).orbsKey
  const orbs = createKeyClient(orbsKey)
  const s = await orbs.request(T, '/status')
  check('the orbs key works with no pairing, read only by default', s.paired === true && s.machine?.kind === 'orbs' && s.machine.access === 'read', s)
  check('Chrome refuses actions over the orbs key while orbs are read only', /orbs read Amp tabs but not change them/.test((await orbs.call(T, 'click', { tab: tabId, ref: 'e1' })).error ?? ''))
  await message({ action: 'revokeMachine', id: 'orbs' })
  const after = await orbs.request(T, '/status')
  check('New key for orbs turns the old orbs key away, telling it to copy the new one', /Copy orbs key/.test(after.error ?? '') && !after.tabs.length && (await message({ action: 'state' })).pairRequests.length === 0, after)
  const fresh = createKeyClient((await message({ action: 'orbsKey' })).orbsKey)
  check('and the new orbs key works', (await fresh.request(T, '/status')).paired === true)
}

// Migration: a browser that used the old shared key keeps accepting it, with the access it had,
// until the user revokes it; the plugin says how to move off it.
{
  const before = await evaluate(sw, `chrome.storage.local.get(['bridgeKey']).then(s => s.bridgeKey.secret)`)
  // As an older version left it: the key used, and no machines yet.
  await evaluate(sw, `chrome.storage.local.remove('machines').then(() => chrome.storage.local.set({everUsed: true}))`)
  ;({ send: sw } = await reloadExtension())
  await until(async () => (await message({ action: 'state' })).connected === true)
  const s = await message({ action: 'state' })
  check('after the update, the old shared key is listed and can act', s.machines.some((m: any) => m.kind === 'legacy' && m.access === 'act'), s.machines)
  const setupKey = (await message({ action: 'setupKey' })).setupKey
  check('the old setup key is the one Amp already holds', setupKey === `abb1_${before}@${BRIDGE}`)
  const tab2 = await evaluate(sw, `chrome.tabs.query({url: '${PAGE}/*'}).then(t => t[0].id)`)
  await message({ action: 'lend', tabId: tab2 })
  // An old plugin (or this one) with the old key in BROWSER_BRIDGE_KEY keeps working on the next update.
  const legacy = createClient(setupKey)
  const ls = await legacy.request(T, '/status')
  check('the old shared key still reads tabs after the update', ls.extension_connected === true && ls.tabs?.length === 1 && ls.machine?.kind === 'legacy', ls)
  // Read only on the old key: its plugins still see the tab's own setting, so they try, and Chrome's
  // refusal names the machine's grant rather than sending the user to the tab's.
  await message({ action: 'machineAccess', id: 'legacy', access: 'read' })
  const lr = await legacy.request(T, '/status')
  const lclick = await legacy.call(T, 'click', { tab: tab2, ref: 'e1' })
  check('the old key on Read only keeps the tab\'s own setting, and Chrome names the grant', lr.tab?.allow_actions === true && /read Amp tabs but not change them/.test(lclick.error ?? ''), { tab: lr.tab, lclick })
  await message({ action: 'machineAccess', id: 'legacy', access: 'act' })
  process.env.AMP_BROWSER_BRIDGE_HOME = join(process.env.E2E_HOME!, 'old-runner')
  process.env.BROWSER_BRIDGE_KEY = setupKey
  const up = await status()
  check('the plugin on the old key says how to pair this machine', up.extension_connected === true && /call browser_status with address "abb2a_/.test(up.upgrade ?? '') && up.address === undefined, up)
  const asking = await status({ address })
  check('asking to pair from the old key reports the pairing, not the old key\'s tabs', asking.paired === false && /keeps using/.test(asking.next) && !asking.tabs?.length, asking)
  check('while page tools keep using the old key until Chrome allows it', ((await run('browser_snapshot', { tab: tab2 })).ok ?? '').includes('Bridge test page'))
  // Back to a machine with only the old key, for the revoke checks below.
  rmSync(join(process.env.AMP_BROWSER_BRIDGE_HOME!, 'machine.json'))
  await message({ action: 'revokeMachine', id: 'legacy' })
  const gone = await legacy.request(T, '/status')
  check('once revoked, the old key gets a clear next step instead of tabs', /no longer accepts the old shared setup key/.test(gone.error ?? '') && !gone.tabs?.length, gone)
  const pluginGone = await status()
  check('the plugin passes that next step on', /Copy browser address/.test(pluginGone.next ?? ''), pluginGone)
  check('and Chrome refuses page tools over the old key', /no longer accepts/.test((await legacy.call(T, 'snapshot', { tab: tab2 })).error ?? ''))
  await message({ action: 'stop', tabId: tab2 })
}
done()
