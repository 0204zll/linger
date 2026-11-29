# Linger Chrome Extension (`@linger/chrome-extension`)

Manifest V3 Chrome extension connecting your everyday Chrome profile to your
local Linger Computer Daemon.

## Design

- **Zero-copy-paste async pairing**: The extension talks to the local Linger
  Computer Daemon over Chrome Native Messaging (`com.heylinger.computer`),
  verifying a 4-digit pairing code shown in both Linger and Chrome.
- **Background direct relay (no focus steal)**: While paired, the extension
  maintains a lightweight Native Messaging subscription so the Daemon can push
  ephemeral loopback relay URLs directly to the service worker. Agents open
  isolated background tabs inside a single shared purple `Linger` Chrome Tab
  Group per window without flashing `connect.html` or pulling Chrome to the
  foreground.
- **Strict per-tab isolation & navigation boundaries**: Each Agent session only
  controls tabs it owns, cannot access browser-wide cookie/storage/target CDP
  APIs, and cannot navigate or attach to privileged browser, extension, or
  `file://` URLs.
- **Cold-start fallback**: When Chrome was closed, the Daemon launches Chrome
  into `connect.html` with a single-use, 30-second ticket verified over Native
  Messaging.
- **Consistent visual & stop controls**: Active Agent tabs show a Linger
  purple glowing inset border, a sculpted purple virtual cursor matching the
  desktop Computer Use theme across `idle`, `observe`, `click`, `drag`,
  `scroll`, `text`, `key`, and `navigate` states, and a purple-dot toolbar icon
  whose compact popover (`popup.html`) stops individual sessions or all active
  browser control in one click.
- **Two-way instant revocation**: Disconnecting in Linger or clicking Revoke on
  `manage.html` detaches all debuggers and removes authorization on both sides
  (persisting offline revocation tombstones when the Daemon is unreachable).

## Local Development & Unpacked Loading

```bash
pnpm --filter @linger/chrome-extension check
```

1. Open `chrome://extensions` in Google Chrome (Chrome 125+).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select `apps/chrome-extension/dist`.
4. The development manifest pins a deterministic development public key so the
   unpacked extension ID is always `dlcekmdooeiimphejbclfcgfcgdamaee`.

## Chrome Web Store Packaging

```bash
pnpm --filter @linger/chrome-extension build:release
```

`build:release` strips the development `key` from `dist/manifest.json` and
copies `NOTICE` and `LICENSE` into `dist/`. Zip the contents of `dist/` when
uploading to the Chrome Web Store Developer Dashboard. The published Chrome Web
Store extension ID (`iimfdanpgnpccnaobfpiiofkegjeckjh`) is registered in
`LingerStoreExtensionID` inside
`apps/computer/local-daemon/internal/linger/localtools/native_messaging.go`
alongside the unpacked development ID (`dlcekmdooeiimphejbclfcgfcgdamaee`).
