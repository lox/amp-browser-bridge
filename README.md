<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/banner-dark.png">
    <img src="docs/banner-light.png" alt="Amp Browser Bridge: lend Chrome tabs to your Amp threads. The lent tab, in Chrome's green Amp tab group, shows the extension's WAIT badge and a card asking you to sign in, then click Continue.">
  </picture>
</p>

Works with [Amp](https://ampcode.com) threads in orbs and on any runner (macOS or Linux), using your existing browser logins.

Amp asks before clicking or typing, and hands the tab back to you for logins, 2FA, and payments.

Heavily inspired by [OpenCode Browse](https://opencode.ai/product/browse).

## Why it's safe

- Lending a tab includes the same-site tabs and windows it opens. Amp can also open background tabs if you allow it. It can't read your other tabs, cookies, or history.
- Lent tabs are locked to their current site (its subdomains included) until you choose **Any site** in the popup. Amp asks before each click, keystroke, or navigation, and you can make a tab **Read only**.
- During a handoff, Amp can't see or touch the tab until you click **Continue**.
- Traffic between Amp and Chrome is **end-to-end encrypted with forward secrecy**. The stateless reflector (`relay/`) sees only ciphertext and a pseudonymous routing hash — never URLs, snapshots, screenshots, passwords, or your Amp user ID.
- Click **Stop lending**, drag the tab out of the green **Amp** group, or close it at any time to disconnect it.
- Each machine pairs with its own key, which you allow in Chrome after comparing a code. New machines and orbs start **Read only**, and Chrome enforces each one's grant, so a machine that skips the plugin's prompts still can't do more than you allowed. Revoke a machine on **Setup and status** at any time.

Amp asks you once for each thread: the first time it reads a tab, whether it may read, or read and act; the first time it acts, whether it may act. These prompts happen in the plugin, so a machine you let act can call Chrome directly within the extension's tab and permission boundaries. See [Security](#security) for details.

## Set up

You'll need Chrome 116+ on any desktop OS.

1. **Install the plugin.** In any Amp thread, ask:

   ```prompt
   Install the plugin/ directory from https://github.com/lox/amp-browser-bridge into my personal plugins as browser-bridge, then push it.
   ```

   New threads in orbs and on all of your runners pick it up from your personal plugins repo.

2. **Install the extension** from the [Chrome Web Store](https://chromewebstore.google.com/detail/hgigeejknnccieodeahgkjbnjibenpib): click **Add to Chrome**, then pin it to Chrome's toolbar. To try changes that aren't in the store yet, load `extension/` unpacked instead (see [Develop](#develop)).

   Installing opens the setup checklist (or click **Manage** in the popup).

3. **Connect your machines.** Each machine pairs once with its own key; orbs, which come and go, share one orbs key. Open **Setup and status** in Chrome (**Manage** in the toolbar popup):

   - **Runners and other machines:** click **Copy browser address** (`abb2a_…`; it only says where your browser is, it isn't a secret) and give it to an Amp thread on that machine: *"pair with my browser: abb2a_…"*. The plugin makes the machine's key in `~/.amp-browser-bridge/machine.json` (readable only by its user; set `AMP_BROWSER_BRIDGE_HOME` to move it), and Chrome's toolbar icon shows **PAIR**. Open the popup, check that the code matches the one in the thread, and click **Allow** (or **Deny**). Runners need no secrets, so locked-down runners that keep `--amp-env` off can pair too. The popup shows the machine's host name; set `AMP_BROWSER_BRIDGE_NAME` to choose another.
   - **Orbs:** click **Copy orbs key** (`abb2o_…`, a secret), then in any Amp thread ask *"save my browser bridge key"* — Amp opens its masked secret dialog (`manage_amp` → personal secret `BROWSER_BRIDGE_KEY`), or add `BROWSER_BRIDGE_KEY` on your [Secrets & Env Vars](https://ampcode.com/settings/environment-variables) page. Already-running orbs pick it up after `amp orb restart-processes`. A machine that has paired uses its own key even if it also receives `BROWSER_BRIDGE_KEY`; an unpaired runner with `--amp-env` on uses the orbs key and gets the orbs grant.

   Every machine, and all orbs together, start on **Read only**: they can read every Amp tab but not click, type, navigate, or open or close tabs. Under **Machines** on **Setup and status**, choose **Can act** to let one act within each tab's own setting, with Amp's approval prompts. The list shows when each was last used, and **Revoke** removes a machine (it must pair again). For orbs, **New key** replaces the orbs key; orbs on the old one are told to copy the new one.

   **Why one key for orbs?** Orbs are thrown away and recreated, and their home directory with them, so pairing each would ask you to approve a new machine for almost every thread. They already receive your personal secrets, so a shared orbs key adds no new place for a secret to leak, and it gets its own limits and its own revoke separate from your runners.

## Usage

Open a page, click the extension icon, choose a mode and click **Lend this tab**. The tab joins the window's green **Amp** tab group. The popup and `browser_status` show the mode. To switch, stop lending first. Amp never switches modes or repeats an action automatically.

- **Standard** (default) works without attaching Chrome's debugger, even when another extension opens an autofill menu. It reads visible text and controls in the main document, clicks by ref, replaces text in native fields, selects options, scrolls, waits and navigates. Some pages ignore synthetic clicks, so check the result. A site limit covers the exact origin (scheme, host and port).
- **Advanced** uses Chrome's debugger for trusted input, screenshots, coordinate clicks, key presses, submit, rich editors and embedded frames. A green **Amp** cursor briefly marks clicks. The site limit includes sibling subdomains like `support.example.com` and `www.example.com`, but separates `github.io` blogs and requires the same port for IP addresses and `localhost`.

Dragging a tab into the group always uses Standard. Pages opened by a lent page inherit its mode. Lending on a new site keeps the mode and access setting.

The tabs in the **Amp** group are your *Amp tabs*: the tabs you lent, and the tabs Amp opened if you let it. Dragging a tab into the group lends it, and dragging it out stops lending it. You can lend several tabs; lending another keeps the others lent.

When a lent page opens a link in a new tab, window or popup, Amp follows automatically, even if you clicked the link yourself. The new page inherits **Read only**, the site limit or **Any site**. Only **Any site** includes other sites. Amp checks both the requested address and the destination after redirects. Links from embedded frames and windows opened from a tab during handoff stay private. For sign-in, ask Amp to hand the tab back **before** opening the sign-in window.

`browser_status` lists each new page separately, including popups without a tab strip. Tightening a parent's access limits existing children too. Stopping the parent releases all its descendants without closing their windows. Background tabs opened with `browser_open_tab` don't pass on access unless you choose **Keep this tab**.

Amp tabs are shared: any thread can use any of them, and each thread keeps its own element refs, so one thread's snapshot never renumbers another's. Every page tool names its tab by id, from `browser_status` (which lists every Amp tab with its title, URL, access and the thread that used it last), so tell a thread which tab you mean. Two threads working in one tab can still get in each other's way, by navigating it for example, so give parallel threads a tab each.

The popup covers the tab you opened it on, and anything that needs you now:

- **Lend this tab**, or once it's an Amp tab, **Stop lending** (or **Close tab** for a tab Amp opened), and **Continue** while Amp waits for you there. **Keep this tab** turns a tab Amp opened into a lent tab, and **Lend on this site** appears when you have taken a site-limited tab to another site.
- What Amp may do there: **Read only**, only this site (the default for a tab you lend), or **Any site** (the default for a tab Amp opens). Amp also asks once whether each thread may read your Amp tabs, and once whether it may act in them.
- Which thread used the tab last.
- Machines asking to pair, with their code, **Allow** and **Deny**.
- Another Amp tab where Amp waits for you, with **Continue** and **Show**.

Its footer counts the other Amp tabs and the paired machines, and says how many can act. **Manage** opens **Setup and status**, which lists every Amp tab with **Show**, holds **Let Amp open tabs**, and lists the machines with **Read only** / **Can act** and **Revoke**. While Amp waits for you in any tab, the toolbar icon shows **WAIT** on every tab.

If a modal or banner covers the element Amp tries to use, the action fails (naming what is on top) instead of clicking whatever is on top. When a checkbox or radio button is drawn over by a picture of itself, Amp clicks its label instead. A shared container's `tabindex="-1"`, such as on a dialog, does not by itself block that fallback, provided the container has no click listener of its own. Actionable ancestors (even shared ones), ancestors in the Tab order, and separate focusable wrappers around the label do block it. The click-listener check applies only to mouse clicks: typing, filling, key presses and selecting operate on the resolved control directly, while still checking for unrelated overlays. Overlapping clickable elements keep their own refs: overlap alone does not prove they perform the same action.

### Background tabs

Turn on **Let Amp open tabs** on **Setup and status** to let threads open background tabs without you lending one. Amp asks before a thread that can't act yet opens one, then puts the tab in the window's **Amp** group, collapsed if it starts the group.

- Like every Amp tab, any thread can use it. It starts on **Any site**, so a thread you let act can take it anywhere, and you can limit it in the popup on that tab.
- It closes after 10 idle minutes, when you click **Close tab**, or when you turn **Let Amp open tabs** off. Lending it keeps it open as a lent tab.
- Background tabs start in Standard. Tick **Use Advanced for new background tabs** in **Setup and status** to opt in. Existing tabs keep their mode. Turning off **Let Amp open tabs** resets the choice.
- If Chrome freezes a Standard tab, click **Show** to wake it. Advanced wakes frozen tabs automatically.
- Dragging it out of the group, editing the group, or cancelling Chrome's debugger bar turns it into a normal tab.

**Known issue:** Chrome can drop Advanced clicks and `submit` Enter keys on background tabs that have never been visible, even though the tool reports success. Click the tab (or **Show** on **Setup and status**) once to work around it.

### Bot checks

When navigating or taking a snapshot, the extension checks for bot challenges (Cloudflare, CAPTCHAs, PerimeterX, DataDome) and block pages. On navigation it waits up to 12 seconds for automatic checks to clear. If a challenge needs a human, it tells Amp to hand the tab over instead of trying to solve it; on a block page, it tells Amp to stop. Detection is adapted from [anomalyco/browse](https://github.com/anomalyco/browse).

## Troubleshooting

Check **Setup and status** (**Manage** in the popup) first. Each failing check explains how to fix it.

- **A lent tab disappeared:** ask Amp to check `browser_status`. Paired machines see the running `extension_version` and, for ten minutes, `last_ended_lend`: the most recent tab id, time, reason and, if Chrome detached the debugger, `detach_reason`. Chrome can report `target_closed` even when the page is still open. Check the page before repeating an action. The extension keeps just the latest event in session storage, without a URL, title or page content. Stopping a parent records the parent only.
- **A thread is using the wrong tab:** tell it which one you meant; `browser_status` lists the Amp tabs with their ids and titles.
- **`browser_status` says Chrome isn't connected:** open Chrome (the extension reconnects on its own within seconds) and check that **Connected to reflector** is green on **Setup and status**.
- **Upgrading from a shared setup key (`abb1_…`, before pairing):** after the extension updates, Chrome keeps accepting the setup key Amp already used, with clicks and typing allowed as before, and lists it under **Machines** as **Old shared setup key**. Update the `browser-bridge` plugin in your personal plugins, then move each executor off it: save the orbs key as `BROWSER_BRIDGE_KEY` in place of the setup key (plus `amp orb restart-processes` in running orbs), and pair each runner (`browser_status` on the old key tells the thread its browser address, so asking it to pair is enough). Then **Revoke** the old shared key; anything still using it is told how to pair or where to get the orbs key. A new install never accepts a setup key.
- **"Chrome hasn't approved" / "denied":** open the toolbar popup and **Allow** the machine; a denied machine stays denied until Chrome restarts, then may ask again. A request stays in the popup for up to 10 minutes after the machine last called `browser_status`, and Chrome keeps only the 5 newest; if it isn't there, have the thread call `browser_status` again and reopen the popup, and pair several machines one at a time.
- **"Chrome lets … read Amp tabs but not change them":** choose **Can act** for that machine (or Orbs) under **Machines** on **Setup and status**.
- **HTTP 401 from the reflector after updating, while Chrome shows connected:** a self-hosted reflector is older than the extension. Redeploy it from `relay/` (see [Self-hosting](#self-hosting-the-reflector-relay)).
- **Chrome could not read the request:** the browser address is from another Chrome profile or an earlier install. Ask the thread to pair again with the current address.
- **Moving from the unpacked build to the store build:** install from the [Chrome Web Store](https://chromewebstore.google.com/detail/hgigeejknnccieodeahgkjbnjibenpib), then remove the unpacked **Amp Browser Bridge** in `chrome://extensions`. The store build has its own address and orbs key, so delete `~/.amp-browser-bridge/machine.json` on each runner and pair it again, and update your `BROWSER_BRIDGE_KEY` secret with the new orbs key (plus `amp orb restart-processes` in already-running orbs). Lend your tab again from the new extension's toolbar icon.
- **"Another extension, such as a password manager, has a frame in this page":** Chrome can refuse or end an Advanced lend when an extension opens a frame. While Advanced can act, Amp asks 1Password to skip existing and newly added inputs and text areas in the main document (`data-1p-ignore`). Amp removes its hints during handoff, in read-only mode and when lending ends. A field Amp filled may still need to lose focus. This doesn't disable 1Password. A menu can still open in an embedded frame or if the page focuses a field before Amp marks it. Check the page for edits, then choose Standard or dismiss the menu with Escape before lending again in Advanced.
- **Two Chrome browsers with one address** (a copied profile): connecting a second browser closes the first with *"Connected in another browser"*. Click **Reconnect** in the browser you want active.

## Tools

This table describes Advanced. See [Usage](#usage) for the controls available in Standard.

| Tool | Description |
| --- | --- |
| `browser_status` | Pairing (pass the browser address as `address`), connection status, every Amp tab (lent or opened by Amp) with its access and the thread that used it last, whether Amp may open tabs, and handoff state |
| `browser_open_tab`, `browser_close_tab` | Open a background Amp tab, or close one Amp opened |
| `browser_snapshot` | Accessibility tree with element refs (`e12`), including elements a page makes clickable without a role (`clickable "Network"`), such as divs with a click handler or a pointer cursor, rows and header cells of grids that listen for their clicks, and elements in the Tab order. Toggle buttons show `pressed`, `not pressed` or `mixed`. A `DisclosureTriangle` expands or collapses a section independently of links inside it. Same-site and cross-site iframes are read too, nested under their `Iframe` with its address (ad frames are left out) |
| `browser_screenshot` | Viewport screenshot (JPEG) and CSS viewport dimensions (`width × height`) |
| `browser_wait_for` | Wait up to 20s for text, a URL, or an element by role and name |
| `browser_scroll` | Scroll the page |
| `browser_click`, `browser_type`, `browser_navigate` | Click (by `ref` or hit-tested viewport `{ x, y }` with visual approval crop), type, or navigate (URLs that trigger a download return `download`) |
| `browser_fill` | Fill a field, hiding password and one-time-code values in prompts and results. `browser_type` and `browser_fill` check `maxlength` before typing. If a native input or textarea rejects, truncates or reformats the text, Amp reports `unknown` and skips Enter. Both tools also replace all the text in a code editor (CodeMirror 5 and 6, Ace) through its textbox; Monaco isn't supported yet |
| `browser_press` | Press a key (`Enter`, `Escape`, `Tab`, etc.) on an element or the focused target |
| `browser_select` | Select an enabled option by value or label. A disabled `<fieldset>` also disables its selects outside the first legend. |
| `browser_handoff` | Hand the tab back to you and wait up to 30m for **Continue** (re-attaches if an earlier call disconnected) |

Every page tool takes a required `tab` ID, from `browser_status` or `browser_open_tab`. A thread's first read (`browser_snapshot`, `browser_screenshot` or `browser_wait_for`) asks to **read**, or to **read and act**; its first action asks to **act** if it can't yet. Each answer covers that thread in every Amp tab, on every site its tabs allow, until the plugin restarts; another thread asks for itself.

`browser_status` is in every thread's tool list from the start, so telling a thread "I lent you a tab" or "use my browser" is enough; the other tools load through Amp's tool search when needed. Set `AMP_BROWSER_BRIDGE_ROLE=off` to disable the plugin on a machine.

Chrome blocks extensions on Chrome Web Store pages, so tools refuse them and navigating an Amp tab there ends it.

## Security

Treat page content as untrusted: because Amp reads pages in your signed-in browser, prompt injection in a page or email can try to steer the agent.

- **Blind reflector & forward secrecy:** Chrome keeps a 256-bit routing secret (HKDF-SHA256 derives the reflector `gate` from it) and a long-term P-256 identity key `B`. On every WebSocket connection Chrome generates a fresh non-extractable P-256 ECDH keypair `b` in RAM (`banner`). Each request generates its own single-use P-256 keypair `c`, derives directional `AES-256-GCM` keys (`c2b` and `b2c`) via HKDF from `ECDH(c, b)` and `ECDH(c, B)`, and binds ciphertexts to the connection and request IDs in AAD, with a 5-minute clock window and single-use replay tracking. Because the static `ECDH(c, B)` is mixed in, only the browser holding `B` can read a request, even if the reflector swaps `b`.
- **Machine keys:** The browser address (`abb2a_…`) holds only `B`'s public key and an address gate, which is `SHA-256(reg)` for a registration secret only Chrome holds. That secret is random and separate from the old shared setup key, so whoever still holds an old key can't register the address either. The reflector registers a browser's address only from `reg`, in a namespace separate from plain gates, so knowing an address lets a machine reach Chrome and ask to pair, but not register as the browser or knock it offline. Each machine has its own P-256 key `M`: a paired machine makes it on first use and keeps it in `~/.amp-browser-bridge/machine.json` (mode 0600), not in Amp secrets or env vars; the orbs key (`abb2o_…`) is the address plus the private key of Chrome's **Orbs** entry. Inside each encrypted request the machine sends its public key and an HMAC over the request IDs under `HKDF(ECDH(M, B))`, which only a holder of `M` (or of `B`) can compute. The pairing code is a hash of both public keys, so a matching code in Chrome and the thread shows that each saw the other's real key. Anyone with shell access as the runner's user can read its key file, and anyone holding the orbs key acts as orbs: revoke the machine, or give orbs a new key, if that leaks.
- **What the reflector sees:** Only hashes of the gates in RAM, opaque ciphertexts, endpoint IP addresses, and packet sizes/timing. Machine identities and names travel only inside the ciphertext, so the reflector can't tell machines apart or who the user is. Compromising the reflector cannot read or forge browser commands or responses, and leaking a machine key later cannot decrypt previously recorded sessions.
- **Extension enforcement:** Chrome looks up each request's machine and applies its grant before anything else: an unpaired, denied or revoked machine gets nothing but a pairing request; a **Read only** machine can read Amp tabs and hand them to you, but Chrome refuses clicks, typing, key presses, selects, scrolling, navigation, and opening or closing tabs from it whatever its plugin does. Chrome reads the grant again just before each command, so a revoke or **Read only** takes effect at once. A handoff belongs to its thread on the machine that started it; another machine can't resume, poll or cancel it. A machine that **Can act** gets each tab's own setting (tab scope to the **Amp** group, read only, one site, or any site) and handoff. Approval prompts live in `plugin/index.ts` and ask once per thread, not before each action, so they decide which threads use your browser, not what each does once allowed. A machine that can act could bypass them: give **Can act** only to machines you trust, set a tab to **Read only** when in doubt, and leave **Let Amp open tabs** off unless you want threads able to open and drive any site.
- **Field & action safety:** Snapshots omit form values, screenshots capture visible pixels, and `browser_fill` hides password/OTP values in prompts and output (though the agent chose the value). Element refs (`e12`) reset on navigation and check role and name; if focus moves while typing or a connection drops mid-action, the tool returns `unknown` without retrying. Pages can't click **Continue** on their own handoff card, though they can cover it (use **Continue** in the popup instead). Single-site lock only restricts navigation, not requests made by the page itself.

## Self-hosting the reflector (`relay/`)

By default the extension connects to `https://amp-browser-bridge.fly.dev`. You can deploy your own stateless reflector on [Fly.io](https://fly.io) in one minute (~$3/month for a single 512 MB machine):

```sh
fly launch --config relay/fly.toml --no-deploy
fly deploy relay --config relay/fly.toml --ha=false
```

Keep a single machine (`--ha=false` / `fly scale count 1`), as active WebSockets are held in memory on that instance. Per-machine pairing needs a reflector from the same release or later: an older one accepts Chrome's registration but answers paired machines and the orbs key with HTTP 401, so **redeploy your reflector before updating the extension and plugin**. Then open **Setup and status** in Chrome, click **Change reflector**, enter your `https://<app>.fly.dev` URL, and click **Save**. The browser address and orbs key you copy after that end in `@https://<app>.fly.dev`, so machines find your reflector automatically. Changing the reflector changes them, so pair your machines and save the orbs key again.

## Develop

```sh
bun install
bun run check   # typecheck, extension syntax check, unit tests
bun run e2e     # e2e suite in headed Chrome against a local reflector
```

`bun run e2e` runs `test/e2e/*.e2e.ts` against a fresh local reflector (`relay/server.ts` on `127.0.0.1:19989`) and headed Chrome for Testing (via Xvfb on headless Linux) using ports `8765`, `9333`, and `19989`. Branded Chrome ignores `--load-extension`; set `CHROME_BIN` to override agent-browser's Chrome for Testing binary. Pass a script name to run one test (e.g. `bun run e2e popup`), or set `E2E_SHOTS=<dir>` to save screenshots. Checks marked `KNOWN` track known bugs without failing the run. Buildkite runs both suites via [`.buildkite/pipeline.yml`](.buildkite/pipeline.yml).

`test/fixtures/challenges/` stores scrubbed probes from real bot challenges, block pages, and normal pages for `test/challenge.test.ts`. To run `extension/` from a checkout, open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick `extension/`; after editing it, click **Reload** there. `docs/art/art.ts` draws the README banner and `docs/tweet-card.png`. [`AGENTS.md`](AGENTS.md) maps the extension's modules and the one function that holds each safety rule.

## Release

```sh
bun run release            # dist/amp-browser-bridge-<version>.zip (with manifest key)
bun run release --no-key   # without manifest key, for Chrome Web Store uploads
```

Bump the version in `extension/manifest.json` before releasing. `bun run release` builds a reproducible zip of `extension/`. Deploy `relay/` before publishing an extension or plugin that needs a newer reflector, such as the first with per-machine pairing (it sends `x-bridge-addr`, which older reflectors reject).

Unpacked builds keep a fixed extension ID (`goknnphohomgekkahpdiphdfladfnmoc`, `UNPACKED_ID` in `plugin/extension-id.ts`) via the `key` in `extension/manifest.json`. Chrome Web Store uploads strip that key with `--no-key` and use `STORE_ID`.

See [`docs/chrome-web-store.md`](docs/chrome-web-store.md) for the Web Store listing and upload checklist, [`docs/privacy.md`](docs/privacy.md) for the privacy policy, and `scripts/store-images.ts` to render `docs/store/` assets.

## License

[MIT](LICENSE)
