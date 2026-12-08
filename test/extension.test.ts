// Unit tests for the extension's own logic. Only cdp.js touches Chrome as it loads, so a stub of
// that one listener lets the service worker's modules load here.
import { expect, test } from 'bun:test'
import ts from 'typescript'

;(globalThis as any).chrome = { debugger: { onEvent: { addListener() {} } } }
// @ts-expect-error: plain JS modules with no types
const page = await import('../extension/page.js')
// @ts-expect-error: plain JS modules with no types
const { parseKey } = await import('../extension/input.js')

test('every page.js function runs on its own, using nothing from module scope', () => {
  // Each is sent into the page with fn.toString(): a name it takes from the module would be
  // undefined there. Type-check each one alone against the DOM, and report names it can't find.
  // showCard runs in the extension's isolated world, where chrome.runtime exists.
  const files = new Map<string, string>()
  for (const [name, fn] of Object.entries(page)) files.set(`/${name}.js`, `(${(fn as Function).toString()});\n${name === 'showCard' ? 'var chrome;' : ''}`)
  const host = ts.createCompilerHost({})
  const getSourceFile = host.getSourceFile
  host.getSourceFile = (f, v) => (files.has(f) ? ts.createSourceFile(f, files.get(f)!, v) : getSourceFile(f, v))
  const program = ts.createProgram([...files.keys()], { allowJs: true, checkJs: true, noEmit: true, lib: ['lib.esnext.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'], types: [] }, host)
  const unknown = ts.getPreEmitDiagnostics(program)
    .filter((d) => d.code === 2304 || d.code === 2552)
    .map((d) => `${d.file?.fileName}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`)
  expect(files.size).toBeGreaterThan(10)
  expect(unknown).toEqual([])
})

test('parseKey turns browser_press keys into key events', () => {
  expect(parseKey('Enter')).toEqual({ key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', modifiers: 0 })
  expect(parseKey('Space')).toMatchObject({ key: ' ', code: 'Space', text: ' ' })
  expect(parseKey(' ')).toMatchObject({ key: ' ', code: 'Space' })
  expect(parseKey('x')).toEqual({ key: 'x', code: 'KeyX', windowsVirtualKeyCode: 88, text: 'x', modifiers: 0 })
  expect(parseKey('7')).toMatchObject({ code: 'Digit7', windowsVirtualKeyCode: 55, text: '7' })
  expect(parseKey('Shift+Tab')).toMatchObject({ key: 'Tab', modifiers: 8 })
  expect(parseKey('Shift+a')).toMatchObject({ key: 'A', text: 'A', modifiers: 8 })
  // A shortcut types nothing: Control+a selects all, it doesn't type an "a".
  const selectAll = parseKey('Control+a')
  expect(selectAll).toMatchObject({ key: 'a', code: 'KeyA', modifiers: 2 })
  expect('text' in selectAll).toBe(false)
  expect(parseKey('Meta+Shift+z')).toMatchObject({ key: 'Z', modifiers: 12 })
  expect(parseKey('+')).toMatchObject({ key: '+', text: '+', modifiers: 0 })
  expect(parseKey('Control++')).toMatchObject({ key: '+', modifiers: 2 })
  // Punctuation is typed as the character, which works on every layout.
  expect(parseKey('!')).toMatchObject({ key: '!', code: '', text: '!' })
})

test('parseKey refuses keys it would send wrong', () => {
  expect(() => parseKey('Shift+1')).toThrow(/depends on the keyboard layout/)
  expect(() => parseKey('Hyper+a')).toThrow(/Unknown modifier Hyper/)
  expect(() => parseKey('F13')).toThrow(/Unknown key "F13"/)
  expect(() => parseKey('ß')).not.toThrow()
  expect(() => parseKey('')).toThrow(/Unknown key/)
})
