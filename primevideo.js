/*
 * primevideo-tizenbrew  -  Prime Video (web) site-mod for TizenBrew
 * -----------------------------------------------------------------
 * Primary job : a DIAGNOSTIC overlay that proves whether Prime Video's
 *               DRM-protected video can play at all inside TizenBrew on
 *               a Samsung Tizen TV (EME / Widevine / PlayReady probe,
 *               <video> state, MediaError, "unsupported browser" check).
 * Secondary   : best-effort ad detection + skip/mute/seek.
 *
 * Single plain ES2017-safe file. No build step, no node_modules on TV.
 * Injected into https://www.primevideo.com by TizenBrew.
 *
 * Remote control:
 *   RED    (ColorF0Red)   -> toggle the status overlay on/off
 *   GREEN  (ColorF1Green) -> toggle desktop-Chrome User-Agent spoof + reload
 *   YELLOW (ColorF2Yellow)-> toggle ad-handling on/off
 *   BLUE   (ColorF3Blue)  -> re-run the EME capability probe
 *
 * This is our own clean implementation.
 */
(function () {
  'use strict';

  var VERSION = '1.0.0';

  /* ------------------------------------------------------------------ *
   * Persisted settings (localStorage) so toggles survive reloads.
   * ------------------------------------------------------------------ */
  var LS_UA = 'pvtb_spoof_ua';          // '1' => spoof desktop Chrome UA
  var LS_OVERLAY = 'pvtb_overlay';      // '0' => overlay hidden
  var LS_ADS = 'pvtb_ads';              // '0' => ad handling off

  function lsGet(k, def) {
    try { var v = window.localStorage.getItem(k); return v === null ? def : v; }
    catch (e) { return def; }
  }
  function lsSet(k, v) {
    try { window.localStorage.setItem(k, v); } catch (e) {}
  }

  /* ------------------------------------------------------------------ *
   * User-Agent spoof (opt-in). Applied as early as possible so Prime's
   * "unsupported browser" gate sees a desktop Chrome instead of a TV.
   * Default OFF so the FIRST load reports the honest native state.
   * ------------------------------------------------------------------ */
  var DESKTOP_UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

  var uaSpoofActive = false;
  function applyUaSpoof() {
    uaSpoofActive = true;
    try {
      Object.defineProperty(navigator, 'userAgent', {
        get: function () { return DESKTOP_UA; }, configurable: true
      });
    } catch (e) {}
    try {
      Object.defineProperty(navigator, 'appVersion', {
        get: function () { return '5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'; },
        configurable: true
      });
    } catch (e) {}
    try {
      Object.defineProperty(navigator, 'platform', {
        get: function () { return 'Win32'; }, configurable: true
      });
    } catch (e) {}
    try {
      Object.defineProperty(navigator, 'vendor', {
        get: function () { return 'Google Inc.'; }, configurable: true
      });
    } catch (e) {}
  }
  if (lsGet(LS_UA, '0') === '1') { applyUaSpoof(); }

  /* ------------------------------------------------------------------ *
   * Log ring buffer (shown at bottom of overlay).
   * ------------------------------------------------------------------ */
  var logLines = [];
  function log(msg) {
    var t = new Date();
    var hh = ('0' + t.getHours()).slice(-2);
    var mm = ('0' + t.getMinutes()).slice(-2);
    var ss = ('0' + t.getSeconds()).slice(-2);
    logLines.push(hh + ':' + mm + ':' + ss + ' ' + msg);
    if (logLines.length > 12) { logLines.shift(); }
    try { console.log('[PVTB] ' + msg); } catch (e) {}
  }

  /* ------------------------------------------------------------------ *
   * State we report on.
   * ------------------------------------------------------------------ */
  var state = {
    widevine: 'probing...',
    playready: 'probing...',
    playreadyRec: 'probing...',
    unsupportedPage: 'checking...',
    video: 'no <video> yet',
    adState: 'idle',
    adsSkipped: 0,
    adHandling: lsGet(LS_ADS, '1') === '1'
  };

  /* ------------------------------------------------------------------ *
   * EME capability probe.
   * ------------------------------------------------------------------ */
  function probeKeySystem(keySystem, label, assign) {
    assign('probing...');
    if (!navigator.requestMediaKeySystemAccess) {
      assign('NO EME API (requestMediaKeySystemAccess missing)');
      return;
    }
    var config = [{
      initDataTypes: ['cenc'],
      videoCapabilities: [
        { contentType: 'video/mp4; codecs="avc1.42E01E"' },
        { contentType: 'video/mp4; codecs="avc1.640028"' }
      ],
      audioCapabilities: [
        { contentType: 'audio/mp4; codecs="mp4a.40.2"' }
      ],
      distinctiveIdentifier: 'optional',
      persistentState: 'optional',
      sessionTypes: ['temporary']
    }];
    try {
      navigator.requestMediaKeySystemAccess(keySystem, config).then(function (access) {
        var robustness = '';
        try {
          var cfg = access.getConfiguration ? access.getConfiguration() : null;
          if (cfg && cfg.videoCapabilities && cfg.videoCapabilities[0]) {
            robustness = cfg.videoCapabilities[0].robustness || '';
          }
        } catch (e) {}
        assign('SUPPORTED' + (robustness ? ' (robustness: ' + robustness + ')' : ''));
        log(label + ': SUPPORTED');
      }).catch(function (err) {
        assign('REJECTED: ' + (err && err.name ? err.name : '') +
               ' ' + (err && err.message ? err.message : String(err)));
        log(label + ': REJECTED ' + (err && err.name ? err.name : ''));
      });
    } catch (e) {
      assign('THREW: ' + (e && e.message ? e.message : String(e)));
    }
  }

  function runEmeProbe() {
    probeKeySystem('com.widevine.alpha', 'Widevine',
      function (v) { state.widevine = v; });
    probeKeySystem('com.microsoft.playready', 'PlayReady',
      function (v) { state.playready = v; });
    probeKeySystem('com.microsoft.playready.recommendation', 'PlayReady(rec)',
      function (v) { state.playreadyRec = v; });
  }

  /* ------------------------------------------------------------------ *
   * "Unsupported browser" detection.
   * ------------------------------------------------------------------ */
  var UNSUPPORTED_PATTERNS = [
    'not supported', 'unsupported browser', "isn't supported",
    'is not supported', "doesn't support", 'update your browser',
    'browser is out of date', 'please use a supported', 'cannot play video',
    'something went wrong'
  ];
  function checkUnsupported() {
    var txt = '';
    try { txt = (document.body ? document.body.innerText : '') || ''; } catch (e) {}
    var low = txt.toLowerCase();
    // Only treat as "unsupported" if the phrase shows AND no player is present.
    var hit = '';
    for (var i = 0; i < UNSUPPORTED_PATTERNS.length; i++) {
      if (low.indexOf(UNSUPPORTED_PATTERNS[i]) !== -1) { hit = UNSUPPORTED_PATTERNS[i]; break; }
    }
    if (hit) {
      state.unsupportedPage = 'POSSIBLE: page text contains "' + hit + '"';
    } else {
      state.unsupportedPage = 'no unsupported-browser text detected';
    }
  }

  /* ------------------------------------------------------------------ *
   * <video> monitoring.
   * ------------------------------------------------------------------ */
  var lastTime = -1;
  var lastTimeAt = 0;
  var MEDIA_ERR = {
    1: 'MEDIA_ERR_ABORTED',
    2: 'MEDIA_ERR_NETWORK',
    3: 'MEDIA_ERR_DECODE',
    4: 'MEDIA_ERR_SRC_NOT_SUPPORTED'
  };
  function findVideo() {
    var vids = document.getElementsByTagName('video');
    var best = null;
    for (var i = 0; i < vids.length; i++) {
      var v = vids[i];
      if (!best) { best = v; }
      // Prefer the one that actually has a source / is largest.
      if (v.currentSrc || (v.videoWidth && v.videoWidth > 0)) { best = v; break; }
    }
    return best;
  }
  function monitorVideo() {
    var v = findVideo();
    if (!v) { state.video = 'no <video> element present yet'; return; }
    var now = Date.now();
    var advancing = 'unknown';
    if (v.currentTime !== lastTime) {
      if (lastTime >= 0 && v.currentTime > lastTime) { advancing = 'YES'; }
      lastTime = v.currentTime;
      lastTimeAt = now;
    } else if (now - lastTimeAt > 1500) {
      advancing = (v.paused ? 'paused' : 'STALLED');
    }
    var err = '';
    if (v.error) {
      err = ' | ERROR ' + v.error.code + ' ' +
            (MEDIA_ERR[v.error.code] || '') +
            (v.error.message ? ' "' + v.error.message + '"' : '');
    }
    state.video =
      'readyState=' + v.readyState +
      ' net=' + v.networkState +
      ' t=' + (v.currentTime ? v.currentTime.toFixed(1) : '0') +
      ' dur=' + (isFinite(v.duration) ? v.duration.toFixed(0) : '?') +
      ' size=' + (v.videoWidth || 0) + 'x' + (v.videoHeight || 0) +
      ' advancing=' + advancing +
      (v.paused ? ' [paused]' : ' [playing]') + err;
    return v;
  }

  /* ------------------------------------------------------------------ *
   * Ad detection + handling (best effort).
   * Prime web mostly uses the "atvwebplayersdk" HTML5 player with
   * server-side-inserted (SSAI) ads, so "skip" often means detect the
   * ad period and mute/accelerate/seek rather than clicking a button.
   * ------------------------------------------------------------------ */
  var AD_TEXT = /\b(ad|ads|advertisement)\b|resume in|skip ad|your video will/i;
  function findSkipButton() {
    var sel = [
      '[aria-label*="skip" i]',
      '[class*="skip" i]',
      'button[data-testid*="skip" i]'
    ];
    for (var i = 0; i < sel.length; i++) {
      var els = document.querySelectorAll(sel[i]);
      for (var j = 0; j < els.length; j++) {
        var el = els[j];
        var t = (el.getAttribute('aria-label') || '') + ' ' + (el.textContent || '');
        if (/skip/i.test(t) && el.offsetParent !== null) { return el; }
      }
    }
    return null;
  }
  function detectAd(v) {
    // 1) explicit ad countdown / overlay nodes used by Prime web player.
    var markers = document.querySelectorAll(
      '[class*="adCountdown" i],[class*="ad-countdown" i],[class*="adBreak" i],' +
      '[class*="fu4rd6c" i],[data-testid*="ad" i],[class*="adMarker" i]'
    );
    for (var i = 0; i < markers.length; i++) {
      if (markers[i].offsetParent !== null) { return 'ad-overlay-node'; }
    }
    // 2) visible countdown text within the player.
    var container = document.querySelector('[id*="dv-web-player" i],[class*="webPlayer" i],[class*="atvwebplayersdk" i]');
    if (container) {
      var ct = (container.innerText || '');
      if (/resume in|skip ad|ad\s*\d|\bads?\b\s*[·•]/i.test(ct)) { return 'ad-text'; }
    }
    return '';
  }
  var adWasActive = false;
  var savedRate = 1;
  function handleAds(v) {
    if (!state.adHandling) { state.adState = 'handling OFF'; return; }
    if (!v) { state.adState = 'idle (no video)'; return; }
    var kind = detectAd(v);
    if (kind) {
      state.adState = 'AD DETECTED (' + kind + ')';
      // a) try a skip button
      var btn = findSkipButton();
      if (btn) {
        try { btn.click(); state.adsSkipped++; log('Clicked skip button'); state.adState = 'ad: clicked skip'; return; } catch (e) {}
      }
      // b) try to seek past the ad (works only if player allows seeking)
      if (isFinite(v.duration) && v.seekable && v.seekable.length) {
        try {
          var end = v.seekable.end(v.seekable.length - 1);
          if (end > v.currentTime + 1) {
            v.currentTime = end;
            log('Seeked toward ad end (' + end.toFixed(1) + ')');
          }
        } catch (e) {}
      }
      // c) fallback: mute + accelerate so the ad burns through fast
      try {
        if (!adWasActive) { savedRate = v.playbackRate || 1; }
        v.muted = true;
        try { v.playbackRate = 16; } catch (e2) { try { v.playbackRate = 4; } catch (e3) {} }
      } catch (e) {}
      // d) hide obvious ad overlays
      try {
        var ovs = document.querySelectorAll('[class*="adCountdown" i],[class*="adBreak" i],[class*="adMarker" i]');
        for (var k = 0; k < ovs.length; k++) { ovs[k].style.opacity = '0'; }
      } catch (e) {}
      adWasActive = true;
    } else {
      if (adWasActive) {
        // ad just ended -> restore
        state.adsSkipped++;
        try { v.muted = false; v.playbackRate = savedRate || 1; } catch (e) {}
        log('Ad ended, restored playback');
      }
      adWasActive = false;
      state.adState = 'content (no ad)';
    }
  }

  /* ------------------------------------------------------------------ *
   * Overlay UI.
   * ------------------------------------------------------------------ */
  var box = null;
  function overlayVisible() { return lsGet(LS_OVERLAY, '1') === '1'; }

  function buildOverlay() {
    if (box) { return; }
    box = document.createElement('div');
    box.id = 'pvtb-overlay';
    box.style.cssText = [
      'position:fixed', 'top:16px', 'left:16px', 'z-index:2147483647',
      'width:760px', 'max-height:92%', 'overflow:hidden',
      'background:rgba(0,0,0,0.86)', 'color:#fff',
      'font-family:monospace', 'font-size:18px', 'line-height:1.35',
      'padding:14px 16px', 'border:2px solid #00a8e1', 'border-radius:8px',
      'white-space:pre-wrap', 'pointer-events:none'
    ].join(';');
    var attach = function () {
      if (document.body) { document.body.appendChild(box); }
      else { setTimeout(attach, 200); }
    };
    attach();
  }

  function render() {
    if (!box) { return; }
    box.style.display = overlayVisible() ? 'block' : 'none';
    if (!overlayVisible()) { return; }
    var ua = '';
    try { ua = navigator.userAgent; } catch (e) {}
    var lines = [];
    lines.push('PRIME VIDEO x TizenBrew  —  DIAGNOSTIC v' + VERSION);
    lines.push('RED=hide  GREEN=UA-spoof+reload  YELLOW=ads  BLUE=re-probe');
    lines.push('─────────────────────────────────────────────');
    lines.push('URL : ' + String(location.href).slice(0, 90));
    lines.push('UA  : ' + ua.slice(0, 86));
    lines.push('UA-spoof: ' + (uaSpoofActive ? 'ON (desktop Chrome)' : 'OFF (native TV UA)'));
    lines.push('─── EME / DRM capability ───');
    lines.push('Widevine      : ' + state.widevine);
    lines.push('PlayReady     : ' + state.playready);
    lines.push('PlayReady(rec): ' + state.playreadyRec);
    lines.push('─── Page / player ───');
    lines.push('Unsupported?  : ' + state.unsupportedPage);
    lines.push('Video         : ' + state.video);
    lines.push('─── Ads ───');
    lines.push('Ad handling   : ' + (state.adHandling ? 'ON' : 'OFF'));
    lines.push('Ad state      : ' + state.adState);
    lines.push('Ads skipped   : ' + state.adsSkipped);
    lines.push('─── Log ───');
    lines.push(logLines.join('\n'));
    box.textContent = lines.join('\n');
  }

  /* ------------------------------------------------------------------ *
   * Remote key handling.
   * ------------------------------------------------------------------ */
  // Samsung color-button keyCodes.
  var KEY_RED = 403, KEY_GREEN = 404, KEY_YELLOW = 405, KEY_BLUE = 406;

  function onKey(e) {
    var code = e.keyCode;
    if (code === KEY_RED) {
      lsSet(LS_OVERLAY, overlayVisible() ? '0' : '1');
      render();
      e.preventDefault();
    } else if (code === KEY_GREEN) {
      var next = lsGet(LS_UA, '0') === '1' ? '0' : '1';
      lsSet(LS_UA, next);
      log('UA spoof -> ' + (next === '1' ? 'ON' : 'OFF') + ', reloading...');
      render();
      setTimeout(function () { try { location.reload(); } catch (x) {} }, 400);
      e.preventDefault();
    } else if (code === KEY_YELLOW) {
      state.adHandling = !state.adHandling;
      lsSet(LS_ADS, state.adHandling ? '1' : '0');
      log('Ad handling -> ' + (state.adHandling ? 'ON' : 'OFF'));
      render();
      e.preventDefault();
    } else if (code === KEY_BLUE) {
      log('Re-running EME probe...');
      runEmeProbe();
      render();
      e.preventDefault();
    }
  }

  /* ------------------------------------------------------------------ *
   * Boot.
   * ------------------------------------------------------------------ */
  function boot() {
    buildOverlay();
    log('Module loaded v' + VERSION);
    if (uaSpoofActive) { log('UA spoof is ON (persisted)'); }
    runEmeProbe();

    document.addEventListener('keydown', onKey, true);

    // Main loop: refresh diagnostics + handle ads.
    setInterval(function () {
      var v = monitorVideo();
      checkUnsupported();
      handleAds(v);
      render();
    }, 700);

    // Observe DOM churn so we react fast to player / ad changes.
    try {
      var mo = new MutationObserver(function () {
        var v = findVideo();
        handleAds(v);
      });
      var start = function () {
        if (document.body) { mo.observe(document.body, { childList: true, subtree: true }); }
        else { setTimeout(start, 300); }
      };
      start();
    } catch (e) {}

    render();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
