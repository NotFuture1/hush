# hush

A Chrome ad blocker that also keeps ads (and any site you haven't allowed) off **hardware DRM video**.

Hardware DRM is what makes Windows renegotiate HDCP with your displays, so a second monitor blinks. It also makes capture tools (NVIDIA Instant Replay, ffmpeg `ddagrab`, OBS display capture) go black or switch off. Chrome's hardware acceleration stays on. hush only controls which pages can use the protected DRM path.

## Install

1. Download `hush-vX.Y.Z.zip` from the latest release and extract it.
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick the extracted folder (the one containing `manifest.json`).
4. Pin hush to the toolbar.

To update, extract the new zip over the old folder and click the reload icon on hush's card in `chrome://extensions`. Your settings are kept.

## What it does

**DRM gate.** Every page and frame gets one of three modes:

| Mode | Effect |
|---|---|
| **Block** (default) | DRM requests fail. Ads that need DRM don't play. |
| **Software** | DRM plays, but hardware robustness levels are rewritten to software ones and hardware-only key systems (PlayReady) are refused. No HDCP blink, capture keeps working. Some streaming sites lower the quality. |
| **Allow** | Untouched. |

The mode comes from the site in the address bar, so an ad iframe on netflix.com gets Netflix's mode and an ad iframe anywhere else gets blocked. Streaming sites (Netflix, Spotify, Disney+, Prime Video, YouTube, and others) are set to Allow out of the box. Edit the list under Settings.

Two layers enforce it:
- A `Permissions-Policy: encrypted-media=()` response header on non-allowed pages. The browser then refuses DRM in the page and in every frame inside it.
- A wrapper around `navigator.requestMediaKeySystemAccess` that runs before any page script. It does the software downgrade and logs every request.

**Ad blocking.** EasyList and EasyPrivacy are compiled into declarativeNetRequest rules (about 12.8k rules), plus element hiding: about 13k generic selectors and site-specific ones for about 7.7k sites. You can pause blocking per site, and add your own filters in Adblock Plus syntax (`||ads.example.com^`, `example.com##.banner`).

**Extras.**

- **Cookie banners** are hidden using EasyList Cookie. Nothing is accepted on your behalf. If a page won't scroll or misbehaves, turn off ad blocking for that site.
- **Hide something** (popup footer): point at anything on a page and click. It stays hidden on that site, with an Undo, and is listed under Your filters.
- **Clean links** removes `utm_*`, `fbclid`, `gclid` and similar tags from page addresses before they load.

**Proxy.** Sends Chrome's traffic through one of your [Webshare](https://www.webshare.io) servers. In Settings, under Proxy, enter a Webshare API key (or paste a list of HTTP proxies), then switch it on in the popup.

- Pick a server by country, or let **Find fastest** time up to 60 of them and choose.
- Use it for every site except some, or only for the sites you list. The popup has a switch for the current site. This goes by the address being loaded, so a listed site's videos or images may take the other route if they come from a different domain.
- If the server stops answering, pages fail to load. They never fall back to your own connection.
- WebRTC is kept from revealing your real address. This can be turned off if calls in Chrome stop working.
- The proxy has its own switch. Turning hush off leaves it on.
- It covers Chrome only, not games or other apps. Chrome lets extensions make a real VPN on ChromeOS only.
- Incognito windows need **Allow in Incognito** turned on for hush in `chrome://extensions`.

The key and proxy logins are kept in the extension's own storage, which websites and content scripts can't read. The key is only sent to `proxy.webshare.io`, and that one address is always reached directly so the server list loads even when a server is down.

## Checking it's working

The popup lists every DRM request with the page, the frame it came from, the key system, and whether it asked for hardware. The badge counts DRM starts stopped on the current tab.

If your monitor still blinks or capture still stops while the log stays empty, the cause isn't DRM. The usual suspect on NVIDIA multi-monitor setups is Windows multi-plane overlay (MPO).

## Limitations

- Filter lists update themselves once a day (Settings has a switch and an Update now button). A download that looks broken or cut short is thrown away. New generic hiding rules apply at once, but ones the list has removed linger until the next hush release.
- Procedural cosmetic filters (`#?#`), scriptlets, `$redirect`, `$csp` and regex network filters are skipped (about 3% of EasyList).
- A site that genuinely needs DRM but isn't in the list fails until you set it to Allow or Software in the popup.

## Development

```sh
npm install
npm run build       # download + compile EasyList/EasyPrivacy/Cookie into rules/ and cosmetic/
npm test            # unit tests (converter, site resolution, cosmetics, DRM gate, proxy routing)
npm run test:e2e    # loads the extension into Chromium; DRM header/gate, lists, cosmetics, UI, and the proxy
                    # against local stand-ins for the proxies and Webshare
npm run package     # dist/hush-v<version>.zip
```

`HUSH_EXT_DIR=<unzipped release> npm run test:e2e` runs the same checks against a packaged build.

## Licence and credits

hush's own code is MIT (see `LICENSE`). The filter rules are built from [EasyList, EasyPrivacy and the EasyList Cookie List](https://easylist.to) by the EasyList authors, used under [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/). The compiled rules in release zips stay under that licence.

hush isn't affiliated with Webshare, Google or NVIDIA.
