# Chrome Web Store listing

The extension is listed as
[`hgigeejknnccieodeahgkjbnjibenpib`](https://chromewebstore.google.com/detail/hgigeejknnccieodeahgkjbnjibenpib)
(`STORE_ID` in `plugin/extension-id.ts`). Everything the listing needs is in this
file or in [`store/`](store/); the privacy policy is served by GitHub Pages (branch `main`, folder
`/docs`) at <https://lox.github.io/amp-browser-bridge/privacy.html>.

## Listing checklist

The API in [Automating releases](#automating-releases) uploads and submits packages, but can't edit
the listing. When this file or `store/` changes, update the dashboard by hand:

- **Store listing** tab: [the listing text](#store-listing), and the images from
  [`docs/store/`](store/): `icon-128.png` as the store icon, the four `screenshot-*.png` in their
  numbered order, and `promo-small-440x280.png` as the small promo tile.
- **Privacy** tab: the [single purpose, permission justifications and data answers](#privacy-tab),
  and the privacy policy URL above.
- **Test instructions** tab: [the reviewer instructions](#test-instructions).

Expect a longer review than usual: `debugger` with all-sites host access gets a manual look, and
the reviewer may write with questions. The justifications below are the answers.

The README installs from the store. Its troubleshooting section tells people on the unpacked build
how to move to the store build.

## Automating releases

`scripts/store.ts` uploads, submits and checks a version through the
[Chrome Web Store API](https://developer.chrome.com/docs/webstore/using-api), so a thread can ship a new
version and say where review stands. The API can't edit the listing; that stays in the
[dashboard](https://chrome.google.com/webstore/devconsole).

**Set up once:**

1. In the [Google Cloud console](https://console.cloud.google.com/), pick or create a project,
   enable the **Chrome Web Store API**, and create a service account with no roles. Create a JSON
   key for it.
2. In the [developer dashboard](https://chrome.google.com/webstore/devconsole), open **Account**
   and add the service account's email. A publisher can have only one.
3. Store the JSON key as the personal Amp secret `CWS_SERVICE_ACCOUNT`, and the publisher ID (the
   long ID after `/devconsole/` in the dashboard's address bar) as the environment variable
   `CWS_PUBLISHER_ID`. Running orbs need `amp orb restart-processes` to see them.

**Release a version** after it is tagged, from an up-to-date `main`. Every upload needs a version
the store hasn't seen, and store uploads always drop the manifest `key` (`--no-key`): the store
keeps its own, and refuses an upload whose `key` doesn't match it.

```sh
bun run release --no-key
bun run store upload     # dist/amp-browser-bridge-<version>-no-key.zip becomes the draft
bun run store publish    # submit for review, staged: it waits for you once approved
bun run store status     # review state and version of the published and submitted revisions
bun run store publish    # once status says STAGED: publish it
```

`bun run store publish --auto` publishes as soon as the review passes instead.

## Moving to the store's ID

The store assigns its own ID (`STORE_ID` in `plugin/extension-id.ts`), whereas unpacked builds keep
`UNPACKED_ID` (`goknnphohomgekkahpdiphdfladfnmoc`) via the `key` in `extension/manifest.json`.
The plugin doesn't check the extension ID, so both builds work the same way; each install makes its
own browser address and orbs key, so machines pair again with the new install.

To move an existing unpacked install to the store build, see the README's
[troubleshooting](../README.md#troubleshooting).

## Store listing

- **Name** and **summary** come from the package: *Amp Browser Bridge* and *Lend a Chrome tab to your Amp threads, or let them open their own. They read pages and, with your approval, click and type.*
  (123 of 132 characters; edit `description` in `extension/manifest.json` to change it, and
  `bun run release` refuses a longer one.)
- **Category:** Developer Tools
- **Language:** English
- **Homepage URL:** https://github.com/lox/amp-browser-bridge
- **Support URL:** https://github.com/lox/amp-browser-bridge/issues
- **Description:**

```text copy Copy Description
Amp Browser Bridge lets your Amp threads use tabs of your real Chrome, with your logins, whether the thread runs in a cloud orb or on a runner.

You choose the tabs. A thread can read them and take screenshots. It can click, type and navigate only from machines you allow to act, and Amp asks you before each thread first reads or acts. When a step needs you, such as a login, 2FA or a payment, the thread hands the tab back, sees nothing while you type, and waits until you click Continue.

Lending includes tabs, windows and popups the page opens on the same site, or other sites if you choose Any site. Windows opened during a handoff stay private. Stop lending the original tab to release the pages it opened too.

A thread can also open pages itself. They open in background tabs, in a green "Amp" tab group, so they never take over the tab you're using.

Requests and responses are end-to-end encrypted with forward secrecy; the reflector sees only ciphertext. The extension never reads your other tabs, history, cookies or passwords, and you can stop lending at any time.

Needs the Amp Browser Bridge plugin in Amp. Setup takes a minute:
https://github.com/lox/amp-browser-bridge#set-up

Open source: https://github.com/lox/amp-browser-bridge
```

### Images

All rendered by `CHROME=<Chromium binary> bun scripts/store-images.ts` from the real extension and
a local reflector in headless Chrome, on fictional pages at `app.example.com`; no real accounts or
threads appear. Rerun it after UI changes.

| File | Size | Use |
| --- | --- | --- |
| [`store/icon-128.png`](store/icon-128.png) | 128×128 | Store icon (96×96 artwork, transparent padding) |
| [`store/screenshot-1-lend.png`](store/screenshot-1-lend.png) | 1280×800 | Popup over a lent tab, actions allowed, held by a thread |
| [`store/screenshot-2-handoff.png`](store/screenshot-2-handoff.png) | 1280×800 | Handoff card on a login page, WAIT badge on the toolbar icon |
| [`store/screenshot-3-setup.png`](store/screenshot-3-setup.png) | 1280×800 | Setup checklist, all three steps done |
| [`store/screenshot-4-troubleshoot.png`](store/screenshot-4-troubleshoot.png) | 1280×800 | Setup checklist with the reflector unreachable and how to fix it |
| [`store/promo-small-440x280.png`](store/promo-small-440x280.png) | 440×280 | Small promo tile |

## Privacy tab

**Single purpose:**

```text copy Copy Single Purpose
Let the user's own Amp threads read and, with the user's permission, operate the browser tabs the user lends them, and tabs the threads open themselves in an "Amp" tab group, end-to-end encrypted between the browser and each machine the user pairs.
```


**Permission justifications:**

- **debugger**

  ```text copy Copy debugger
  Standard is the default and never attaches the debugger. Users can opt into Advanced for an individual lend or for new background tabs.
  The extension attaches Chrome's debugger only to lent tabs, pages they open within the user's site limits, and tabs an Amp thread opens itself in the background. It detaches from a tab when the user stops lending it, closes it, or clicks Cancel on Chrome's debugging bar. It uses the DevTools protocol to read the page's accessibility tree (Accessibility.getFullAXTree), take screenshots (Page.captureScreenshot), and check what is under a point before a click (DOM.getNodeForLocation, DOM.getBoxModel). Unless the user makes a tab or a machine read-only, it dispatches clicks and keystrokes (Input.dispatchMouseEvent, Input.dispatchKeyEvent, Input.insertText) and navigates (Page.navigate) after the user allows the thread to act. Trusted input events and the full accessibility tree are not available through other extension APIs.
  ```

- **tabs**

  ```text copy Copy tabs
  Reads the title and URL of the tabs Amp works in, to keep each on the site the user allowed and to tell the thread which page it is on, and notices when they navigate or close. Opens tabs in the background when an Amp thread asks for a page. Opens the extension's setup page, and finds it among open tabs to focus it instead of opening a second copy.
  ```

- **webNavigation**

  ```text copy Copy webNavigation
  Identifies the lent page that opened a new tab, window or popup, including links without an opener. Checks the requested and committed addresses locally against that page's site limit before extending the lend. No browsing history is stored.
  ```

- **tabGroups**

  ```text copy Copy tabGroups
  Puts lent tabs, and tabs an Amp thread opens, in a green "Amp" tab group, so the user can see from anywhere in the window which tabs Amp is using. When lending stops it puts each tab back in its earlier group.
  ```

- **scripting**

  ```text copy Copy scripting
  In Standard mode, isolated scripts read visible text and controls in the main document and, with permission, click controls, edit fields, select options and scroll without attaching the debugger.
  Shows and removes the handoff card ("Amp needs you: … Continue") on the tab Amp is working in, in an isolated world and a closed shadow root, and accepts only a trusted click, so the page can neither read the card nor press Continue itself. After a navigation or snapshot it also reads the page's title, the start of its text and the addresses of its frames and scripts, in an isolated world, to tell the thread when the page is a bot check or block page it should hand to the user instead of retrying.
  ```

- **storage**

  ```text copy Copy storage
  Keeps this browser's routing secret and identity key, the orbs key, and the machines the user paired with what each may do (and an optional self-hosted reflector URL) in local storage, so traffic with the user's own Amp threads stays end-to-end encrypted and each machine stays within its grant, and the tabs Amp works in, their permissions and any waiting handoff in session storage, so a service worker restart doesn't drop them. Nothing is synced or sent elsewhere.
  ```

- **alarms**

  ```text copy Copy alarms
  Runs a check once a minute that closes tabs an Amp thread opened itself once no command has used them for 10 minutes, so they don't pile up in the user's window. It never closes a tab the user lent, one with a command running, or one waiting for the user. An alarm is needed because Chrome stops the extension's service worker when idle, which would cancel an ordinary timer.
  ```

- **Host permissions** (`http://*/*`, `https://*/*`)

  ```text copy Copy Host Permissions
  The user can lend a tab on any site. Scripting needs host access for Standard mode's page controls and to show the handoff card on that site. The extension acts only on tabs the user lent or an Amp thread opened, never on other tabs.
  ```

**Remote code:** No. All code ships in the package; the extension exchanges only end-to-end
encrypted JSON data with the user's Amp threads through the stateless reflector.

**Data usage:** tick **Website content** (page text, accessibility tree and screenshots of the tabs
Amp works in), **Web history** (the titles and addresses of those tabs, which the thread sees) and
**Authentication information** (with `browser_fill`, a password or one-time code the user gave the
thread passes through the extension into the page; it isn't kept, and the tool's result hides it).
Leave the rest unticked: the extension keeps no history and never reads saved passwords or
cookies. Certify all three statements: not sold, not used for unrelated purposes, not
used for creditworthiness or lending.

**Why not `activeTab`:** it would narrow host access, but the handoff card has to appear later,
without a fresh click from the user, and background tabs have no click at all. If a reviewer asks,
that is the reason.

## Test instructions

Reviewers have no Amp account, so they can run the reflector locally on `127.0.0.1:19989`:

```text copy Copy Test Instructions
To try the extension locally on 127.0.0.1 without an Amp account:

1. Install Bun (https://bun.sh), then: git clone https://github.com/lox/amp-browser-bridge && cd amp-browser-bridge && bun install && bun relay/server.ts
2. Install the extension. On the setup page that opens, click "Change reflector", enter http://127.0.0.1:19989, and click Save. Click "Copy orbs key", then in a second terminal export it without recording it in shell history:
   read -rs BROWSER_BRIDGE_KEY && export BROWSER_BRIDGE_KEY
   (paste the copied key and press Enter)
3. Open any web page, click the extension's toolbar icon, and click "Lend this tab". Click "Manage" in the popup and, under Machines, choose "Can act" for Orbs to try clicks (they start read only).
4. Read the page as an Amp thread would:
   bun scripts/call.ts snapshot
   Requests and responses are end-to-end encrypted with the orbs key in BROWSER_BRIDGE_KEY. It uses the lent tab; with several lent, pass its id, as in '{"tab":123,"ref":"e1"}'. Other tools: bun scripts/call.ts screenshot, and bun scripts/call.ts click '{"ref":"e1"}' with a ref from the snapshot.
5. Hand the tab to the user: bun scripts/call.ts handoff '{"message":"Sign in, then click Continue"}'. A card appears on the page; Continue ends it.
```
