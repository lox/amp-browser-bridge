import { expect, test } from 'bun:test'
// @ts-expect-error: a plain JS module with no types
import { isWebStore as extWebStore, onLentSite, requireLoadable, requireOnSite } from '../extension/scope.js'
import { isWebStore as pluginWebStore, onTabSite } from '../plugin/index'

// A site lent on a registrable domain, and one on an IP address, which has none (exact origin only).
const DOMAIN = { site: 'https://example.com', domain: 'example.com' }
const IP = { site: 'http://127.0.0.1:8765', domain: '' }
const LOCAL = { site: 'http://localhost:3000', domain: '' }

const cases: [typeof DOMAIN, string, boolean][] = [
  [DOMAIN, 'https://example.com/a?b#c', true],
  [DOMAIN, 'https://support.example.com/', true],
  [DOMAIN, 'https://a.b.example.com:8443/', true],
  [DOMAIN, 'http://example.com/', false], // another scheme
  [DOMAIN, 'https://notexample.com/', false], // a look-alike suffix
  [DOMAIN, 'https://example.com.evil.test/', false],
  [DOMAIN, 'https://evil.test/?example.com', false],
  [IP, 'http://127.0.0.1:8765/other.html', true],
  [IP, 'http://127.0.0.1:8766/', false], // another port
  [IP, 'https://127.0.0.1:8765/', false],
  [LOCAL, 'http://localhost:3000/x', true],
  [LOCAL, 'http://app.localhost:3000/', false],
]

test('a lent tab stays on its site, in the extension and the plugin alike', () => {
  for (const [lend, url, on] of cases) {
    expect([url, onLentSite(lend, url)]).toEqual([url, on])
    expect([url, onTabSite(lend, new URL(url))]).toEqual([url, on])
  }
})

test('any site allows everything; a URL that does not parse is never on the site', () => {
  expect(onLentSite({ ...DOMAIN, anyOrigin: true }, 'https://evil.test/')).toBe(true)
  expect(onLentSite(DOMAIN, 'not a url')).toBe(false)
  expect(onLentSite(DOMAIN, '')).toBe(false)
})

test('both sides agree on Chrome Web Store pages', () => {
  const store: [string, boolean][] = [
    ['https://chromewebstore.google.com/detail/x', true],
    ['https://chrome.google.com/webstore', true],
    ['https://chrome.google.com/webstore/detail/x', true],
    ['https://chrome.google.com/webstoreish', false],
    ['https://chrome.google.com/', false],
    ['https://google.com/webstore', false],
  ]
  for (const [url, is] of store) {
    expect([url, extWebStore(new URL(url))]).toEqual([url, is])
    expect([url, pluginWebStore(new URL(url))]).toEqual([url, is])
  }
})

test('requireOnSite and requireLoadable refuse with the messages agents act on', () => {
  expect(() => requireOnSite(DOMAIN, 'https://support.example.com/')).not.toThrow()
  expect(() => requireOnSite(DOMAIN, 'https://evil.test/')).toThrow(/has left https:\/\/example.com/)
  expect(() => requireLoadable(new URL('file:///etc/passwd'))).toThrow(/Only HTTP\(S\)/)
  expect(() => requireLoadable(new URL('https://chromewebstore.google.com/'))).toThrow(/Web Store/)
  expect(() => requireLoadable(new URL('https://evil.test/'))).not.toThrow() // open_tab: no lend
  expect(() => requireLoadable(new URL('https://evil.test/'), DOMAIN)).toThrow(/limited to https:\/\/example.com/)
  expect(() => requireLoadable(new URL('https://evil.test/'), { ...DOMAIN, anyOrigin: true })).not.toThrow()
})
