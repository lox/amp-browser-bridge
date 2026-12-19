// Code editors (CodeMirror 5 and 6 here; Ace and Monaco hide theirs too) draw their text over an input of
// their own that they hide, as on Buildkite's policy editor. browser_type and browser_fill must replace the whole
// text through it, and refuse what they can't type into instead of reporting success.
import { PAGE, call as callTool, cdp, check, done, evaluate, message, pageTarget, connect, refOf, showTab, until, wakeWorker } from './lib'

const A = 'T-00000000-0000-0000-0000-00000000000a'
const { send: sw } = await wakeWorker()
await connect()
const page = cdp((await pageTarget()).webSocketDebuggerUrl)
const url = `${PAGE}/editors.html`
await page('Page.navigate', { url })
if (!(await until(async () => (await evaluate(page, `Object.keys(editors).length`)) === 3, 150))) throw new Error('editors did not load')
const tabId = await evaluate(sw, `chrome.tabs.query({url: '${url}'}).then(t => t[0].id)`)
const call = (thread: string, tool: string, args: object = {}) => callTool(thread, tool, { tab: tabId, ...args })
await showTab(url)
await message({ action: 'lend', tabId, mode: 'advanced' })
await message({ action: 'access', tabId, access: 'site' })
const value = (ed: string) => evaluate(page, `editors.${ed}()`)
const snapshot = async (): Promise<string> => (await call(A, 'snapshot')).result.outline

const editors = [['cm5', 'CodeMirror 5', 'CM5 policy'], ['cm6', 'CodeMirror 6', 'CM6 policy']]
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
  // An editor that cancels the paste but never applies it, as Monaco does: say so, not success.
  const ref = refOf(await snapshot(), /textbox "Stuck policy"$/)
  const r = await call(A, 'fill', { ref, value: '{"stuck": "filled"}' })
  check('an editor that ignores the text is reported, not typed', /doesn't show the new text/.test(r.error ?? '') && r.unknown === true && (await value('stuck')) === '{"stuck": "original"}', r)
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
  const ref = refOf(await snapshot(), /textbox "CM5 policy"$/)
  const r = await call(A, 'fill', { ref, value: '' })
  check('fill with nothing clears an editor', r.result?.filled === ref && (await value('cm5')) === '', { r, value: await value('cm5') })
  await call(A, 'fill', { ref: refOf(await snapshot(), /textbox "CM5 policy"$/), value: 'back' })
}

{
  // A transparent <input> over slots drawn by the page is an ordinary field, not an editor, and hides its one-time code.
  const ref = refOf(await snapshot(), /textbox "Code"$/)
  const r = await call(A, 'fill', { ref, value: '123456' })
  check('a transparent one-time-code input fills as a field and hides its secret value', r.result?.filled === ref && r.result.value === '(hidden: 6 characters)' && !JSON.stringify(r).includes('123456') && (await evaluate(page, `document.getElementById('code').value`)) === '123456', r)
}

{
  // A dialog mounted inside the editor's own box blocks typing too.
  const ref = refOf(await snapshot(), /textbox "CM5 policy"$/)
  await evaluate(page, `(() => { const d = document.createElement('div'); d.id = 'inner'; d.setAttribute('role', 'dialog'); d.textContent = 'Discard changes?'; d.style.cssText = 'position:absolute;inset:0;background:#fff;z-index:99'; document.querySelector('.CodeMirror').append(d) })()`)
  const before = await value('cm5')
  const r = await call(A, 'fill', { ref, value: 'behind the dialog' })
  check('a dialog inside an editor blocks filling it', /covers/.test(r.error ?? '') && (await value('cm5')) === before, r)
  await evaluate(page, `document.getElementById('inner').remove()`)
}

{
  // A dialog over the editor still blocks typing into the editor's hidden input.
  const ref = refOf(await snapshot(), /textbox "CM5 policy"$/)
  await evaluate(page, `(() => { const d = document.createElement('div'); d.id = 'over'; d.textContent = 'Cookie banner'; d.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.4);z-index:99'; document.body.append(d) })()`)
  const before = await value('cm5')
  const r = await call(A, 'fill', { ref, value: 'hidden from the user' })
  check('a dialog over an editor blocks filling it', /covers/.test(r.error ?? '') && (await value('cm5')) === before, r)
  await evaluate(page, `document.getElementById('over').remove()`)
}
done()
