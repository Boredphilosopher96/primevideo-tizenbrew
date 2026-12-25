# primevideo-tizenbrew

A [TizenBrew](https://github.com/reisxd/TizenBrew) **site-modification module** for
Prime Video on the web (`https://www.primevideo.com`), for Samsung Tizen TVs.

Its **first and main job is diagnostic**: it tells you *on screen* whether Prime
Video's DRM-protected video can play at all inside TizenBrew. Ad-skipping is a
best-effort secondary feature that only matters if video actually plays.

> Clean original implementation. Not a fork of any other Prime Video module.

## Add it on your TV

TizenBrew → **Module Manager → Add GitHub module** and enter:

```
Boredphilosopher96/primevideo-tizenbrew
```

Then open the module. It loads `https://www.primevideo.com` with the diagnostic
script injected.

## The on-screen overlay

A status overlay appears top-left as soon as the page loads. It reports, in order:

1. **Module loaded** + version + page URL + current `userAgent`.
2. **EME / DRM capability probe** — `navigator.requestMediaKeySystemAccess` for
   `com.widevine.alpha`, `com.microsoft.playready`, and
   `com.microsoft.playready.recommendation` with a minimal H.264/AAC config.
   Shows **SUPPORTED** (with robustness if any) or **REJECTED** (with the error).
3. **Unsupported-browser check** — whether Prime is showing a "not supported /
   update your browser" page.
4. **`<video>` state** — whether a `<video>` element appears, its `readyState`,
   whether `currentTime` is advancing, and any `MediaError` code/message.
5. **Ad state** — what ad state it can detect, and a skipped-ads counter.

## Remote buttons (color keys)

| Button | Action |
| ------ | ------ |
| 🔴 **RED** | Toggle the overlay on/off |
| 🟢 **GREEN** | Toggle desktop-Chrome **User-Agent spoof**, then reload |
| 🟡 **YELLOW** | Toggle ad-handling on/off |
| 🔵 **BLUE** | Re-run the EME capability probe |

## User-Agent spoof

Prime Video may refuse to play on a "TV browser" user-agent. The module can spoof
a desktop Chrome UA to get past an *"unsupported browser"* page.

- It is **OFF by default**, so the **first load reports the honest native state**.
- Press **GREEN** to turn it ON; the page reloads and the setting persists
  (`localStorage`). Press GREEN again to turn it off.
- `evaluateScriptOnDocumentStart: true` is set so the override is applied as
  early as the host allows.

## Ad handling (best effort)

Prime inserts many ads **server-side into the same stream (SSAI)**, so there is
often no "skip" button. The module therefore, in order:

1. clicks a skip control if one is visible;
2. otherwise tries to **seek past** the ad (only works if the player allows it);
3. otherwise **mutes + accelerates** playback so the ad burns through fast;
4. hides obvious ad overlays.

It restores volume/speed when the ad ends. All of this is reported live in the
overlay's "Ad state" line.

## Files

- `package.json` — TizenBrew `mods` manifest.
- `primevideo.js` — the single injected script (plain ES2017, no build step).

## License

MIT
