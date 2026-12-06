// Code editors (CodeMirror 5 and 6, Monaco, Ace) draw their text over an input of their own that
// they hide, as on Buildkite's policy editor. browser_type and browser_fill must replace the whole
// text through it, and refuse what they can't type into instead of reporting success.
import { PAGE, api, call as callTool, cdp, check, done, known, evaluate, message, pageTarget, pair, refOf, showTab, until, wakeWorker } from './lib'

const A = 'T-00000000-0000-0000-0000-00000000000a'
const { send: sw } = await wakeWorker()
await pair()
check('extension pairs and connects', await until(async () => (await api('/status', null)).extension_connected))
const page = cdp((await pageTarget()).webSocketDebuggerUrl)
const url = `${PAGE}/editors.html`
await page('Page.navigate', { url })
check('all four editors load', await until(async () => (await evaluate(page, `Object.keys(editors).length`)) === 4, 150), await evaluate(page, `Object.keys(editors)`))
const tabId = await evaluate(sw, `chrome.tabs.query({url: '${url}'}).then(t => t[0].id)`)
const call = (thread: string, tool: string, args: object = {}) => callTool(thread, tool, { tab: tabId, ...args })
await showTab(url)
await message({ action: 'lend', tabId })
await message({ action: 'access', tabId, access: 'site' })
const value = (ed: string) => evaluate(page, `editors.${ed}()`)
const snapshot = async (): Promise<string> => (await call(A, 'snapshot')).result.outline

// Ace names its input by where the cursor is, "Cursor at row 1", and renames it as the cursor moves.
const editors = [['cm5', 'CodeMirror 5', 'CM5 policy'], ['cm6', 'CodeMirror 6', 'CM6 policy'], ['ace', 'Ace', 'Cursor at row']]
for (const [ed, name, label] of editors) {
  const textbox = async () => refOf(await snapshot(), new RegExp(`textbox "${label}`))
  let ref = await textbox()
  // Several lines, brackets and quotes, which editors like to indent and close on their own.
  const policy = `rules:\n  - name: "${ed}"\n    allow: [a, b]\n`
  const filled = await call(A, 'fill', { ref, value: policy })
  check(`fill replaces all of ${name} as given`, filled.result?.filled === ref && (await value(ed)) === policy, { filled, value: await value(ed) })
  ref = await textbox()
  const typed = await call(A, 'type', { ref, text: `{"${ed}": "typed"}` })
  check(`type replaces all of ${name}`, typed.result?.typed === ref && (await value(ed)) === `{"${ed}": "typed"}`, { typed, value: await value(ed) })
  const again = await call(A, 'type', { ref: await textbox(), text: `{"${ed}": "typed"}` })
  check(`typing what ${name} already holds succeeds`, again.result?.typed && (await value(ed)) === `{"${ed}": "typed"}`, again)
}

{
  // Monaco cancels the paste but its paste handlers never apply it: at least say so.
  const ref = refOf(await snapshot(), /textbox "Monaco policy"$/)
  const r = await call(A, 'fill', { ref, value: '{"monaco": "filled"}' })
  check('Monaco reports that it did not take the text, rather than success', /doesn't show the new text/.test(r.error ?? '') && r.unknown === true && (await value('monaco')) === '{"monaco": "original"}', r)
  known('fill replaces all of Monaco', (await value('monaco')) === '{"monaco": "filled"}', "Monaco's paste handling ignores a synthetic paste")
}

{
  // CodeMirror 5's scroller takes focus but not text: typing on it used to report success.
  const o = await snapshot()
  const surface = refOf(o, /clickable "[^"]*\{\\"cm5/)
  const before = await value('cm5')
  const r = await call(A, 'type', { ref: surface, text: 'lost' })
  check('typing on an editor surface that takes no text is refused, not reported as typed', /doesn't take typing/.test(r.error ?? '') && r.unknown === false && (await value('cm5')) === before, { surface, r, o })
}

{
  // Clearing an editor deletes its text rather than pasting nothing.
  const ref = refOf(await snapshot(), /textbox "Cursor at row/)
  const r = await call(A, 'fill', { ref, value: '' })
  check('fill with nothing clears an editor', r.result?.filled === ref && (await value('ace')) === '', { r, value: await value('ace') })
  await call(A, 'fill', { ref: refOf(await snapshot(), /textbox "Cursor at row/), value: 'back' })
}

{
  // A transparent <input> over slots drawn by the page is an ordinary field, not an editor.
  const ref = refOf(await snapshot(), /textbox "Code"$/)
  const r = await call(A, 'fill', { ref, value: '123456' })
  check('a transparent one-time-code input fills as a field', r.result?.filled === ref && (await evaluate(page, `document.getElementById('code').value`)) === '123456', r)
}

{
  // A dialog mounted inside the editor's own box blocks typing too.
  const ref = refOf(await snapshot(), /textbox "Cursor at row/)
  await evaluate(page, `(() => { const d = document.createElement('div'); d.id = 'inner'; d.setAttribute('role', 'dialog'); d.textContent = 'Discard changes?'; d.style.cssText = 'position:absolute;inset:0;background:#fff;z-index:99'; document.getElementById('ace').append(d) })()`)
  const before = await value('ace')
  const r = await call(A, 'fill', { ref, value: 'behind the dialog' })
  check('a dialog inside an editor blocks filling it', /covers/.test(r.error ?? '') && (await value('ace')) === before, r)
  await evaluate(page, `document.getElementById('inner').remove()`)
}

{
  // A dialog over the editor still blocks typing into the editor's hidden input.
  const ref = refOf(await snapshot(), /textbox "Cursor at row/)
  await evaluate(page, `(() => { const d = document.createElement('div'); d.id = 'over'; d.textContent = 'Cookie banner'; d.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.4);z-index:99'; document.body.append(d) })()`)
  const before = await value('ace')
  const r = await call(A, 'fill', { ref, value: 'hidden from the user' })
  check('a dialog over an editor blocks filling it', /covers/.test(r.error ?? '') && (await value('ace')) === before, r)
  await evaluate(page, `document.getElementById('over').remove()`)
}
done()
