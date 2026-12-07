// The setup page from first install through lending, extension reload, and recovering when displaced.
import '../../extension/crypto.js'
import { BRIDGE, EXT, PAGE, api, cdp, check, clickElement, done, evaluate, message, openPopup, openTarget, reloadExtension, restartWorker, shot, showTab, targets, until, wakeWorker } from './lib'

const SETUP = `chrome-extension://${EXT}/setup.html`
const steps = (page: any) => evaluate(page, `Object.fromEntries([...document.querySelectorAll('.step')].map(s => [s.id, s.className.replace('step', '').trim()]))`)
const detail = (page: any, id: string) => evaluate(page, `document.querySelector('#${id} .detail').textContent`)

const installed = await until(async () => (await targets()).some((t) => t.type === 'page' && t.url === SETUP))
check('the setup page opens by itself on install', installed)
let setup = cdp((await targets()).find((t) => t.url === SETUP).webSocketDebuggerUrl)
await showTab(SETUP)
await until(async () => (await evaluate(setup, `document.readyState === 'complete' && typeof document.getElementById('toggleRelay')?.onclick === 'function' && document.querySelector('#relay .detail').textContent !== ''`)) === true)

// Point at a bad URL first, then at the local reflector via the setup page's form.
await clickElement(setup, `document.getElementById('toggleRelay')`)
await until(async () => (await evaluate(setup, `!document.getElementById('relayForm').classList.contains('hidden')`)) === true)
await evaluate(setup, `document.getElementById('relayInput').value = ''`)
await clickElement(setup, `document.getElementById('relayInput')`)
await setup('Input.insertText', { text: 'not-a-url' })
await clickElement(setup, `document.getElementById('saveRelay')`)
check('an invalid reflector URL shows an error', await until(async () => /http/i.test(await evaluate(setup, `document.getElementById('relayError').textContent`))))

await evaluate(setup, `document.getElementById('relayInput').value = ''`)
await clickElement(setup, `document.getElementById('relayInput')`)
await setup('Input.insertText', { text: BRIDGE })
await clickElement(setup, `document.getElementById('saveRelay')`)
check('connecting to the reflector turns step 1 green', await until(async () => (await steps(setup)).relay === 'ok'), await steps(setup))
check('step 1 names the reflector URL', (await detail(setup, 'relay')).includes(BRIDGE), await detail(setup, 'relay'))
check('step 2 waits for a machine before first use, explaining pairing and the orbs key', (await steps(setup)).amp === '' && /Copy browser address/.test(await detail(setup, 'amp')) && /Copy orbs key/.test(await detail(setup, 'amp')), await detail(setup, 'amp'))
check('a new install offers no old setup key', !(await evaluate(setup, `!!document.getElementById('copyKey').offsetParent`)))
check('nothing lent yet', (await steps(setup)).lent === '')
await shot('1-relay-connected')

// Copy the address and the orbs key; neither is ever rendered into the page.
await clickElement(setup, `document.getElementById('copyAddress')`)
check('Copy browser address confirms the copy', await until(async () => /Copied/.test(await evaluate(setup, `document.getElementById('copyNote').textContent`))))
await clickElement(setup, `document.getElementById('copyOrbsKey')`)
check('Copy orbs key says where to save it', await until(async () => /BROWSER_BRIDGE_KEY/.test(await evaluate(setup, `document.getElementById('copyNote').textContent`))))
check('no address or key is rendered into the page text', !/abb[12]/.test(await evaluate(setup, `document.body.textContent`)))
check('Amp reaches the extension end-to-end over the orbs key', (await api('/status', null)).extension_connected === true)
await showTab(SETUP)
check('step 2 turns green once orbs have connected', await until(async () => (await steps(setup)).amp === 'ok' && /orbs/.test(await detail(setup, 'amp'))), await detail(setup, 'amp'))
await shot('2-amp-connected')

// Lend the test page from the real toolbar popup.
const popup = await openPopup(`${PAGE}/`)
await popup.click('lend')
if (!(await until(async () => (await popup.text('status')) === 'Lent'))) throw new Error('popup did not lend tab')
await popup.close()
await showTab(SETUP)
check('every step is green', await until(async () => Object.values(await steps(setup)).every((s) => s === 'ok')), await steps(setup))
check('the lent step names the tab', /Lent with clicks and typing allowed: Bridge test page/.test(await detail(setup, 'lent')), await detail(setup, 'lent'))
await shot('3-all-green')

// Reload on chrome://extensions: the lend ends, the key and custom reflector stay, and it reconnects with a new ephemeral session.
await reloadExtension()
// A failed first attempt retries in a few seconds, and a registration the reflector never answers
// only after 10, so allow for one of each rather than the usual 10 s.
check('after Reload Amp sees the extension again without re-entering a key', await until(async () => (await api('/status', null)).extension_connected === true, 300))
check('after Reload nothing is lent', (await api('/status', null)).tabs.length === 0)
setup = cdp((await openTarget(SETUP)).webSocketDebuggerUrl)
await showTab(SETUP)
check('the setup page shows connected with Amp and nothing lent', await until(async () => { const s = await steps(setup); return s.relay === 'ok' && s.amp === 'ok' && s.lent === '' }), await steps(setup))
await shot('4-after-reload')

// Displacing Chrome on the same gate/address (close code 4001) stays disconnected across worker restarts until Reconnect.
{
  let { send: sw } = await wakeWorker()
  const BC = (globalThis as any).BridgeCrypto
  const stored = await evaluate(sw, `chrome.storage.local.get(['bridgeKey', 'addressSecret'])`)
  const { reg } = await BC.deriveAddress(stored.addressSecret)
  const fake = await BC.createSession(await BC.deriveRoot(stored.bridgeKey.secret), undefined, reg)
  let ws2Closed = false
  const ws2 = new WebSocket(BRIDGE.replace('http', 'ws') + '/ext', { headers: { origin: `chrome-extension://${EXT}` } } as any)
  ws2.onclose = () => { ws2Closed = true }
  await new Promise<void>((res) => {
    ws2.onmessage = (e) => JSON.parse(String(e.data)).type === 'registered' && res()
    ws2.onopen = () => ws2.send(JSON.stringify({ type: 'register', gate: fake.gate, reg: fake.reg, banner: fake.banner }))
  })
  check('Chrome marks itself displaced on 4001', await until(async () => /Another browser/.test((await message({ action: 'state' })).bridgeError)))
  ;({ send: sw } = await restartWorker())
  const stayedDisplaced = await until(async () => {
    const st = await message({ action: 'state' })
    return st.connected === false && /Another browser/.test(st.bridgeError)
  })
  check('displaced browser stays disconnected across worker restart instead of stealing back', stayedDisplaced && !ws2Closed, { stayedDisplaced, ws2Closed })
  ws2.close()
  await showTab(SETUP)
  await until(async () => !(await evaluate(setup, `document.getElementById('reconnect').classList.contains('hidden')`)))
  await clickElement(setup, `document.getElementById('reconnect')`)
  check('Reconnect on the setup page clears displaced state and reconnects', await until(async () => (await steps(setup)).relay === 'ok' && (await api('/status', null)).extension_connected === true))
}
done()
