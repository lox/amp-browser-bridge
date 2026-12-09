# Amp Browser Bridge

An Amp plugin (`plugin/`), a Chrome extension (`extension/`), and a stateless blind ciphertext
reflector (`relay/`) that let Amp threads across orbs and runners use one tab the user lends. Run
`bun install`, then `bun run check` before submitting changes.

- `relay/server.ts` is the blind reflector. Locally it listens only on `127.0.0.1:19989`; keep it
  stateless and blind to plaintext and user identity.
- Never retry a browser action automatically. A lost answer is reported as unknown.
- No tokens, setup keys or secrets in logs, source, tool results or screenshots.
- Keep `README.md` current when setup, tools or security behaviour change.

## Extension layout

The service worker is plain ES modules in `extension/`, with no build step; `background.js` only
wires up Chrome's listeners, the popup's messages and startup. Each module's header says what it owns:

- `transport.js` (reflector socket, config, keys) → `machines.js` (who sent a request, pairing,
  read/act grants) → `routes.js` (status, calls, handoff polls) → `commands.js` (one tool call on
  one tab) → `input.js` (the tools).
- `amp-tabs.js` (lent and opened tabs, the Amp group, badge), `handoff.js`, `bot-check.js`.
- `scope.js` (site scope, Web Store; pure), `identity.js` (refs and the documents they were
  read from), `snapshot.js`, `hittest.js`, `cdp.js` (DevTools commands, frames).
- `page.js` holds functions that run inside the page via `fn.toString()`: they must not use
  anything from module scope; pass what they need as arguments to `isolated()`.
  `test/extension.test.ts` fails if one does.

## One place for each rule

Each safety rule has one function. Call it rather than repeating its check, and change the rule
there, so a fix reaches every caller. The plugin keeps its own copy of site scope (`plugin/` ships
on its own); `test/scope.test.ts` runs both sides on the same cases, so change them together.

| Rule | Where |
|---|---|
| A machine's read/act grant | `grantRefusal()` in `machines.js`, used by routing and `admission()` |
| Site scope; HTTP(S) only, never the Web Store | `requireOnSite()`, `requireLoadable()` in `scope.js` |
| A ref acts only on the element and document it was read from | `resolveRef()` in `identity.js` |
| The document a key press or coordinate click was approved on | `documentKey()` in `cdp.js` |
| Sandboxed and data: frames have no site, so no action there | `frameDocument().opaque`, refused in `resolveRef`, `focusedState` and `pointState` |
| Mapping coordinates into and out of iframes | `frameBox()`, `intoFrame()`, `outOfFrame()` in `cdp.js` |
| Whether a click at a point reaches an element (or its label) | `hitMatches()` in `page.js`, with `CONTROLS` from `hittest.js` |
| During a handoff the tab is the user's | `execute()` in `commands.js`, and `beginHandoff()` |
| An effect that may have reached the page makes a failure `unknown` | `effects.sent` in `commands.js` and the tools |
| Read-modify-write of shared state | a lock from `serial()` in `store.js`, one per state |

## Tests

- Logic that needs no page, such as `scope.js` or `parseKey`, gets a `bun test` unit test (`test/extension.test.ts` loads the worker's modules); reserve `bun run e2e` (`test/e2e/*.e2e.ts`) for real pages, frames, Chrome, plugin, and reflector interactions that isolated tests cannot establish.
- Before adding a test or `check()`, identify the specific behaviour, a credible mistake it catches, and an expected result justified independently of the implementation; to prove a check covers a change, break the code on purpose and watch the check fail.
- Protect observable contracts rather than internal structure or storage keys, and do not reproduce implementation logic in assertions or mocks.
- Remove temporary development scaffolding rather than keeping it as tests; mark a check for a known bug with `known()`, and never delete or weaken a failing check to pass CI.

## Testing end to end

Test every change to `extension/`, `plugin/` or `relay/` with `bun run e2e` before you hand it
back. In an orb or CI it starts Xvfb, a headed Chrome for Testing with the real extension, and a
fresh local reflector for each `test/e2e/*.e2e.ts`.

- `bun run e2e popup` runs one script; `E2E_SHOTS=.amp/in/artifacts/e2e bun run e2e` saves
  whole-screen screenshots (tab strip, popup, setup page). Look at them for UI changes.
- Drive the extension as a person does, with the helpers in `test/e2e/lib.ts`: `openPopup()` for
  the toolbar popup, `reloadExtension()` for Reload in `chrome://extensions`, `showTab()`,
  `trustedClick()`, `connect()`, and `message()` for popup actions with no button to click. The service worker is
  ES modules, so its functions can't be called from a test.
- Extend the existing `test/e2e/*.e2e.ts` journey that already sets up the state rather than starting a new browser for adjacent checks; each check must guard something no other check does, and setup that must work, such as `connect()`, throws instead.
- When you add, rename or remove a script, update its `seconds` in `test/e2e/run.ts`, which shares scripts out across Buildkite's parallel jobs.
- Never set the user's real `BROWSER_BRIDGE_*` personal secrets or deploy `relay/` to production
  from a test or without explicit approval.
