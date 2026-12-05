// Calls one bridge tool as an Amp thread would, encrypted with BROWSER_BRIDGE_KEY, to try the
// extension without Amp (the Chrome Web Store's reviewers do).
//
//   BROWSER_BRIDGE_KEY=abb2o_... bun scripts/call.ts snapshot
//   BROWSER_BRIDGE_KEY=abb2o_... bun scripts/call.ts click '{"ref":"e1"}'
import { createKeyClient } from '../plugin/crypto'

const [tool, args = '{}'] = process.argv.slice(2)
if (!tool) throw new Error('Usage: BROWSER_BRIDGE_KEY=abb2o_... bun scripts/call.ts <tool> [json args]')
const rawKey = (process.env.BROWSER_BRIDGE_KEY ?? '').trim()
if (!rawKey) throw new Error('Set BROWSER_BRIDGE_KEY to the orbs key from Chrome (Setup and status → Copy orbs key).')
const client = createKeyClient(rawKey)
const thread = 'T-00000000-0000-0000-0000-000000000000'
let input = JSON.parse(args)
// Every page tool names its tab; without one, use the only Amp tab, so a click goes where the snapshot read.
if (tool !== 'status' && tool !== 'open_tab' && input.tab == null) {
  const tabs = (await client.request(thread, '/status')).tabs ?? []
  if (tabs.length !== 1) throw new Error(tabs.length ? `${tabs.length} Amp tabs; pass one as {"tab": <id>} (bun scripts/call.ts status lists them).` : 'No tab is lent. Click Lend this tab in the extension popup first.')
  input = { ...input, tab: tabs[0].tab }
}
const res = tool === 'status' ? await client.request(thread, '/status') : await client.call(thread, tool, input)
console.log(JSON.stringify(res, null, 2))
