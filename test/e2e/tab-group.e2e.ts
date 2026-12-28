// The per-tab badge and the green "Amp" tab group, where Stop puts a tab back, and how a worker
// restart or extension reload treats the Amp group versus a green "Amp" group the user made.
import { PAGE, check, connect, done, evaluate, message, reloadExtension, restartWorker, until, wakeWorker } from './lib'

let { send: sw } = await wakeWorker()
const ev = (expression: string) => evaluate(sw, expression)
const groupOf = (id: number) => ev(`chrome.tabs.get(${id}).then(t => t.groupId < 0 ? null : chrome.tabGroups.get(t.groupId)).then(g => g && {title: g.title, color: g.color, id: g.id})`)
const badge = (id: number) => ev(`chrome.action.getBadgeText({tabId: ${id}})`)
await connect()

// The lent tab starts inside the user's "Work" group; another tab sits in a green "Amp" group of the user's own.
const lentId = await ev(`chrome.tabs.query({url: '${PAGE}/*'}).then(t => t[0].id)`)
const other = await ev(`chrome.tabs.create({url: '${PAGE}/?other', active: false}).then(t => t.id)`)
const mine = await ev(`chrome.tabs.create({url: '${PAGE}/other.html?mine', active: false}).then(t => t.id)`)
const mineGroup = await ev(`chrome.tabs.group({tabIds: [${mine}]}).then(g => chrome.tabGroups.update(g, {title: 'Amp', color: 'green'})).then(g => g.id)`)
const workGroup = await ev(`chrome.tabs.group({tabIds: [${lentId}]}).then(g => chrome.tabGroups.update(g, {title: 'Work', color: 'blue'})).then(g => g.id)`)

await message({ action: 'lend', tabId: lentId })
const g = await groupOf(lentId)
check("lent tab is in a new green \"Amp\" group, not Work or the user's", g?.title === 'Amp' && g.color === 'green' && g.id !== workGroup && g.id !== mineGroup, g)

// A global badge (as 0.1.0 left behind) is cleared on worker startup, while an active lend keeps its group and ON badge.
await ev(`chrome.action.setBadgeText({text: 'ON'})`)
;({ send: sw } = await restartWorker())
check('badge ON on the lent tab and cleared on other tabs', await until(async () => (await badge(lentId)) === 'ON' && (await badge(other)) === ''))
check('worker restart while lent keeps the Amp group', (await message({ action: 'state' })).tabs.length === 1 && (await groupOf(lentId))?.id === g?.id)

await message({ action: 'stop', tabId: lentId })
const back = await groupOf(lentId)
check('stop puts the tab back in a "Work" group (recreated, same colour)', back?.title === 'Work' && back.color === 'blue', back)
check('stop clears the badge on that tab', (await badge(lentId)) === '')

// A tab with no earlier group ends up ungrouped; a tab the user moved meanwhile is left alone.
await message({ action: 'lend', tabId: other })
await message({ action: 'stop', tabId: other })
check('ungrouped tab returns ungrouped', (await ev(`chrome.tabs.get(${other}).then(t => t.groupId)`)) === -1)
await message({ action: 'lend', tabId: other })
const movedGroup = await ev(`chrome.tabs.group({tabIds: [${other}]})`)
await message({ action: 'stop', tabId: other })
check('user-moved tab stays where the user put it', (await ev(`chrome.tabs.get(${other}).then(t => t.groupId)`)) === movedGroup)

// A tab left in a green Amp group with nothing lent, then lent: when that lend ends it leaves the group.
await ev(`chrome.tabGroups.update(${movedGroup}, {title: 'Amp', color: 'green'})`)
await message({ action: 'lend', tabId: other })
await message({ action: 'stop', tabId: other })
check('a tab lent from a leftover Amp group returns ungrouped', (await ev(`chrome.tabs.get(${other}).then(t => t.groupId)`)) === -1, await ev(`chrome.tabs.get(${other}).then(t => t.groupId)`))

// Reload on chrome://extensions wipes session storage without Stop: startup puts the lent tab back in Work
// while leaving the user's own green "Amp" group untouched.
const ignored = (tabId: number) => ev(`chrome.scripting.executeScript({target: {tabId: ${tabId}}, func: () => document.querySelector('#q').hasAttribute('data-1p-ignore')}).then(([r]) => r.result)`)
await message({ action: 'lend', tabId: lentId, mode: 'advanced' })
check('only the Advanced tab suppresses suggestions on this site', await ignored(lentId) && !await ignored(other))
await message({ action: 'access', tabId: lentId, access: 'read' })
check('read-only access restores suggestions', !await ignored(lentId))
await message({ action: 'access', tabId: lentId, access: 'site' })
check('returning to site access suppresses suggestions', await ignored(lentId))
;({ send: sw } = await reloadExtension())
check('after extension reload the lent tab is back in Work', await until(async () => { const r = await groupOf(lentId); return r?.title === 'Work' && r.color === 'blue' }), await groupOf(lentId))
check('extension reload restores suggestions without a Stop', await until(async () => !await ignored(lentId)))
check("the user's own green \"Amp\" group is untouched", (await groupOf(mine))?.id === mineGroup)
done()
