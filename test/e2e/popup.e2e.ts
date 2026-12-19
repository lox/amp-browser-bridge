// The toolbar popup, clicked as a person does: Finish setup when disconnected, Lend this tab, the
// access setting, which thread used the tab last, Close tab on a tab Amp opened, and Stop lending.
// Manage opens the setup page, which lists Amp tabs with Show and holds Let Amp open tabs.
import { EXT, PAGE, api, call, check, connect, done, evaluate, message, openPopup, openSetupPage, shot, targets, until, wakeWorker } from './lib'

const A = 'T-00000000-0000-0000-0000-0000000000e1'
let { send: sw } = await wakeWorker()
const ev = (expression: string) => evaluate(sw, expression)
const setupTabs = async () => (await targets()).filter((t) => t.type === 'page' && t.url === `chrome-extension://${EXT}/setup.html`).length
const ampTabs = async () => ((await api('/status', null)).tabs ?? []) as any[]
const pressed = (popup: any) => evaluate(popup.page, `document.querySelector('#access [aria-pressed="true"]')?.dataset.access ?? null`)

// Disconnected from reflector: the popup offers Finish setup and focuses the existing setup tab.
await message({ action: 'setRelay', relay: 'http://127.0.0.1:19999' })
await until(async () => (await message({ action: 'state' })).bridgeError !== '')
let popup = await openPopup(`${PAGE}/`)
check('disconnected: popup says so and offers Finish setup', (await popup.text('status')) === 'Disconnected' && (await popup.visible('openSetup')), await popup.text('status'))
await shot('1-disconnected')
const before = await setupTabs()
await popup.click('openSetup')
check('Finish setup focuses the open setup page', await until(async () => (await ev(`chrome.tabs.query({active: true, currentWindow: true}).then(t => t[0].url)`)) === `chrome-extension://${EXT}/setup.html`))
check('…without opening another', (await setupTabs()) === before && before === 1, { before, after: await setupTabs() })

await connect()
popup = await openPopup(`${PAGE}/`)
check('connected: Connected, no tab lent', (await popup.text('status')) === 'Connected' && (await popup.text('detail')) === 'No tab lent.')
check('Lend this tab shows, without the access setting', (await popup.visible('lend')) && !(await popup.visible('access')))
check('the popup has no Amp tabs list or machines, only a summary and Manage', !(await evaluate(popup.page, `!!document.getElementById('canOpen') || !!document.getElementById('machines')`)) && /^1 machine/.test(await popup.text('summary')) && (await popup.visible('manage')), await popup.text('summary'))

await shot('1b-connected')
await popup.click('lend')
check('Lend this tab lends the active tab, limited to its site', await until(async () => (await popup.text('status')) === 'Lent') && (await pressed(popup)) === 'site')
const lentId = (await ampTabs())[0]?.tab
const lent = async () => (await ampTabs()).find((t) => t.tab === lentId)
// getTargets().attached also counts the test driver's own connection to the page.
const debuggerState = (tabId: number) => ev(`chrome.debugger.sendCommand({tabId: ${tabId}}, 'Page.getFrameTree').then(() => 'attached', e => e.message)`)
check('Standard is the default and the mode is locked during a lend', (await lent())?.mode === 'standard' && !(await popup.visible('mode')) && (await popup.text('lastUsed')).includes('Standard'))
check('the default lend has no debugger', /not attached/i.test(await debuggerState(lentId)))
check('Amp sees the page and may act on its site', (await lent())?.url === `${PAGE}/` && (await lent())?.access === 'site', await ampTabs())
check('popup names the page', (await popup.text('detail')) === 'Bridge test page')
check('the site button names the site', (await popup.text('siteAccess')) === '127.0.0.1:8765')
check('Lend this tab is gone; Stop lending shows', !(await popup.visible('lend')) && (await popup.text('stop')) === 'Stop lending')
await shot('2-lent')
await popup.clickQuery('#access [data-access="read"]')
check('Read only makes the tab read only', await until(async () => (await lent())?.access === 'read') && (await popup.text('status')) === 'Lent read only' && (await pressed(popup)) === 'read')
await popup.clickQuery('#access [data-access="any"]')
check('Any site lets Amp go anywhere', await until(async () => (await lent())?.access === 'any') && (await pressed(popup)) === 'any')
await popup.clickQuery('#access [data-access="site"]')
check('the site button limits it again', await until(async () => (await lent())?.access === 'site') && (await popup.text('status')) === 'Lent')
await popup.close()

