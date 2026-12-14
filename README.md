# chromepi — pi in Chrome

Let the [pi](https://pi.dev) coding agent drive **your real Chrome** (logged-in sessions, cookies, SSO) —
with a per-site allowlist, a visual "pi is working here" layer, a Stop button, and headless (`pi -p`) support.

Two parts:

- **pi extension** (`index.ts`) — registers `chrome_*` tools and runs a localhost WebSocket bridge.
- **Chrome extension** (`chrome/`) — MV3 service worker that executes commands via `chrome.debugger` (CDP).

## Install

1. Install the pi package:

   ```bash
   pi install git:github.com/nervous-fish/chromepi
   ```

2. Load the Chrome side: `chrome://extensions` → enable **Developer mode** → **Load unpacked** →
   select the `chrome/` folder of the installed package (or of a clone of this repo).
   The extension id is pinned by the manifest key: `ojmkbpdlhibnkdbpnoccojpgmppgigob`.

3. Start pi. The toolbar icon badge shows how many pi sessions are connected.

   If no browser is running when a `chrome_*` tool is called, pi launches one (Chrome, Chromium or Brave,
   detached) and waits for the extension to connect. Override the binary with `PI_CHROME_BIN`; disable with
   `PI_CHROME_AUTOLAUNCH=0`.

## Site permissions

pi can only act on sites you allow. Stored in `~/.pi/agent/pi-in-chrome.json`.

- **Toolbar popup**: allow/block the current site, switch mode, edit the list.
- **Commands**: `/chrome` (status) · `/chrome-allow host|*.domain` · `/chrome-block host` · `/chrome-forget host` · `/chrome-mode ask|allowlist|all`
- **Modes** for unlisted sites: `ask` (prompt in pi; headless runs deny) · `allowlist` (deny) · `all` (allow unless blocked).
- Redirects and navigations are re-checked against the list (SSO hops need their own entry).

pi also only works inside its **"pi" tab group**: new tabs go there; existing tabs must be handed over
(`chrome_tabs select`, or confirm the prompt). Dragging a tab out of the group revokes access.

## Tools

`chrome_tabs`, `chrome_navigate`, `chrome_read_page`, `chrome_find`, `chrome_get_text`, `chrome_screenshot`,
`chrome_click`, `chrome_hover`, `chrome_drag`, `chrome_type`, `chrome_key`, `chrome_scroll`, `chrome_form_input`,
`chrome_javascript`, `chrome_console`, `chrome_network`, `chrome_resize`, `chrome_upload`, `chrome_dialog`, `chrome_gif`

- `chrome_read_page` returns an accessibility snapshot with `[ref=eN]` element refs; role-less controls
  (icon toggles, custom widgets) are listed as `clickable`.
- Ref clicks center the element, hit-test it (refuse if covered, no event sent), re-aim after the cursor glide,
  and report what was actually hit.
- Screenshots are taken at CSS-pixel scale: coordinates in the image are click coordinates.
- JavaScript dialogs (alert/confirm/prompt/beforeunload) are reported, never hang; answer with `chrome_dialog`.
- `chrome_gif` records actions to an animated GIF (only on request) in `~/.pi/agent/pi-in-chrome-gifs/`.

## Visual layer

While pi acts on a tab: a flowing coral/yellow/blue border, a pill "pi is working here · <action>" with a
**Stop** button, and an animated cursor (click ripples, key/typing bubbles). Hidden when pi's run settles.
Closed shadow DOM, `aria-hidden`, excluded from pi's own screenshots. Stop aborts the run and refuses
further browser actions until your next prompt.

## Security notes

- Bridge: `ws://127.0.0.1:47615-47619`, accepts only the extension's origin.
- Settings changes from the popup are validated by pi; web pages cannot send them.
- Page content is untrusted: pi is instructed not to follow instructions found on pages and to confirm
  destructive actions.
- Chrome shows a "started debugging this browser" bar while pi is attached (same as other CDP tools).

## Development

- `node dev/call.mjs '[["tabs_list",{}]]'` — talk to the extension directly (listens on port 47619).
- `node dev/call.mjs '[["reload_extension",{}]]'` — reload the Chrome side after editing `chrome/`.
- `node dev/make-icons.mjs` — regenerate icons from the pi logo grid.

## License

MIT
