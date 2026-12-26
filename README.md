# Prime Video for TizenBrew

> **This module does not play video on TVs.** Amazon does not offer web playback in TV browsers: on a Samsung TV, primevideo.com's Play buttons only link to Amazon's own TV app. The module does not disguise the TV or try to get around that. The repository is kept for reference.

Browses primevideo.com on a Samsung TV. Where Amazon does provide its web player, it adds ad skipping, playback speed and remote control. Prime's own player (X-Ray, subtitles, audio, next episode) is left as it is.

It is the Prime Video **website**, not Samsung's Prime Video app, which TizenBrew cannot open.

## Remote

| Key | Browsing | Watching |
| --- | --- | --- |
| Arrows | Move the highlight | Left/Right: jump 10 s. Up/Down: go to the player's buttons |
| OK | Open | Pause or play, or press the highlighted button |
| Back | Go back | Close X-Ray or a menu, then leave the buttons, then close the video |
| Channel Up or Green | Tools menu | Tools menu |
| Channel Down or Blue | Diagnostics | Diagnostics |
| Yellow | Pointer on or off | Pointer on or off |
| Play, Pause, Rewind, Fast Forward | - | Same as on the remote |

## Tools menu

- **Playback speed**: 0.5x to 2x, remembered. A speed picked in Prime's own menu is kept too.
- **Skip ads**: skips an ad as soon as Prime's player allows it.
- **Mute and speed up other ads**: for ads the player will not skip. Sound and speed go back to normal when the ad ends.
- **Ad speed**: 2x to 16x.
- **Pointer**, **Diagnostics**, **Reload page**.

Live video is never skipped, muted or sped up.

## If something does not work

Press Channel Down and photograph the screen. Start with these rows:

- **Web playback** says "OFF": Amazon recognised a TV and only offers its TV app, so Play does nothing. This module cannot change that.
- **DRM** and **Player error**: the TV or Amazon refused the video.
- **Media error**, **Codecs in use** and **TV audio support**: the full error text, and the sound and picture formats involved.
- **Ad signal** says "NO timeline": ads cannot be recognised, so playback is left alone.

## How it works

- **Ads.** The player's public `timeline` names every item. The module acts only on `Advertisement` and `AdTransition`. It calls the player's own `seek()` once the ad's `skipOffset` has passed, which is the rule the player itself enforces. If the player object is not available it uses the on-screen `atvwebplayersdk-ad-timer`. With neither, it does nothing.
- DRM, sign-in and subscription checks are not touched.

MIT licence.
