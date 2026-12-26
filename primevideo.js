/*
 * primevideo-tizenbrew 2.0.0 - MIT licence. Original work, no build step (ES2017).
 *
 * TizenBrew evaluates this file in every frame, very early, on every navigation.
 * How it works, and the evidence for every player signal used, is in README.md.
 */
(function () {
  'use strict';

  try { if (window.top !== window) return; } catch (e) { return; }
  if (window.__pvtb) return;

  const VERSION = '2.0.0';
  const STORE_KEY = 'pvtb-settings';
  const MUTE_FLAG = 'pvtb-muted-for-ad';
  const PLAYER_MUTED_KEY = 'atvwebplayersdk_muted';

  /* ------------------------------------------------------------------ */
  /* Small helpers                                                       */
  /* ------------------------------------------------------------------ */

  const diag = {
    lastError: 'none', mediaError: 'none', playerError: 'none', sdk: 'not loaded yet',
    drm: 'not tested', keysSeen: [], skipped: 0, sped: 0, adLog: 'none yet'
  };

  function note(where, err) {
    diag.lastError = (where + ': ' + ((err && err.message) || err)).slice(0, 160);
  }
  function guard(where, fn) {
    return function () {
      try { return fn.apply(this, arguments); } catch (e) { note(where, e); return undefined; }
    };
  }
  function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } }
  function lsDel(k) { try { localStorage.removeItem(k); } catch (e) { /* storage blocked */ } }
  function fmtTime(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, r = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(r).padStart(2, '0');
  }

  /* ------------------------------------------------------------------ */
  /* Settings                                                            */
  /* ------------------------------------------------------------------ */

  const DEFAULTS = { ads: true, adFast: true, adRate: 4, speed: 1, identity: 'chrome' };
  const cfg = Object.assign({}, DEFAULTS);
  try {
    const saved = JSON.parse(lsGet(STORE_KEY) || '{}');
    Object.keys(DEFAULTS).forEach(function (k) {
      if (saved && typeof saved[k] === typeof DEFAULTS[k]) cfg[k] = saved[k];
    });
  } catch (e) { /* corrupt settings: keep defaults */ }
  if (!(cfg.speed >= 0.5 && cfg.speed <= 2)) cfg.speed = 1;
  if (!(cfg.adRate >= 1 && cfg.adRate <= 16)) cfg.adRate = DEFAULTS.adRate;

  const settingHooks = {};
  function setSetting(key, value, quiet) {
    cfg[key] = value;
    lsSet(STORE_KEY, JSON.stringify(cfg));
    if (!quiet && settingHooks[key]) guard('setting ' + key, settingHooks[key])(value);
  }

  /* ------------------------------------------------------------------ */
  /* Browser identity                                                    */
  /*                                                                     */
  /* Amazon's player picks its DRM and streaming path from               */
  /* navigator.userAgent. The TV's own string has no "Chrome/" token, so */
  /* the player takes it for AppleWebKit and chooses FairPlay + HLS,     */
  /* which a Samsung TV does not have. Naming the engine the TV really   */
  /* runs (Chromium on Linux) selects the normal Widevine + DASH path.   */
  /* ------------------------------------------------------------------ */

  const nativeUA = navigator.userAgent;
  const isSignIn = /^\/ap\//.test(location.pathname);
  const CHROME_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' +
    ((/\b(\d{2,3})\.0\.\d{3,5}\.\d+/.exec(nativeUA) || [0, '120'])[1]) + '.0.0.0 Safari/537.36';
  const HEADER_FLAG = 'pvtb-header-tried';
  let identityApplied = false, header = /Chrome\//.test(nativeUA) ? 'browser' : 'TV';
  if (cfg.identity === 'chrome' && !isSignIn && /Tizen|SMART-TV/i.test(nativeUA) && !/Chrome\//.test(nativeUA)) {
    try {
      const ua = CHROME_UA;
      Object.defineProperty(Navigator.prototype, 'userAgent', { configurable: true, get: function () { return ua; } });
      Object.defineProperty(Navigator.prototype, 'appVersion', { configurable: true, get: function () { return ua.slice(8); } });
      identityApplied = navigator.userAgent === ua;
    } catch (e) { note('identity', e); }
  }

  /* Amazon's server also reads the User-Agent header. For a TV it turns every
     Play button into a link to the TV app and leaves the web player out. Script
     cannot set that header, but Samsung's web setting API can, for this app
     only and until TizenBrew restarts. Tried once per session, then one reload. */
  (function switchHeader() {
    if (cfg.identity !== 'chrome' || isSignIn || header === 'browser' || !/(^|\.)primevideo\.com$/.test(location.hostname)) return;
    let api = null;
    try { api = window.tizen && window.tizen.websetting; } catch (e) { /* not exposed here */ }
    if (!api || typeof api.setUserAgentString !== 'function') { header = 'TV (Samsung setting not reachable)'; return; }
    try {
      if (sessionStorage.getItem(HEADER_FLAG)) { header = 'TV (switch had no effect)'; return; }
      sessionStorage.setItem(HEADER_FLAG, '1');
      header = 'TV, switching...';
      api.setUserAgentString(CHROME_UA, function () { location.reload(); }, function (e) {
        header = 'TV (switch refused: ' + ((e && (e.name || e.message)) || 'error') + ')';
      });
    } catch (e) { header = 'TV (switch failed: ' + (e.name || e.message) + ')'; }
  })();

  /* True when the page only offers links into the TV app. */
  function appOnly() {
    return !!document.querySelector('a[href^="https://app.primevideo.com/watch"]') &&
      !document.querySelector('a[href*="autoplay=1"],a[href*="autoplay=trailer"]');
  }

  /* If the page went away while an ad was muted, do not leave Prime muted. */
  if (lsGet(MUTE_FLAG)) {
    if (lsGet(PLAYER_MUTED_KEY) === 'true') lsSet(PLAYER_MUTED_KEY, 'false');
    lsDel(MUTE_FLAG);
  }

  /* ------------------------------------------------------------------ */
  /* Player capture                                                      */
  /*                                                                     */
  /* The site builds its player with                                     */
  /*   new window.WebPlayerSDK(cfg).getFeature('AmazonVideoPlayer', ...) */
  /* Watching that one call yields the public player object, with its    */
  /* timeline, position and seek(). Nothing about it is modified.        */
  /* ------------------------------------------------------------------ */

  const FULL_PLAYERS = { AmazonVideoPlayer: 1, Player: 1 };
  const players = [];

  function describeError(e) {
    if (!e) return 'unknown';
    const c = e.cause;
    return [e.code, e.name, c && (c.code || c.name || (typeof c === 'string' ? c : '')), e.message]
      .filter(Boolean).filter(function (x, i, a) { return a.indexOf(x) === i; }).join(' | ').slice(0, 170);
  }

  function onPlayer(p) {
    if (!p || typeof p.on !== 'function' || players.some(function (x) { return x.p === p; })) return;
    const entry = { p: p, closed: false, material: '' };
    players.push(entry);
    if (players.length > 6) players.shift();
    diag.sdk = 'player captured';
    p.on('Close', guard('Close', function () { entry.closed = true; endAd('player closed'); }));
    p.on('ContentStateChange', guard('ContentStateChange', function (s) {
      if (s !== 'Unloaded') entry.closed = false;
      if (s === 'Unloaded' || s === 'Error') endAd('content ' + s);
      armSpeed();
    }));
    ['Error', 'ContentError'].forEach(function (n) {
      p.on(n, guard(n, function (e) { diag.playerError = describeError(e); }));
    });
    p.on('TimelineChange', function () { tick(); });
    /* Note whether the site asked for a film/episode or a live stream. */
    ['start', 'load'].forEach(function (name) {
      const original = p[name];
      if (typeof original !== 'function') return;
      try {
        p[name] = function (content) {
          if (content && typeof content.videoMaterialType === 'string') entry.material = content.videoMaterialType;
          return original.apply(this, arguments);
        };
      } catch (e) { note('observe ' + name, e); }
    });
  }

  function wrapSdk(Ctor) {
    const proto = Ctor && Ctor.prototype;
    if (!proto || typeof proto.getFeature !== 'function' || proto.getFeature.__pvtb) return;
    const original = proto.getFeature;
    const wrapped = function (feature) {
      const result = original.apply(this, arguments);
      if (FULL_PLAYERS[feature] && result && typeof result.then === 'function') {
        result.then(guard('player', onPlayer), function (e) { diag.sdk = 'refused: ' + describeError(e); });
      }
      return result;
    };
    wrapped.__pvtb = true;
    proto.getFeature = wrapped;
    diag.sdk = 'hooked, waiting for playback';
  }

  (function hookSdk() {
    let current = window.WebPlayerSDK;
    guard('sdk', wrapSdk)(current);
    try {
      Object.defineProperty(window, 'WebPlayerSDK', {
        configurable: true, enumerable: true,
        get: function () { return current; },
        set: function (v) { current = v; guard('sdk', wrapSdk)(v); }
      });
    } catch (e) { note('sdk hook', e); }
  })();

  function inViewArea(el) {
    const r = el.getBoundingClientRect();
    const w = Math.min(r.right, innerWidth) - Math.max(r.left, 0);
    const h = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
    return w > 0 && h > 0 ? (w * h) / (innerWidth * innerHeight) : 0;
  }

  function playerRoot(p, video) {
    const box = p && p.renderContainer;
    const base = box && box.nodeType === 1 && box.isConnected ? box : video;
    return (base && base.closest('#dv-web-player')) || (video && video.closest('.webPlayerSDKContainer')) || base || null;
  }
  /* Prime reuses one player for full-screen video and for the silent preview
     behind a title page, so check that it really is in front. */
  function inFront(root) {
    if (!root) return false;
    let hits = 0;
    [[0.5, 0.5], [0.2, 0.35], [0.8, 0.35], [0.2, 0.65], [0.8, 0.65]].forEach(function (p) {
      const h = document.elementFromPoint(innerWidth * p[0], innerHeight * p[1]);
      if (h && root.contains(h)) hits++;
    });
    return hits >= 3;
  }

  /* The full-screen player, or null. Hero and card previews never qualify. */
  function activePlayer() {
    for (let i = players.length - 1; i >= 0; i--) {
      const e = players[i];
      let state;
      try { state = e.p.contentState; } catch (x) { continue; }
      if (e.closed || !state || state === 'Unloaded') continue;
      const root = e.p.renderContainer;
      const scope = root && root.nodeType === 1 && root.isConnected ? root : null;
      const video = pickVideo(scope);
      const shown = video || scope;
      const top = playerRoot(e.p, video);
      if (shown && inViewArea(shown) >= 0.5 && inFront(top)) return { p: e.p, entry: e, video: video, state: state, root: top };
    }
    const wraps = document.querySelectorAll('.atvwebplayersdk-player-container');
    for (let i = 0; i < wraps.length; i++) {
      const video = pickVideo(wraps[i]);
      const top = playerRoot(null, video);
      if (video && video.currentSrc && inViewArea(video) >= 0.8 && inFront(top)) return { p: null, entry: null, video: video, state: 'Ready', root: top };
    }
    return null;
  }
  function pickVideo(scope) {
    if (!scope) return null;
    const list = scope.tagName === 'VIDEO' ? [scope] : Array.from(scope.querySelectorAll('video'));
    let best = null, score = -1;
    list.forEach(function (v) {
      const s = inViewArea(v) + (v.paused ? 0 : 2) + (v.readyState > 1 ? 1 : 0);
      if (s > score) { best = v; score = s; }
    });
    return best;
  }

  /* ------------------------------------------------------------------ */
  /* Timeline reading                                                    */
  /* ------------------------------------------------------------------ */

  const AD_TYPES = { Advertisement: 1, UnresolvedAdBreak: 1, AdTransition: 1 };

  function readTimeline(p) {
    if (!p) return null;
    const tl = p.timeline, ct = p.currentTime;
    if (!tl || !tl.items || !tl.items.length || !ct) return null;
    const index = ct.currentTimelineItemIndex;
    const item = tl.items[index];
    const info = item && tl.contentInfos && tl.contentInfos[item.contentId];
    if (!info || typeof info.contentType !== 'string') return null;
    return { items: tl.items, infos: tl.contentInfos, index: index, item: item, info: info, type: info.contentType, pos: ct.currentPosition };
  }
  /* Live unless everything says otherwise: live playback is never touched. */
  function isLive(m, t) {
    if (m.entry && /live|linear/i.test(m.entry.material)) return true;
    if (m.video && m.video.duration === Infinity) return true;
    const vod = !!m.entry && /^(Feature|Trailer)$/.test(m.entry.material);
    if (t && t.items.some(function (i) { return i.endTime === Infinity || (!vod && i.endTime == null); })) return true;
    if (!m.video || (!vod && !isFinite(m.video.duration))) return true;
    return Array.from(document.querySelectorAll('#atvwebplayersdk-jump-to-live-button,.atvwebplayersdk-jumptolive-button'))
      .some(function (b) { return b.getClientRects().length > 0; });
  }

  function domAdMarker(video) {
    const root = playerRoot(null, video) || document;
    const el = root.querySelector('.atvwebplayersdk-ad-timer');
    return !!(el && el.getClientRects().length);
  }

  /* { source, id, count } while an ad is really on screen, else null. */
  function adState(m) {
    const t = readTimeline(m.p);
    if (t) {
      if (t.type !== 'Advertisement' && t.type !== 'AdTransition') return null;
      let end = t.index + 1, left = Math.max(0, (t.item.endTime || 0) - (t.pos || 0));
      while (end < t.items.length) {
        const inf = t.infos[t.items[end].contentId];
        if (!inf || !AD_TYPES[inf.contentType]) break;
        left += Math.max(0, (t.items[end].endTime || 0) - (t.items[end].startTime || 0));
        end++;
      }
      const offset = t.info.metadata && t.info.metadata.skipOffset;
      return {
        source: 'timeline', id: t.item.id || t.item.contentId || String(t.index), type: t.type,
        resume: end < t.items.length ? end : -1, leftMs: left, offset: offset == null ? null : offset,
        allowed: t.type === 'Advertisement' && offset != null && (t.pos - (t.item.startTime || 0)) >= offset
      };
    }
    if (m.video && domAdMarker(m.video)) {
      return { source: 'ad timer', id: 'dom', type: 'Advertisement', resume: -1, leftMs: 0, offset: null, allowed: false };
    }
    return null;
  }

  /* ------------------------------------------------------------------ */
  /* Ads                                                                 */
  /* ------------------------------------------------------------------ */

  const ad = { now: null, fast: null, tried: {}, counted: {}, blocked: false };
  const fastTrack = { t: 0, pos: 0, cap: 16 };

  function startFast(video) {
    if (ad.fast && ad.fast.video !== video) stopFast();
    if (!ad.fast) {
      ad.fast = { video: video, muted: video.muted, rate: video.playbackRate > 0 && video.playbackRate <= 2 ? video.playbackRate : 1 };
      if (!video.muted) lsSet(MUTE_FLAG, '1');
      fastTrack.t = Date.now(); fastTrack.pos = video.currentTime;
      video.addEventListener('error', onFastError);
      /* Watch closely while sped up, so the show itself never plays fast. */
      ad.timer = setInterval(tick, 40);
    }
    video.muted = true;
    const want = ad.blocked ? 1 : Math.min(cfg.adRate, fastTrack.cap);
    if (video.playbackRate !== want) {
      try { video.playbackRate = want; } catch (e) { fastTrack.cap = Math.max(1, want / 2); note('ad speed', e); }
    }
    /* If the TV cannot keep up at this speed, step down instead of stalling. */
    const dt = (Date.now() - fastTrack.t) / 1000;
    if (dt >= 3) {
      const moved = video.currentTime - fastTrack.pos;
      if (!video.paused && !video.seeking && moved >= 0 && moved < dt * 0.7 && want > 1) {
        fastTrack.cap = Math.max(1, want / 2);
        diag.adLog = 'slow at ' + want + 'x, using ' + fastTrack.cap + 'x';
      }
      fastTrack.t = Date.now(); fastTrack.pos = video.currentTime;
    }
  }
  function onFastError() { ad.blocked = true; stopFast(); }
  function stopFast() {
    const f = ad.fast;
    if (!f) return;
    ad.fast = null;
    clearInterval(ad.timer);
    try { f.video.removeEventListener('error', onFastError); } catch (e) { /* detached */ }
    try { f.video.muted = f.muted; } catch (e) { note('unmute', e); }
    try { f.video.playbackRate = f.rate; } catch (e) { note('rate', e); }
    lsDel(MUTE_FLAG);
    armSpeed();
  }
  function endAd(why) {
    stopFast();
    if (!ad.now) return;
    ad.now = null; ad.tried = {}; ad.counted = {}; ad.blocked = false; ad.toasted = false;
    diag.adLog = 'ended (' + why + ')';
  }
  function countOnce(kind, id) {
    if (ad.counted[kind + id]) return;
    ad.counted[kind + id] = 1;
    diag[kind]++;
  }

  function handleAds(m) {
    const s = m ? adState(m) : null;
    if (!s) { if (ad.now || ad.fast) endAd('content resumed'); return false; }
    const fresh = !ad.now;
    ad.now = s;
    if (!cfg.ads) { stopFast(); return true; }
    if (isLive(m, readTimeline(m.p))) {
      stopFast();
      if (fresh) diag.adLog = 'live stream: ad left alone';
      return true;
    }
    if (fresh) {
      diag.adLog = 'break started, skip offset ' + (s.offset == null ? 'none' : s.offset + 'ms');
    }
    /* Prime's own rule: an ad may be skipped once its skipOffset has passed. */
    if (s.allowed && s.resume >= 0 && m.p && !ad.tried[s.id]) {
      ad.tried[s.id] = Date.now();
      stopFast();
      m.p.seek(0, s.resume);
      countOnce('skipped', s.id);
      diag.adLog = 'skipped by player seek';
      toast('Ad skipped');
      return true;
    }
    if (ad.tried[s.id] && Date.now() - ad.tried[s.id] < 2000) return true;
    if (cfg.adFast && m.video) {
      startFast(m.video);
      if (s.type === 'Advertisement') countOnce('sped', s.id);
      if (fresh || !ad.toasted) { ad.toasted = true; toast('Speeding through ads' + (s.leftMs ? ' (' + fmtTime(s.leftMs) + ' of ads)' : '')); }
    } else {
      stopFast();
    }
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* Playback speed                                                      */
  /* ------------------------------------------------------------------ */

  /* "armed" means a fresh start, an ad or a player reset may have dropped the
     chosen speed. Once it holds again, a change made in Prime's own speed menu
     is respected and remembered. */
  const speed = { armed: cfg.speed !== 1, tries: 0 };
  function armSpeed() { if (cfg.speed !== 1) { speed.armed = true; speed.tries = 0; } }

  function applySpeed(m) {
    if (!m || ad.now || ad.fast || m.state !== 'Ready') return;
    const t = readTimeline(m.p);
    if (m.p ? !t || AD_TYPES[t.type] : !m.video) return;
    if (isLive(m, t)) return;
    const now = m.p ? m.p.playbackRate : m.video.playbackRate;
    if (Math.abs(now - cfg.speed) < 0.001) { speed.armed = false; speed.tries = 0; return; }
    const inPrimeMenu = !!document.getElementById('atvwebplayersdk-speed-menu');
    if (inPrimeMenu && !speed.armed && now >= 0.5 && now <= 2) { setSetting('speed', now, true); return; }
    if (!speed.armed) { if (cfg.speed === 1) return; armSpeed();  }
    if (speed.tries >= 8) return;
    speed.tries++;
    if (m.p) m.p.setPlaybackRate(cfg.speed); else m.video.playbackRate = cfg.speed;
  }
  settingHooks.speed = function (v) {
    speed.armed = true; speed.tries = 0;
    const m = activePlayer();
    if (m && isLive(m, readTimeline(m.p))) { toast('Live video always plays at normal speed'); return; }
    applySpeed(m);
    toast('Speed ' + v + 'x');
  };
  settingHooks.ads = function (v) { if (!v) stopFast(); };
  settingHooks.adRate = function () { fastTrack.cap = 16; };

  /* ------------------------------------------------------------------ */
  /* On-screen UI (closed off from the site's CSS)                       */
  /* ------------------------------------------------------------------ */

  const CSS = `
    :host{all:initial}
    *{box-sizing:border-box;margin:0;padding:0}
    .layer{position:fixed;left:0;top:0;width:100vw;height:100vh;pointer-events:none;
      font:400 1.25vw/1.35 "SamsungOne","Amazon Ember",Arial,sans-serif;color:#f4f8fb}
    .hide{display:none!important}
    .ring{position:fixed;border:.22vw solid #fff;border-radius:.6vw;box-shadow:0 0 0 .2vw #00a8e1,0 0 1.6vw .3vw rgba(0,168,225,.75)}
    .ptr{position:fixed;width:2vw;height:2vw;margin:-1vw 0 0 -1vw;border-radius:50%;border:.3vw solid #fff;
      background:rgba(0,168,225,.55);box-shadow:0 0 0 .15vw #001018,0 0 1vw rgba(0,0,0,.8)}
    .toast{position:fixed;left:50%;bottom:9vh;transform:translateX(-50%);background:rgba(6,16,24,.94);padding:1vw 1.8vw;
      border-radius:.7vw;font-size:1.45vw;white-space:nowrap}
    .menu{position:fixed;right:0;top:0;height:100vh;width:36vw;background:#0b1922;padding:3vw 0 2vw;display:flex;flex-direction:column}
    .menu h1{font-size:2vw;font-weight:700;padding:0 2.2vw .3vw}
    .menu .sub{font-size:1.1vw;color:#a9bfcd;padding:0 2.2vw 1.2vw;min-height:3vw}
    .rows{flex:1;overflow:hidden;padding:0 1.2vw}
    .row{display:flex;justify-content:space-between;align-items:center;padding:.85vw 1vw;border-radius:.5vw;font-size:1.4vw}
    .row em{font-style:normal;color:#8fd8f5;white-space:nowrap;padding-left:1vw}
    .row.on{background:#f4f8fb;color:#07131c}.row.on em{color:#005a7c}
    .foot{font-size:1.1vw;color:#a9bfcd;padding:1vw 2.2vw 0}
    .diag{position:fixed;left:2vw;top:2vw;width:64vw;max-height:96vh;overflow:hidden;background:rgba(3,10,15,.95);padding:1.4vw 1.8vw;border-radius:.7vw;font-size:1.28vw;line-height:1.4}
    .diag h1{font-size:1.7vw;margin-bottom:.5vw}
    .diag div{display:flex;gap:1vw}.diag i{font-style:normal;color:#8fd8f5;flex:0 0 13vw}.diag span{flex:1;word-break:break-word}
    .diag .bad{color:#ffb4a8}
  `;
  const ui = {};
  let host = null;

  function el(cls, parent, tag) {
    const n = document.createElement(tag || 'div');
    if (cls) n.className = cls;
    if (parent) parent.appendChild(n);
    return n;
  }
  function buildUi() {
    if (host || !document.documentElement) return;
    host = document.createElement('div');
    host.id = 'pvtb-root';
    host.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none';
    const root = host.attachShadow({ mode: 'open' });
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(CSS);
      root.adoptedStyleSheets = [sheet];
    } catch (e) { el('', root, 'style').textContent = CSS; }
    const layer = el('layer', root);
    ['ring', 'diag', 'menu', 'toast', 'ptr'].forEach(function (n) { ui[n] = el(n + ' hide', layer); });
  }
  function mountUi() {
    if (!document.body) return;
    buildUi();
    const fs = document.fullscreenElement;
    const parent = fs && fs.tagName !== 'VIDEO' ? fs : document.documentElement;
    if (host && host.parentNode !== parent) parent.appendChild(host);
  }
  function show(name, on) { if (ui[name]) ui[name].classList.toggle('hide', !on); }

  let toastTimer = 0;
  function toast(text) {
    mountUi();
    if (!ui.toast) return;
    ui.toast.textContent = text;
    show('toast', true);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { show('toast', false); }, 2600);
  }

  /* ------------------------------------------------------------------ */
  /* Menu                                                                */
  /* ------------------------------------------------------------------ */

  const YESNO = [[true, 'On'], [false, 'Off']];
  const SPEEDS = [0.5, 0.75, 1, 1.1, 1.25, 1.5, 1.75, 2].map(function (v) { return [v, v + 'x']; });
  const ROWS = [
    { t: 'Playback speed', k: 'speed', o: SPEEDS, clamp: true },
    { t: 'Skip ads', k: 'ads', o: YESNO },
    { t: 'Mute and speed up other ads', k: 'adFast', o: YESNO },
    { t: 'Ad speed', k: 'adRate', o: [[2, '2x'], [4, '4x'], [8, '8x'], [16, '16x']] },
    { t: 'Pointer', v: function () { return pointer.on ? 'On' : 'Off'; }, run: function () { togglePointer(); closeMenu(); } },
    { t: 'Diagnostics', run: function () { closeMenu(); toggleDiag(true); } },
    { t: 'Browser identity', k: 'identity', o: [['chrome', 'Chrome'], ['native', 'TV\'s own']], after: function () { toast('Reload to apply'); } },
    { t: 'Reload page', run: function () { closeMenu(); location.reload(); } }
  ];
  const menu = { open: false, sel: 0 };

  function adStatusLine() {
    const m = activePlayer();
    if (!cfg.ads) return 'Ad skipping is off.';
    if (!m) return 'Ad skipping is ready. It starts with a video.';
    if (isLive(m, readTimeline(m.p))) return 'Live video: playback is left alone.';
    if (readTimeline(m.p)) return ad.now ? 'An ad is playing now.' : 'Ad detection is working. No ad right now.';
    if (domAdMarker(m.video)) return 'An ad is playing now (seen by its on-screen timer).';
    return 'No reliable ad signal from this video, so playback is left alone.';
  }
  function optionIndex(row) {
    let i = row.o.findIndex(function (o) { return o[0] === cfg[row.k]; });
    if (i < 0) i = row.o.findIndex(function (o) { return o[0] > cfg[row.k]; });
    return Math.max(0, i);
  }
  function drawMenu() {
    if (!ui.menu) return;
    ui.menu.textContent = '';
    el('', ui.menu, 'h1').textContent = 'Prime Video tools';
    el('sub', ui.menu).textContent = adStatusLine();
    const rows = el('rows', ui.menu);
    ROWS.forEach(function (row, i) {
      const r = el('row' + (i === menu.sel ? ' on' : ''), rows);
      el('', r, 'span').textContent = row.t;
      el('', r, 'em').textContent = row.k ? '\u2039 ' + (row.k === 'speed' ? cfg.speed + 'x' : row.o[optionIndex(row)][1]) + ' \u203a' : row.v ? row.v() : '';
    });
    el('foot', ui.menu).textContent = 'Up/Down choose, Left/Right change, Back closes. v' + VERSION;
  }
  function openMenu() {
    mountUi();
    if (!ui.menu) return;
    if (diagOpen) toggleDiag(false);
    menu.open = true; menu.sel = 0;
    show('menu', true); drawMenu();
  }
  function closeMenu() { menu.open = false; show('menu', false); }
  function menuKey(code) {
    const n = ROWS.length, row = ROWS[menu.sel];
    if (code === K.UP) menu.sel = (menu.sel + n - 1) % n;
    else if (code === K.DOWN) menu.sel = (menu.sel + 1) % n;
    else if (code === K.BACK || code === K.ESC) closeMenu();
    else if (row.k) {
      const at = optionIndex(row), len = row.o.length;
      let i = at + (code === K.LEFT ? -1 : 1);
      i = row.clamp ? clamp(i, 0, len - 1) : (i + len) % len;
      if (i !== at) { setSetting(row.k, row.o[i][0]); if (row.after) row.after(); }
    } else if (code === K.ENTER) row.run();
    if (menu.open) drawMenu();
  }

  /* ------------------------------------------------------------------ */
  /* Diagnostics                                                         */
  /* ------------------------------------------------------------------ */

  let diagOpen = false, drmStarted = false;

  function probeDrm() {
    if (drmStarted) return;
    drmStarted = true;
    if (!navigator.requestMediaKeySystemAccess) { diag.drm = 'no EME in this page'; return; }
    diag.drm = 'testing...';
    const video = [{ contentType: 'video/mp4; codecs="avc1.4D401E"' }];
    const tests = [
      ['Widevine L1', 'com.widevine.alpha', [{ contentType: video[0].contentType, robustness: 'HW_SECURE_ALL' }]],
      ['Widevine', 'com.widevine.alpha', video],
      ['PlayReady', 'com.microsoft.playready.recommendation', video]
    ];
    Promise.all(tests.map(function (t) {
      return navigator.requestMediaKeySystemAccess(t[1], [{ initDataTypes: ['cenc'], videoCapabilities: t[2] }])
        .then(function () { return t[0] + ' YES'; }, function () { return t[0] + ' no'; });
    })).then(function (r) { diag.drm = r.join(', '); drawDiag(); }).catch(function (e) { diag.drm = 'error ' + e.message; });
  }

  function unsupportedText() {
    if (/UNSUPPORTED|OUT_OF_DATE|MISSING_|unsupported/.test(diag.sdk + diag.playerError)) return 'YES, player said so (see Player)';
    return 'not seen';
  }
  const ERR_NAMES = { 1: 'ABORTED', 2: 'NETWORK', 3: 'DECODE', 4: 'SRC_NOT_SUPPORTED' };

  /* Which of Prime's own player features are on the page right now. */
  function primeExtras() {
    const found = [['X-Ray', '.atvwebplayersdk-xray-container'], ['live stats', '[id^="live-explore"]'],
      ['speed', '#atvwebplayersdk-speed-button,#atvwebplayersdk-speed-control-button'], ['subtitles', '#atvwebplayersdk-subtitles-button,.atvwebplayersdk-subtitleaudiomenu-button'],
      ['next episode', '#atvwebplayersdk-next-episode-button,.atvwebplayersdk-nexttitle-button']]
      .filter(function (x) { return document.querySelector(x[1]); }).map(function (x) { return x[0]; });
    return found.join(', ') || 'none seen';
  }

  function diagRows() {
    const m = activePlayer(), v = m && m.video, t = m && readTimeline(m.p);
    if (v && v.error) diag.mediaError = v.error.code + ' ' + (ERR_NAMES[v.error.code] || '') + ' ' + (v.error.message || '').slice(0, 110);
    const kinds = t ? t.items.map(function (i) {
      const c = t.infos[i.contentId]; return c ? String(c.contentType).slice(0, 6) : '?';
    }).slice(0, 14).join(' ') : '';
    return [
      ['Page', location.host + location.pathname.slice(0, 40)],
      ['TV browser', nativeUA.replace('Mozilla/5.0 ', '')],
      ['Shown to site', identityApplied ? navigator.userAgent.replace('Mozilla/5.0 ', '') : 'same as TV browser'],
      ['Page request', header + (appOnly() ? '. Play buttons are TV-APP LINKS ONLY' : ''), appOnly()],
      ['Unsupported?', unsupportedText(), unsupportedText() !== 'not seen'],
      ['DRM', diag.drm, /no EME|Widevine no, PlayReady no/.test(diag.drm)],
      ['Player', diag.sdk + (m ? ', state ' + m.state : '')],
      ['Video', v ? 'ready ' + v.readyState + ', net ' + v.networkState + ', ' + (v.paused ? 'paused' : 'playing') + ', ' + v.videoWidth + 'x' + v.videoHeight +
        ', t ' + v.currentTime.toFixed(1) + ', ' + v.playbackRate + 'x' + (v.muted ? ', muted' : '') : 'no full-screen video'],
      ['Player error', diag.playerError, diag.playerError !== 'none'],
      ['Media error', diag.mediaError, diag.mediaError !== 'none'],
      ['Script error', diag.lastError, diag.lastError !== 'none'],
      ['Ad signal', t ? 'timeline OK: item ' + (t.index + 1) + '/' + t.items.length + ' ' + t.type +
        (t.info.metadata && t.info.metadata.skipOffset != null ? ', skipOffset ' + t.info.metadata.skipOffset : '') : (m ? 'NO timeline' : 'waiting for video'), !!m && !t],
      ['Timeline', kinds || '-'],
      ['Ad timer', v ? (domAdMarker(v) ? 'on screen' : 'not on screen') : '-'],
      ['Live?', m ? (isLive(m, t) ? 'YES, left alone' : 'no') + (m.entry && m.entry.material ? ' (' + m.entry.material + ')' : '') : '-'],
      ['Prime extras', primeExtras()],
      ['Ads', diag.skipped + ' skipped, ' + diag.sped + ' sped up; ' + diag.adLog],
      ['Last keys', diag.keysSeen.join(' ') || '-']
    ];
  }
  function drawDiag() {
    if (!diagOpen || !ui.diag) return;
    ui.diag.textContent = '';
    el('', ui.diag, 'h1').textContent = 'Prime Video tools ' + VERSION + ' - photograph this screen';
    diagRows().forEach(function (r) {
      const row = el('', ui.diag);
      el('', row, 'i').textContent = r[0];
      el(r[2] ? 'bad' : '', row, 'span').textContent = r[1];
    });
  }
  function toggleDiag(on) {
    mountUi();
    diagOpen = on === undefined ? !diagOpen : on;
    if (diagOpen) { if (menu.open) closeMenu(); probeDrm(); }
    show('diag', diagOpen);
    guard('diagnostics', drawDiag)();
  }

  window.addEventListener('error', function (e) {
    const t = e.target;
    if (t && t.tagName === 'VIDEO' && t.error) {
      diag.mediaError = t.error.code + ' ' + (ERR_NAMES[t.error.code] || '') + ' ' + (t.error.message || '').slice(0, 110);
    } else if (e.message) { diag.lastError = ('page: ' + e.message).slice(0, 160); }
  }, true);

  /* ------------------------------------------------------------------ */
  /* Focus navigation                                                    */
  /* ------------------------------------------------------------------ */

  const FOCUSABLE = 'a[href],button,input,select,textarea,summary,[role="button"],[role="link"],[role="tab"],' +
    '[role="menuitem"],[role="menuitemradio"],[role="option"],[role="checkbox"],[role="radio"],[role="switch"],[tabindex="0"],.xrayButton';
  const nav = { cur: null, rect: null };

  function isText(n) {
    return !!n && (n.tagName === 'TEXTAREA' || n.isContentEditable ||
      (n.tagName === 'INPUT' && !/^(button|submit|reset|checkbox|radio|image|file|range|color|hidden)$/i.test(n.type)));
  }
  function hittable(n, r) {
    const cx = (Math.max(r.left, 0) + Math.min(r.right, innerWidth)) / 2;
    const cy = (Math.max(r.top, 0) + Math.min(r.bottom, innerHeight)) / 2;
    const pts = [[cx, cy], [r.left + Math.min(12, r.width / 4), cy], [cx, r.top + Math.min(12, r.height / 4)]];
    return pts.some(function (p) {
      if (p[0] < 0 || p[1] < 0 || p[0] >= innerWidth || p[1] >= innerHeight) return false;
      const h = document.elementFromPoint(p[0], p[1]);
      if (!h) return false;
      if (n.contains(h) || h.contains(n)) return true;
      /* A label or picture laid over the control, inside the same small box. */
      const box = n.parentElement;
      return !h.closest(FOCUSABLE) && !!box && box.contains(h) && inViewArea(box) < 0.4;
    });
  }
  function onScreen(r) { return r.bottom > 4 && r.top < innerHeight - 4 && r.right > 4 && r.left < innerWidth - 4; }

  function scrollParentX(n) {
    for (let p = n.parentElement; p && p !== document.body; p = p.parentElement) {
      if (p.scrollWidth > p.clientWidth + 8 && /auto|scroll/.test(getComputedStyle(p).overflowX)) return p;
    }
    return null;
  }
  function collect(viewOnly) {
    let scope = document;
    const dialogs = Array.from(document.querySelectorAll('[aria-modal="true"],dialog[open]')).filter(function (d) { return inViewArea(d) > 0.01; });
    if (dialogs.length) scope = dialogs[dialogs.length - 1];
    const out = [];
    scope.querySelectorAll(FOCUSABLE).forEach(function (n) {
      /* Prime marks its real card links tabindex=-1, so only skip other tags. */
      if (n.disabled || (n.tagName !== 'A' && n.getAttribute('tabindex') === '-1' && !/^(tab|option|menuitem|menuitemradio|radio)$/.test(n.getAttribute('role') || ''))) return;
      const r = boxOf(n);
      if (r.width < 10 || (r.height < 10 && n.type !== 'range') || r.bottom + scrollY < 0) return;
      if (r.width * r.height > innerWidth * innerHeight * 0.4 || n.matches('.webPlayerSDKUiContainer,#dv-web-player')) return;
      if (viewOnly && !onScreen(r)) return;
      if (n.closest('[aria-hidden="true"],[inert]')) return;
      const cs = getComputedStyle(n);
      if (cs.visibility === 'hidden' || cs.pointerEvents === 'none') return;
      const tid = n.getAttribute('data-testid');
      if (tid === 'channelLogo-link') return; /* page-wide strip around a small logo */
      if (tid === 'left-arrow' || tid === 'right-arrow') {
        const w = n.closest('[data-testid="navigation-carousel-wrapper"]');
        if (w && w.querySelector('[data-testid="card-container-list"]')) return;
      }
      out.push({ n: n, r: r });
    });
    return out;
  }
  function gap(a1, a2, b1, b2) { return Math.max(0, b1 - a2, a1 - b2); }

  function best(from, dir, list, skip) {
    const horiz = dir === 'left' || dir === 'right';
    const scored = [];
    list.forEach(function (c) {
      if (c.n === skip) return;
      const r = c.r;
      let along, across;
      if (dir === 'right') along = r.left - from.left; else if (dir === 'left') along = from.right - r.right;
      else if (dir === 'down') along = r.top - from.top; else along = from.bottom - r.bottom;
      if (along < 4) return;
      let primary;
      if (dir === 'right') primary = r.left - from.right; else if (dir === 'left') primary = from.left - r.right;
      else if (dir === 'down') primary = r.top - from.bottom; else primary = from.top - r.bottom;
      if (primary < -Math.min(horiz ? r.width : r.height, horiz ? from.width : from.height) * 0.5) return;
      primary = Math.max(0, primary);
      if (horiz) {
        across = gap(from.top, from.bottom, r.top, r.bottom);
        if (across > 40) return;
        const cy = Math.abs((r.top + r.bottom - from.top - from.bottom) / 2);
        scored.push([primary + across * 4 + cy * 0.3, c]);
      } else {
        across = gap(from.left, from.right, r.left, r.right);
        const cx = Math.abs((r.left + r.right - from.left - from.right) / 2);
        scored.push([primary + across * 0.5 + (across ? 0 : cx * 0.05), c]);
      }
    });
    scored.sort(function (a, b) { return a[0] - b[0]; });
    /* The sticky header floats over scrolled rows; reach it only from the top. */
    const passHeader = dir === 'up' && scrollY > 10 && !!skip && !isFixed(skip);
    for (let i = 0; i < scored.length && i < 60; i++) {
      const c = scored[i][1];
      if (passHeader && c.r.top < 100 && c.r.bottom > 0 && isFixed(c.n)) continue;
      if (onScreen(c.r)) { if (hittable(c.n, c.r)) return c; }
      else if (c.r.right > 0 && c.r.left < innerWidth) return c;
      else if (scrollParentX(c.n)) return c;
    }
    return null;
  }
  function select(n, scroll) {
    nav.cur = n;
    if (scroll !== false) {
      const r = n.getBoundingClientRect();
      const headroom = 110;
      if (r.top < headroom || r.bottom > innerHeight - 60 || r.left < 40 || r.right > innerWidth - 40) {
        const fixed = r.top < headroom && isFixed(n);
        if (!fixed) n.scrollIntoView({ block: r.top < headroom || r.bottom > innerHeight - 60 ? 'center' : 'nearest', inline: 'center', behavior: 'auto' });
      }
    }
    drawRing();
  }
  function isFixed(n) {
    for (let p = n; p && p !== document.body; p = p.parentElement) {
      if (/fixed|sticky/.test(getComputedStyle(p).position)) return true;
    }
    return false;
  }
  function alive(n) {
    if (!n || !n.isConnected) return false;
    const r = n.getBoundingClientRect();
    return r.width > 4 && r.height > 2;
  }
  /* Rotating banners stack their slides, so the focused button may now be
     hidden behind the same button of another slide. Follow the visible one. */
  function followVisible() {
    if (!alive(nav.cur)) return;
    const r = nav.cur.getBoundingClientRect();
    if (!onScreen(r) || hittable(nav.cur, r)) return;
    const h = document.elementFromPoint(r.left + Math.min(20, r.width / 2), r.top + r.height / 2);
    const o = h && h.closest(FOCUSABLE);
    if (!o || o === nav.cur) return;
    const q = o.getBoundingClientRect();
    if (Math.abs(q.left - r.left) < 60 && Math.abs(q.top - r.top) < 30 && q.width < r.width * 2 + 40) nav.cur = o;
  }
  /* Radio buttons and tick boxes are tiny or invisible; outline their label. */
  function boxOf(n) {
    const small = n.tagName === 'INPUT' && /^(radio|checkbox)$/.test(n.type);
    return ((small && (n.closest('label') || n.parentElement)) || n).getBoundingClientRect();
  }
  function drawRing() {
    if (!ui.ring) return;
    const m = activePlayer();
    const visible = alive(nav.cur) && !pointer.on && !menu.open && (!m || controls.on);
    show('ring', visible);
    if (!visible) return;
    const r = boxOf(nav.cur);
    nav.rect = { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    const s = ui.ring.style;
    s.left = (r.left - 5) + 'px'; s.top = (r.top - 5) + 'px'; s.width = (r.width + 10) + 'px'; s.height = (r.height + 10) + 'px';
  }
  function firstTarget(viewOnly, within) {
    const list = collect(true).filter(function (c) {
      return (!within || within.some(function (w) { return w.contains(c.n); })) && hittable(c.n, c.r);
    });
    if (!list.length) return null;
    const play = list.filter(function (c) { return c.n.getAttribute('data-testid') === 'dp-atf-play-button'; })[0];
    if (play && !viewOnly) return play.n;
    const main = document.querySelector('main');
    const inMain = list.filter(function (c) { return main && main.contains(c.n) && c.r.top > 60; });
    const pool = inMain.length && !viewOnly ? inMain : list;
    const text = pool.filter(function (c) { return isText(c.n); });
    if (isSignIn && text.length) return text[0].n;
    pool.sort(function (a, b) { return (a.r.top + a.r.left * 0.2) - (b.r.top + b.r.left * 0.2); });
    return pool[0].n;
  }
  function move(dir, viewOnly) {
    if (!alive(nav.cur)) {
      const near = nav.rect && collect(true).filter(function (c) { return hittable(c.n, c.r); }).sort(function (a, b) {
        return Math.hypot(a.r.left - nav.rect.left, a.r.top - nav.rect.top) - Math.hypot(b.r.left - nav.rect.left, b.r.top - nav.rect.top);
      })[0];
      const n = near ? near.n : firstTarget(viewOnly);
      if (n) select(n);
      return;
    }
    followVisible();
    const r = nav.cur.getBoundingClientRect();
    if (!viewOnly && !onScreen(r)) { nav.cur.scrollIntoView({ block: 'center', inline: 'center' }); }
    const from = nav.cur.getBoundingClientRect();
    const c = best(from, dir, collect(viewOnly), nav.cur);
    if (c) { select(c.n); return; }
    if (!viewOnly && (dir === 'up' || dir === 'down')) { window.scrollBy(0, (dir === 'up' ? -1 : 1) * innerHeight * 0.6); drawRing(); }
  }

  function press(n) {
    if (n.tagName === 'A' && /^https:\/\/app\.primevideo\.com\/watch/.test(n.href) && appOnly()) {
      toast('Prime only offers its TV app here. Press Channel Down and take a photo.');
    }
    if (isText(n)) { n.focus(); return; }
    if (n.tagName === 'SELECT') { n.focus(); try { n.showPicker(); } catch (e) { n.click(); } return; }
    n.click();
  }

  /* ------------------------------------------------------------------ */
  /* Pointer                                                             */
  /* ------------------------------------------------------------------ */

  const pointer = { on: false, x: 0, y: 0, run: 0, last: 0, dir: 0 };
  function togglePointer() {
    pointer.on = !pointer.on;
    mountUi();
    if (!pointer.x) { pointer.x = innerWidth / 2; pointer.y = innerHeight / 2; }
    show('ptr', pointer.on);
    drawPointer(); drawRing();
    toast(pointer.on ? 'Pointer on. Arrows move, OK clicks.' : 'Pointer off');
  }
  function drawPointer() { if (ui.ptr) { ui.ptr.style.left = pointer.x + 'px'; ui.ptr.style.top = pointer.y + 'px'; } }
  function mouse(type, n, x, y) {
    const Ctor = /^pointer/.test(type) && window.PointerEvent ? PointerEvent : MouseEvent;
    n.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, movementX: 2, movementY: 2, button: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
  }
  function pointerKey(code) {
    if (code === K.ENTER) {
      const n = document.elementFromPoint(pointer.x, pointer.y);
      if (!n) return;
      const text = n.closest('input,textarea,select,[contenteditable="true"]');
      ['pointerdown', 'mousedown', 'pointerup', 'mouseup'].forEach(function (t) { mouse(t, n, pointer.x, pointer.y); });
      if (text) press(text); else mouse('click', n, pointer.x, pointer.y);
      return;
    }
    const now = Date.now();
    pointer.run = code === pointer.dir && now - pointer.last < 350 ? pointer.run + 1 : 0;
    pointer.dir = code; pointer.last = now;
    const step = innerWidth / 1920 * Math.min(24 + pointer.run * 12, 130);
    const dx = code === K.LEFT ? -step : code === K.RIGHT ? step : 0, dy = code === K.UP ? -step : code === K.DOWN ? step : 0;
    if ((pointer.y <= 4 && dy < 0) || (pointer.y >= innerHeight - 5 && dy > 0)) window.scrollBy(0, dy * 3);
    pointer.x = clamp(pointer.x + dx, 2, innerWidth - 3);
    pointer.y = clamp(pointer.y + dy, 2, innerHeight - 3);
    drawPointer();
    const n = document.elementFromPoint(pointer.x, pointer.y);
    if (n) {
      if (dx && (pointer.x < 8 || pointer.x > innerWidth - 9)) { const sp = scrollParentX(n); if (sp) sp.scrollLeft += dx * 3; }
      ['pointermove', 'mousemove', 'mouseover'].forEach(function (t) { mouse(t, n, pointer.x, pointer.y); });
    }
  }

  /* ------------------------------------------------------------------ */
  /* Player remote control                                               */
  /* ------------------------------------------------------------------ */

  /*                                                                     */
  /* Prime's player already understands a keyboard: arrows jump 10 s,    */
  /* Space pauses, Esc closes X-Ray, then a menu, then the player. While */
  /* a video plays, remote keys go to it, or are translated to those.    */
  /* Up/Down is the exception: it moves focus onto the player's buttons, */
  /* which is how X-Ray, stats, subtitles and next episode are reached.  */

  const controls = { on: false, last: 0, esc: 0, panel: false };
  const PLAYER_UI = '.webPlayerSDKUiContainer';
  const PANELS = '.closeXrayButton,.atvwebplayersdk-xray-container,[id^="atvwebplayersdk-"][id$="-menu"],#live-explore-drilled-in-panel,' +
    '.atvwebplayersdk-subtitleandaudiomenu-container,.atvwebplayersdk-are-you-still-watching-modal,.atvwebplayersdk-pin-modal,' +
    '#dv-web-player [role="dialog"],#dv-web-player [aria-modal="true"],.webPlayerSDKContainer [role="dialog"]';

  /* The element Prime listens for keys on: the page's player container. */
  function playerUi(m) {
    if (!m.root) return null;
    return m.root.id === 'dv-web-player' ? m.root : m.root.querySelector(PLAYER_UI) || m.root;
  }
  function sendKey(target, key, code) {
    ['keydown', 'keyup'].forEach(function (type) {
      const e = new KeyboardEvent(type, { key: key, code: key === ' ' ? 'Space' : key, bubbles: true, cancelable: true, composed: true });
      Object.defineProperty(e, 'keyCode', { get: function () { return code; } });
      Object.defineProperty(e, 'which', { get: function () { return code; } });
      e.__pvtb = true;
      target.dispatchEvent(e);
    });
  }
  function seen(n) {
    return !!n && n.isConnected && inViewArea(n) > 0 &&
      (typeof n.checkVisibility !== 'function' || n.checkVisibility({ opacityProperty: true, visibilityProperty: true, checkOpacity: true, checkVisibilityCSS: true }));
  }
  function openPanels() {
    return Array.from(document.querySelectorAll(PANELS)).filter(function (n) { return seen(n) || Array.from(n.children).some(seen); });
  }
  function panelOpen() { return openPanels().length > 0; }

  function wakeControls() {
    const x = innerWidth / 2 + (Date.now() % 7), y = innerHeight / 2;
    const hit = document.elementFromPoint(x, y);
    if (hit) ['pointermove', 'mousemove', 'mouseover'].forEach(function (t) { mouse(t, hit, x, y); });
  }
  function focusControl(n) {
    controls.on = true;
    select(n, !!n.closest(PANELS));
    if (!isText(n)) { try { n.focus({ preventScroll: true }); } catch (e) { /* not focusable */ } }
  }
  function enterControls() {
    controls.last = Date.now();
    wakeControls();
    setTimeout(guard('controls', function () {
      const play = document.getElementById('atvwebplayersdk-play-pause-button') || document.querySelector('.atvwebplayersdk-playpause-button');
      const n = !panelOpen() && play && alive(play) ? play : firstTarget(true, panelOpen() ? openPanels() : null);
      if (n) focusControl(n); else toast('No player buttons on screen');
    }), 300);
  }
  function leaveControls() {
    controls.on = false; nav.cur = null; show('ring', false);
    const m = activePlayer(), box = m && playerUi(m);
    if (box) box.focus({ preventScroll: true });
  }
  /* Keep our focus in step with buttons the player hides, opens or focuses. */
  function trackControls() {
    if (!controls.on) { controls.panel = false; return; }
    const a = document.activeElement, open = panelOpen();
    if (open && !controls.panel) {
      /* X-Ray or a menu just opened: step into it. */
      const inside = firstTarget(true, openPanels());
      if (inside) { controls.panel = true; controls.last = Date.now(); focusControl(inside); }
      return;
    }
    controls.panel = open;
    if (a && a !== nav.cur && a !== document.body && a.matches(FOCUSABLE) && !a.matches(PLAYER_UI) && inViewArea(a) < 0.4 && seen(a) &&
        a.closest('#dv-web-player,.webPlayerSDKContainer')) { nav.cur = a; return; }
    if (alive(nav.cur) && (seen(nav.cur) || nav.cur.tagName === 'INPUT')) return;
    if (Date.now() - controls.last < 3000) {
      if (Date.now() - controls.last < 400) return;
      const n = open ? firstTarget(true, openPanels()) : null;
      if (n) { focusControl(n); return; }
    }
    leaveControls();
  }

  function playPause(m, want) {
    const v = m.video, playing = m.p ? m.p.playbackState === 'Playing' : !!v && !v.paused;
    if (want !== undefined && want === playing) return;
    const box = playerUi(m);
    if (playing && box) sendKey(box, ' ', 32);
    else if (m.p) { const r = playing ? m.p.pause() : m.p.play(); if (r && r.catch) r.catch(function (e) { note('play', e); }); }
    else if (v) { if (playing) v.pause(); else { const r = v.play(); if (r) r.catch(function (e) { note('play', e); }); } }
  }
  function closePlayer(m) {
    const b = document.getElementById('atvwebplayersdk-close-player-button') || document.querySelector('.atvwebplayersdk-playerclose-button');
    if (b) b.click();
    else if (m.p && typeof m.p.closePlayer === 'function') m.p.closePlayer();
    else history.back();
  }
  function playerBack(m) {
    const a = document.activeElement, box = playerUi(m);
    if (panelOpen() && box) {
      const panel = openPanels().pop();
      sendKey(panel.contains(a) ? a : panel, 'Escape', 27);
      controls.last = Date.now();
      return;
    }
    if (controls.on) { leaveControls(); return; }
    /* Outside full screen Esc lets Prime close whatever is still open first. */
    if (box && !document.fullscreenElement && m.state === 'Ready' && Date.now() - controls.esc > 4000) {
      controls.esc = Date.now();
      sendKey(box, 'Escape', 27);
      return;
    }
    closePlayer(m);
  }

  /* true = used here, false = let the player have the original key. */
  function playerKey(code, m) {
    if (code === K.BACK) { playerBack(m); return true; }
    if (m.state === 'Error' || m.state === 'Blocked') { if (!controls.on) { enterControls(); return true; } }
    const a = document.activeElement, box = playerUi(m);
    if (!controls.on && panelOpen() && (DIRS[code] || code === K.ENTER)) { enterControls(); return true; }
    if (controls.on) {
      controls.last = Date.now();
      if (!panelOpen()) wakeControls();
      if (code === K.ENTER) {
        if (!alive(nav.cur)) { enterControls(); return true; }
        if (a === nav.cur && (/^(BUTTON|A)$/.test(a.tagName) || a.type === 'range')) return false;
        press(nav.cur);
        return true;
      }
      if (a && a.tagName === 'INPUT' && a.type === 'range' && (code === K.LEFT || code === K.RIGHT)) return false;
      const before = nav.cur;
      move(DIRS[code], true);
      if (nav.cur && nav.cur !== before) { focusControl(nav.cur); return true; }
      /* A photo gallery or similar has focus and handles arrows itself. */
      return !(a && a !== document.body && a !== before && box && !a.contains(box) && !a.matches(FOCUSABLE));
    }
    if (code === K.UP || code === K.DOWN) { enterControls(); return true; }
    if (code === K.ENTER) {
      if (a && a.tagName === 'BUTTON' && seen(a)) return false;
      playPause(m); return true;
    }
    if (!box || box.contains(a)) return false;
    sendKey(box, code === K.LEFT ? 'ArrowLeft' : 'ArrowRight', code);
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* Keys. Names and codes: Samsung "Remote Control" guide, table 3.     */
  /* ------------------------------------------------------------------ */

  const K = {
    LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, ENTER: 13, BACK: 10009, ESC: 27,
    CH_UP: 427, CH_DOWN: 428, GREEN: 404, YELLOW: 405, BLUE: 406,
    PLAYPAUSE: 10252, PLAY: 415, PAUSE: 19, FF: 417, RW: 412, IME_DONE: 65376, IME_CANCEL: 65385
  };
  const DIRS = { 37: 'left', 38: 'up', 39: 'right', 40: 'down' };
  const HANDLED = {};
  Object.keys(K).forEach(function (n) { HANDLED[K[n]] = 1; });

  let backArmed = 0;
  function goBack() {
    const dialogs = Array.from(document.querySelectorAll('[aria-modal="true"],dialog[open]')).filter(function (d) { return inViewArea(d) > 0.01; });
    if (dialogs.length) {
      const b = dialogs[dialogs.length - 1].querySelector('[aria-label="Close" i]');
      if (b) { b.click(); return; }
    }
    const first = window.navigation && window.navigation.canGoBack === false;
    if (first && Date.now() - backArmed > 3000) { backArmed = Date.now(); toast('Press Back again to leave'); return; }
    history.back();
  }

  /* Returns true when the key was used here and must not reach the site. */
  function handleKey(code) {
    if (code === K.CH_UP || code === K.GREEN) { if (menu.open) closeMenu(); else openMenu(); return true; }
    if (code === K.CH_DOWN || code === K.BLUE) { toggleDiag(); return true; }
    if (menu.open) {
      if (DIRS[code] || code === K.ENTER || code === K.BACK || code === K.ESC) menuKey(code);
      return true;
    }
    if (code === K.YELLOW) { togglePointer(); return true; }
    if (diagOpen && code === K.BACK) { toggleDiag(false); return true; }

    const active = document.activeElement;
    if (isText(active)) {
      if (code === K.BACK || code === K.IME_DONE || code === K.IME_CANCEL) { active.blur(); nav.cur = active; drawRing(); return true; }
      if (code === K.UP || code === K.DOWN) { active.blur(); nav.cur = active; move(DIRS[code]); return true; }
      return false;
    }
    if (code === K.IME_DONE || code === K.IME_CANCEL) return false;

    const m = activePlayer();
    if (m) {
      if (code === K.PLAYPAUSE) { playPause(m); return true; }
      if (code === K.PLAY) { playPause(m, true); return true; }
      if (code === K.PAUSE) { playPause(m, false); return true; }
      if (code === K.FF || code === K.RW) {
        const box = playerUi(m);
        if (box) sendKey(box, code === K.FF ? 'ArrowRight' : 'ArrowLeft', code === K.FF ? 39 : 37);
        return true;
      }
    }

    if (code === K.ESC) return false;
    if (pointer.on && (DIRS[code] || code === K.ENTER)) { pointerKey(code); return true; }
    if (m && (DIRS[code] || code === K.ENTER || code === K.BACK)) return playerKey(code, m);
    if (code === K.BACK) { goBack(); return true; }
    if (DIRS[code]) { move(DIRS[code]); return true; }
    if (code === K.ENTER) {
      if (!alive(nav.cur)) { const n = firstTarget(); if (n) select(n); return true; }
      followVisible();
      press(nav.cur);
      setTimeout(guard('ring', drawRing), 300);
      return true;
    }
    return false;
  }

  const swallowed = {};
  function onKey(e) {
    const code = e.keyCode || e.which;
    if (e.__pvtb || !HANDLED[code]) return;
    let used = false;
    if (e.type === 'keydown') {
      diag.keysSeen.push(code);
      if (diag.keysSeen.length > 8) diag.keysSeen.shift();
      try { used = handleKey(code); } catch (x) { note('key ' + code, x); used = true; }
      swallowed[code] = used;
    } else { used = !!swallowed[code]; if (e.type === 'keyup') swallowed[code] = false; }
    if (used) { e.preventDefault(); e.stopImmediatePropagation(); }
  }
  ['keydown', 'keypress', 'keyup'].forEach(function (t) { window.addEventListener(t, onKey, true); });

  /* TizenBrew registers keys before it opens the page; repeat it here in case. */
  guard('keys', function () {
    const dev = window.tizen && window.tizen.tvinputdevice;
    if (!dev) return;
    ['ChannelUp', 'ChannelDown', 'ColorF1Green', 'ColorF2Yellow', 'ColorF3Blue', 'MediaPlayPause', 'MediaPlay', 'MediaPause',
      'MediaFastForward', 'MediaRewind'].forEach(function (k) { try { dev.registerKey(k); } catch (e) { /* not on this remote */ } });
  })();

  /* ------------------------------------------------------------------ */
  /* Heartbeat: one light timer instead of page-wide observers           */
  /* ------------------------------------------------------------------ */

  let beats = 0, beatAt = 0, busy = false, hadPlayer = false;
  function tick() {
    if (busy) return;
    busy = true;
    try {
      const m = activePlayer();
      if (!handleAds(m)) applySpeed(m);
      if (!m && hadPlayer) { controls.on = false; nav.cur = null; nav.rect = null; }
      if (m && !hadPlayer) { nav.cur = null; if (pointer.on) togglePointer(); }
      hadPlayer = !!m;
      if (m) trackControls();
      if (Date.now() - beatAt >= 950 && document.body) {
        beatAt = Date.now(); beats++;
        mountUi();
        if (diagOpen) drawDiag();
        if (nav.cur && !m) followVisible();
        if (!m && !alive(nav.cur) && !pointer.on && (document.readyState === 'complete' || beats > 8)) { const n = firstTarget(); if (n) select(n, false); }
      }
      if (!m && nav.cur !== document.activeElement && isText(document.activeElement)) nav.cur = document.activeElement;
      if (nav.cur) drawRing();
    } catch (e) { note('tick', e); try { stopFast(); } catch (x) { /* nothing left to restore */ } }
    busy = false;
  }
  setInterval(tick, 250);
  window.addEventListener('scroll', function () { if (nav.cur) requestAnimationFrame(guard('ring', drawRing)); }, { capture: true, passive: true });
  window.addEventListener('pagehide', guard('pagehide', function () { endAd('page closed'); }));
  document.addEventListener('fullscreenchange', guard('fullscreen', mountUi));

  window.__pvtb = { version: VERSION, cfg: cfg, diag: diag, players: players, rows: diagRows, nav: nav, ad: ad, controls: controls, identity: identityApplied };
})();
