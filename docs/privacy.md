# Privacy policy: Amp Browser Bridge

_Last updated 19 December 2026._

Amp Browser Bridge is a Chrome extension that lets [Amp](https://ampcode.com) threads you run use
the browser tabs you choose to lend, and tabs they open for you. This policy covers the extension
and its stateless ciphertext reflector. It is open source: <https://github.com/lox/amp-browser-bridge>.

## What the extension reads

Chrome tells the extension when a page opens a tab, window or popup. The extension checks the source
tab and destination locally. A lent page automatically lends new pages on the same site, or on other
sites if you chose **Any site**, even when you click the link yourself. This excludes links from
embedded frames and pages opened from a tab during handoff. Stopping the original lend releases
the pages it opened too.

A paired machine or orb can request the following from lent pages and any background tabs you let
Amp open:

- **Page structure.** Advanced reads Chrome's accessibility tree through the debugger. Standard
  uses an isolated script to read visible text and controls in the main document without attaching
  the debugger. Both outlines leave out what you typed into fields. Standard limits the site to
  the exact scheme, host and port unless you choose **Any site**.
- **Screenshots (Advanced only).** A JPEG of the visible part of the page, as it appears on screen.
- **Tab details.** The tab's title and address.

If you allow actions, it also clicks, types, scrolls and navigates in those tabs when a thread asks
and you approve. That can include entering a password or one-time code you gave the thread: the
value passes through the extension into the page, isn't stored, and is hidden in the approval
prompt and in what the thread gets back. It never reads your other tabs, your history, cookies or
saved passwords. It stops when you stop lending, close the tab, or click **Cancel** on Chrome's
debugging bar.

## Where that data goes

Commands from your Amp thread and responses from the extension are encrypted end to end (`AES-256-GCM`
with ephemeral `P-256` ECDH keys combined with your browser's identity key and each machine's own key) before leaving either side.
They pass through a stateless WebSocket reflector (`https://amp-browser-bridge.fly.dev` by default,
or a reflector URL you configure yourself in **Setup and status**).

Because encryption keys never leave your browser and your Amp environment, the reflector cannot
decrypt requests, page outlines, screenshots, or addresses, and stores nothing on disk. Like any
network relay, the reflector sees the IP addresses and connection timing of your browser and your
Amp thread while they communicate.

Once decrypted by the Amp plugin in your thread, Amp handles the tool result like anything else in
your thread, including sending it to the model provider that runs the thread. See
[Amp's privacy policy](https://ampcode.com/privacy).

The extension has no analytics, advertising or tracking, and does not sell or share data with anyone.

## What the extension stores

On your computer, in Chrome's extension storage:

- In local storage: a 256-bit routing secret, this browser's long-term P-256 identity key, the
  private key of the **Orbs** entry (handed out as the orbs key), the machines you paired (name,
  public key, what each may do, when it was last used), whether Amp may open background tabs
  and which mode they use, and an optional custom reflector URL.
  Revoking a machine deletes its record, **New key** replaces the orbs key, and removing the
  extension deletes all of it.
- Machines asking to pair, and those you denied, in session storage until Chrome quits.
- Which tabs Amp works in and what they allow, plus any step waiting for you. This lives in session
  storage, which Chrome clears when it quits.
- The latest lend that ended, in session storage: the tab number, time and reason, including
  Chrome's debugger detach reason when available. This record contains no page address, title or
  content. Paired machines can see it for ten minutes when they ask for the extension's status,
  which also includes the running extension version.

## Your choices

Lend a tab only to sites you are happy for your Amp threads to see. You can stop lending, limit a
machine to reading, or revoke it at any time from the extension, self-host the reflector from `relay/`, and remove
the extension from `chrome://extensions`.

## Contact

Questions: open an issue at <https://github.com/lox/amp-browser-bridge/issues>.
