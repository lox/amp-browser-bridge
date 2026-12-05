<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/banner-dark.png">
    <img src="docs/banner-light.png" alt="Amp Browser Bridge: lend Chrome tabs to your Amp threads. The lent tab, in Chrome's green Amp tab group, shows the extension's WAIT badge and a card asking you to sign in, then click Continue.">
  </picture>
</p>

Works with [Amp](https://ampcode.com) threads in orbs and on any runner (macOS or Linux), using your existing browser logins — no local daemon, runner portal, or macOS Amp app required.

Amp asks before clicking or typing, and hands the tab back to you for logins, 2FA, and payments.

Heavily inspired by [OpenCode Browse](https://opencode.ai/product/browse).

## Why it's safe

- Amp can only see the tabs you lend (or background tabs it opens, if you turn that on). It can't read your other tabs, cookies, or history.
- Lent tabs are locked to their current site (its subdomains included) until you choose **Any site** in the popup. Amp asks before each click, keystroke, or navigation, and you can make a tab **Read only**.
- During a handoff, Amp can't see or touch the tab until you click **Continue**.
- Traffic between Amp and Chrome is **end-to-end encrypted with forward secrecy**. The stateless reflector (`relay/`) sees only ciphertext and a pseudonymous routing hash — never URLs, snapshots, screenshots, passwords, or your Amp user ID.
- Click **Stop lending**, drag the tab out of the green **Amp** group, or close it at any time to disconnect it.

Approval prompts happen in the plugin, so code running on an executor that holds `BROWSER_BRIDGE_KEY` can call Chrome directly within the extension's tab and permission boundaries. See [Security](#security) for details.

## Set up

You'll need Chrome 116+ on any desktop OS.

1. **Install the plugin.** In any Amp thread, ask:

   ```prompt
   Install the plugin/ directory from https://github.com/lox/amp-browser-bridge into my personal plugins as browser-bridge, then push it.
   ```

   New threads in orbs and on all of your runners pick it up from your personal plugins repo.

2. **Install the extension** from the [Chrome Web Store](https://chromewebstore.google.com/detail/hgigeejknnccieodeahgkjbnjibenpib): click **Add to Chrome**, then pin it to Chrome's toolbar. To try changes that aren't in the store yet, load `extension/` unpacked instead (see [Develop](#develop)).

   Installing opens the setup checklist (or click **Setup and status** in the popup).

3. **Set `BROWSER_BRIDGE_KEY` once.** On the setup page in Chrome, click **Copy setup key** (`abb1_…`). Then in any Amp thread, ask *"save my browser bridge key"* — Amp opens its masked secret dialog (`manage_amp` → personal secret `BROWSER_BRIDGE_KEY`), or add `BROWSER_BRIDGE_KEY` on your [Secrets & Env Vars](https://ampcode.com/settings/environment-variables) page:
   - **Orbs** receive `BROWSER_BRIDGE_KEY` automatically (already-running orbs pick it up after `amp orb restart-processes`).
   - **Runners** receive it automatically too when `"amp.runner.env.enabled": true` (`--amp-env`) is enabled in `~/.config/amp/settings.json` (and automatically reload the plugin when the secret changes). For locked-down appliance runners that keep `--amp-env` off, pass `BROWSER_BRIDGE_KEY` in the runner's environment.

## Usage

Open a page, click the extension icon, and click **Lend this tab**. The tab joins the window's green **Amp** tab group, locked to that site: `support.example.com` is on the same site as `www.example.com`, but two `github.io` blogs are different sites, and IP addresses and `localhost` count only on the same port. Lending the same tab again moves the lock to the page it is on and keeps its access setting.

The tabs in the **Amp** group are your *Amp tabs*: the tabs you lent, and the tabs Amp opened if you let it. Dragging a tab into the group lends it, and dragging it out stops lending it. You can lend several tabs; lending another keeps the others lent.

Amp tabs are shared: any thread can use any of them, and each thread keeps its own element refs, so one thread's snapshot never renumbers another's. Every page tool names its tab by id, from `browser_status` (which lists every Amp tab with its title, URL, access and the thread that used it last), so tell a thread which tab you mean. Two threads working in one tab can still get in each other's way, by navigating it for example, so give parallel threads a tab each.

The popup has two parts. **This tab**, for the tab you opened it on:

- **Lend this tab**, or once it's an Amp tab, **Stop lending** (or **Close tab** for a tab Amp opened), and **Continue** while Amp waits for you there. **Keep this tab** turns a tab Amp opened into a lent tab, and **Lend on this site** appears when you have taken a site-limited tab to another site.
- What Amp may do there: **Read only**, only this site (the default for a tab you lend), or **Any site** (the default for a tab Amp opens). Amp still asks before each action, with an option to allow that site for the thread.
- Which thread used the tab last.

Below it, the other Amp tabs, with **Show** and, while Amp waits on one, **Continue**, and the **Let Amp open tabs** switch. While Amp waits for you in any tab, the toolbar icon shows **WAIT** on every tab.

If a modal or banner covers the element Amp tries to use, the action fails (naming what is on top) instead of clicking whatever is on top. When a checkbox or radio button is drawn over by a picture of itself, Amp clicks its label instead. A shared container's `tabindex="-1"`, such as on a dialog, does not by itself block that fallback, provided the container has no click listener of its own. Actionable ancestors (even shared ones), ancestors in the Tab order, and separate focusable wrappers around the label do block it. The click-listener check applies only to mouse clicks: typing, filling, key presses and selecting operate on the resolved control directly, while still checking for unrelated overlays. Overlapping clickable elements keep their own refs: overlap alone does not prove they perform the same action.

### Background tabs

Turn on **Let Amp open tabs** in the popup to let threads open background tabs without you lending one. Amp asks before opening a site, then puts the tab in the window's **Amp** group, collapsed if it starts the group.

- Like every Amp tab, any thread can use it. It starts on **Any site** (still with approval prompts), and you can limit it in the popup.
- It closes after 10 idle minutes, when you click **Close tab**, or when you turn **Let Amp open tabs** off. Lending it keeps it open as a lent tab.
- Chrome freezes hidden background tabs, so each command wakes the tab first so the page still reacts.
- Dragging it out of the group, editing the group, or cancelling Chrome's debugger bar turns it into a normal tab.

**Known issue:** Chrome silently drops clicks and `submit` Enter keys on background tabs that have never been visible, even though the tool reports success. Click the tab (or **Show** in the popup) once to work around it.

### Bot checks

When navigating or taking a snapshot, the extension checks for bot challenges (Cloudflare, CAPTCHAs, PerimeterX, DataDome) and block pages. On navigation it waits up to 12 seconds for automatic checks to clear. If a challenge needs a human, it tells Amp to hand the tab over instead of trying to solve it; on a block page, it tells Amp to stop. Detection is adapted from [anomalyco/browse](https://github.com/anomalyco/browse).

## Troubleshooting

Check **Setup and status** in the popup first. Each failing check explains how to fix it.

- **A thread is using the wrong tab:** tell it which one you meant; `browser_status` lists the Amp tabs with their ids and titles.
- **`browser_status` says Chrome isn't connected:** open Chrome (the extension reconnects on its own within seconds) and check that **Connected to reflector** is green on **Setup and status**.
- **Chrome rejected the request / rotated key:** if you clicked **Rotate key** in Chrome (or reinstalled the extension), click **Copy setup key** and update your `BROWSER_BRIDGE_KEY` secret (plus `amp orb restart-processes` in already-running orbs).
- **Upgraded from 0.3.x:** 0.4.0 replaced the local bridge with the reflector. Update the `browser-bridge` plugin in your personal plugins, then click **Copy setup key** and save it as `BROWSER_BRIDGE_KEY`; `BROWSER_BRIDGE_URL` and `BROWSER_BRIDGE_TOKEN` are no longer used and can be deleted.
- **Moving from the unpacked build to the store build:** install from the [Chrome Web Store](https://chromewebstore.google.com/detail/hgigeejknnccieodeahgkjbnjibenpib), then remove the unpacked **Amp Browser Bridge** in `chrome://extensions`. The store build makes its own setup key, so on the setup page that opens, click **Copy setup key** and update your `BROWSER_BRIDGE_KEY` secret (plus `amp orb restart-processes` in already-running orbs). Lend your tab again from the new extension's toolbar icon.
- **"Another extension, such as a password manager, has a frame in this page":** Chrome won't let one extension use a tab that holds another extension's frame, such as 1Password's autofill menu. Close the menu (Escape) or reload the page, then lend the tab again. If the frame appears after you lend, Chrome ends the lend.
- **Two Chrome browsers sharing one key:** connecting a second browser closes the first with *"Connected in another browser"*. Click **Reconnect** in the browser you want active, or **Rotate key** to give it its own key.

## Tools

| Tool | Description |
| --- | --- |
| `browser_status` | Connection status, every Amp tab (lent or opened by Amp) with its access and the thread that used it last, whether Amp may open tabs, and handoff state |
| `browser_open_tab`, `browser_close_tab` | Open a background Amp tab, or close one Amp opened |
| `browser_snapshot` | Accessibility tree with element refs (`e12`), including elements a page makes clickable without a role (`clickable "Network"`), such as divs with a click handler or a pointer cursor, rows and header cells of grids that listen for their clicks, and elements in the Tab order. Same-site and cross-site iframes are read too, nested under their `Iframe` with its address (ad frames are left out) |
| `browser_screenshot` | Viewport screenshot (JPEG) and CSS viewport dimensions (`width × height`) |
| `browser_wait_for` | Wait up to 20s for text, a URL, or an element by role and name |
| `browser_scroll` | Scroll the page |
| `browser_click`, `browser_type`, `browser_navigate` | Click (by `ref` or hit-tested viewport `{ x, y }` with visual approval crop), type, or navigate (URLs that trigger a download return `download`) |
| `browser_fill` | Fill a field, hiding password and one-time-code values in prompts and results |
| `browser_press` | Press a key (`Enter`, `Escape`, `Tab`, etc.) on an element or the focused target |
| `browser_select` | Select a `<select>` option by value or label |
| `browser_handoff` | Hand the tab back to you and wait up to 30m for **Continue** (re-attaches if an earlier call disconnected) |

Every page tool takes a required `tab` ID, from `browser_status` or `browser_open_tab`. Tools that change the page ask for approval first; **Allow on *site* for this thread** covers that thread on that site in every Amp tab.

`browser_status` is in every thread's tool list from the start, so telling a thread "I lent you a tab" or "use my browser" is enough; the other tools load through Amp's tool search when needed. Set `AMP_BROWSER_BRIDGE_ROLE=off` to disable the plugin on a machine.

Chrome blocks extensions on Chrome Web Store pages, so tools refuse them and navigating an Amp tab there ends it.

## Security

Treat page content as untrusted: because Amp reads pages in your signed-in browser, prompt injection in a page or email can try to steer the agent.

- **Blind reflector & forward secrecy:** Chrome generates a 256-bit root secret `K` (`abb1_<secret>`) and derives three independent subkeys via `HKDF-SHA256`: `gate` (routing capability), `auth` (banner authentication), and `psk`. On every WebSocket connection Chrome generates a fresh non-extractable P-256 ECDH keypair in RAM and signs its public key (`banner`) with `auth`. Each client request generates its own single-use P-256 ECDH keypair, mixes `ECDH + psk` via HKDF to derive directional `AES-256-GCM` keys (`c2b` and `b2c`), and binds ciphertexts to the connection and request IDs in AAD, with a 5-minute clock window and single-use replay tracking.
- **What the reflector sees:** Only `SHA-256(gate)` in RAM, opaque ciphertexts, endpoint IP addresses, and packet sizes/timing. Compromising the reflector cannot read or forge browser commands or responses, and leaking `K` later cannot decrypt previously recorded sessions.
- **Extension enforcement:** The extension enforces tab scope (only tabs in the **Amp** group), and per tab its access setting (read only, one site, or any site) and handoff. Any thread holding the key can use any Amp tab. Approval prompts live in `plugin/index.ts`, so processes on an orb or runner that hold `BROWSER_BRIDGE_KEY` can bypass prompts: set a tab to **Read only** unless you trust the executor, and leave **Let Amp open tabs** off unless you want threads able to open and drive any site.
- **Field & action safety:** Snapshots omit form values, screenshots capture visible pixels, and `browser_fill` hides password/OTP values in prompts and output (though the agent chose the value). Element refs (`e12`) reset on navigation and check role and name; if focus moves while typing or a connection drops mid-action, the tool returns `unknown` without retrying. Pages can't click **Continue** on their own handoff card, though they can cover it (use **Continue** in the popup instead). Single-site lock only restricts navigation, not requests made by the page itself.

## Self-hosting the reflector (`relay/`)

By default the extension connects to `https://amp-browser-bridge.fly.dev`. You can deploy your own stateless reflector on [Fly.io](https://fly.io) in one minute (~$3/month for a single 512 MB machine):

```sh
fly launch --config relay/fly.toml --no-deploy
fly deploy relay --config relay/fly.toml --ha=false
```

Keep a single machine (`--ha=false` / `fly scale count 1`), as active WebSockets are held in memory on that instance. Then open **Setup and status** in Chrome, click **Change reflector**, enter your `https://<app>.fly.dev` URL, click **Save**, and click **Copy setup key** — the copied `abb1_<secret>@https://<app>.fly.dev` string carries your reflector URL automatically.

## Develop

```sh
bun install
bun run check   # typecheck, extension syntax check, unit tests
bun run e2e     # e2e suite in headed Chrome against a local reflector
```

`bun run e2e` runs `test/e2e/*.e2e.ts` against a fresh local reflector (`relay/server.ts` on `127.0.0.1:19989`) and headed Chrome for Testing (via Xvfb on headless Linux) using ports `8765`, `9333`, and `19989`. Branded Chrome ignores `--load-extension`; set `CHROME_BIN` to override agent-browser's Chrome for Testing binary. Pass a script name to run one test (e.g. `bun run e2e popup`), or set `E2E_SHOTS=<dir>` to save screenshots. Checks marked `KNOWN` track known bugs without failing the run. Buildkite runs both suites via [`.buildkite/pipeline.yml`](.buildkite/pipeline.yml).

`test/fixtures/challenges/` stores scrubbed probes from real bot challenges, block pages, and normal pages for `test/challenge.test.ts`. To run `extension/` from a checkout, open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick `extension/`; after editing it, click **Reload** there. `docs/art/art.ts` draws the README banner and `docs/tweet-card.png`.

## Release

```sh
bun run release            # dist/amp-browser-bridge-<version>.zip (with manifest key)
bun run release --no-key   # without manifest key, for Chrome Web Store uploads
```

Bump the version in `extension/manifest.json` before releasing. `bun run release` builds a reproducible zip of `extension/`.

Unpacked builds keep a fixed extension ID (`goknnphohomgekkahpdiphdfladfnmoc`, `UNPACKED_ID` in `plugin/extension-id.ts`) via the `key` in `extension/manifest.json`. Chrome Web Store uploads strip that key with `--no-key` and use `STORE_ID`.

See [`docs/chrome-web-store.md`](docs/chrome-web-store.md) for the Web Store listing and upload checklist, [`docs/privacy.md`](docs/privacy.md) for the privacy policy, and `scripts/store-images.ts` to render `docs/store/` assets.

## License

[MIT](LICENSE)