// The popup says which thread used the tab last.
await call(A, 'snapshot', { tab: lentId })
popup = await openPopup(`${PAGE}/`)
check('popup shows which thread used the tab last', (await evaluate(popup.page, `document.querySelector('#lastUsed .thread')?.title`)) === A)

// Let Amp open tabs.
await popup.click('manage')
check('Manage focuses the setup page', await until(async () => (await ev(`chrome.tabs.query({active: true, currentWindow: true}).then(t => t[0].url)`)) === `chrome-extension://${EXT}/setup.html`) && (await setupTabs()) === 1)
let setup = await openSetupPage()
check('Let Amp open tabs shows there, unticked', (await setup.visible('canOpen')) && !(await setup.checked('canOpen')))
await setup.click('canOpen')
check('ticking Let Amp open tabs turns it on', await until(async () => (await api('/status', A)).can_open_tabs === true))
const opened = (await call(A, 'open_tab', { url: `${PAGE}/other.html` })).result?.tab
check('then a thread opens a tab', Number.isInteger(opened))
check('a new background tab reads in Standard without a debugger', (await call(A, 'snapshot', {tab: opened})).result?.outline.includes('Other page') && /not attached/i.test(await debuggerState(opened)))
popup = await openPopup(`${PAGE}/`)
check('the popup counts it without listing it', /^1 tab · /.test(await popup.text('summary')) && (await evaluate(popup.page, `document.querySelectorAll('#ampTabs li').length`)) === 0, await popup.text('summary'))
await popup.close()
setup = await openSetupPage()
check('the setup page lists both Amp tabs', await until(async () => (await evaluate(setup.page, `document.querySelectorAll('#ampTabs li').length`)) === 2) && /Opened by Amp/.test(await setup.text('ampTabs')))
await shot('4-amp-tabs')
await setup.click('advancedTabs')
check('opting in leaves the current background tab in Standard', await until(() => setup.checked('advancedTabs')) && /not attached/i.test(await debuggerState(opened)))
await shot('4b-advanced-tabs')
await setup.clickQuery(`#ampTabs li[data-tab="${opened}"] button`) // Show
check('Show brings it to the front', await until(async () => (await ev(`chrome.tabs.get(${opened}).then(t => t.active)`)) === true))
popup = await openPopup(`${PAGE}/other.html`)
check('on a tab Amp opened, the popup offers Close tab and Keep this tab', (await popup.text('status')) === 'Opened by Amp' && (await popup.text('stop')) === 'Close tab' && (await popup.visible('lend')) && (await popup.text('lend')) === 'Keep this tab')
await shot('5-opened-tab')
await popup.click('stop')
check('Close tab closes it', await until(async () => !(await ev(`chrome.tabs.get(${opened}).then(() => true, () => false)`))))
const second = (await call(A, 'open_tab', { url: `${PAGE}/other.html` })).result?.tab
check('opting in attaches the debugger to the next background tab', await debuggerState(second) === 'attached')
setup = await openSetupPage()
// The page's poll adds the new tab's row above the box; click only once it has, or the click lands on the row.
await until(async () => (await evaluate(setup.page, `!!document.querySelector('#ampTabs li[data-tab="${second}"]')`)) && (await setup.checked('canOpen')))
await setup.click('canOpen')
check('unticking it closes the tabs Amp opened', await until(async () => !(await ev(`chrome.tabs.get(${second}).then(() => true, () => false)`))))
check('…but not the lent tab', (await lent())?.url === `${PAGE}/`)
popup = await openPopup(`${PAGE}/`)

await popup.click('stop')
check('Stop lending takes the tab back', await until(async () => !(await lent())))
check('…and ungroups it', await until(async () => (await ev(`chrome.tabs.query({url: '${PAGE}/'}).then(t => t[0].groupId)`)) === -1))
check('popup says Connected again', await until(async () => (await popup.text('status')) === 'Connected'))
await popup.click('advanced')
await shot('6-advanced')
await popup.click('lend')
check('Advanced lends and shows the active mode', await until(async () => (await lent())?.mode === 'advanced' && (await popup.text('lastUsed')).includes('Advanced')))
check('Advanced attaches the extension debugger', await debuggerState(lentId) === 'attached')
await shot('7-advanced-lent')
await popup.click('stop')
check('Stop releases the tab and resets the choice to Standard', await until(async () => !(await lent()) && await evaluate(popup.page, `document.getElementById('standard').ariaPressed === 'true'`)))
done()
