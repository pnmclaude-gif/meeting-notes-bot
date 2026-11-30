/*
 * Meeting Notes for Google Meet - audio capture (runs inside the Meet page).
 *
 * Google Meet plays every remote participant through WebRTC and takes your microphone with getUserMedia.
 * This file watches both (it does not change or block them), mixes them into one audio stream and records it
 * in parts. It sends nothing anywhere by itself: the parts go to the extension (content.js), which decides
 * whether they are uploaded to the company's Meeting Notes web app.
 */
(function () {
  if (window.__momNotes) return; window.__momNotes = 1;
  var TAG = '__momNotes';
  var post = function (o) { o[TAG] = 'page'; try { window.postMessage(o, location.origin); } catch (e) { } };

  var remote = [], local = [], pcs = [];
  var ctx = null, dest = null, micMix = null, analyser = null, buf = null, srcs = new Map(), keep = [];

  /* ---------------- watch WebRTC (remote voices) and getUserMedia (own microphone) ---------------- */
  function addRemote(t) { if (!t || t.kind !== 'audio' || remote.indexOf(t) >= 0) return; remote.push(t); t.addEventListener('ended', function () { drop(t); }); if (ctx) wire(t, false); }
  function addLocal(t) { if (!t || t.kind !== 'audio' || local.indexOf(t) >= 0) return; local.push(t); t.addEventListener('ended', function () { drop(t); }); if (ctx) wire(t, true); }
  function drop(t) { var s = srcs.get(t); if (s) { try { s.disconnect(); } catch (e) { } srcs.delete(t); } remote = remote.filter(function (x) { return x !== t; }); local = local.filter(function (x) { return x !== t; }); }

  var NativePC = window.RTCPeerConnection;
  if (NativePC) {
    var state = function () { var n = 0; pcs.forEach(function (p) { if (p.connectionState === 'connected' || p.iceConnectionState === 'connected' || p.iceConnectionState === 'completed') n++; }); post({ type: 'pc', connected: n }); };
    var Wrapped = function () {
      var pc = Reflect.construct(NativePC, arguments, new.target || Wrapped);
      try {
        pcs.push(pc);
        pc.addEventListener('track', function (ev) { addRemote(ev.track); });
        pc.addEventListener('connectionstatechange', function () { if (pc.connectionState === 'closed' || pc.connectionState === 'failed') pcs = pcs.filter(function (p) { return p !== pc; }); state(); });
        pc.addEventListener('iceconnectionstatechange', state);
      } catch (e) { }
      return pc;
    };
    setInterval(function () { pcs = pcs.filter(function (p) { return p.connectionState !== 'closed' && p.signalingState !== 'closed'; }); state(); }, 2000);      // close() fires no event
    Wrapped.prototype = NativePC.prototype;
    Object.setPrototypeOf(Wrapped, NativePC);
    try { Object.defineProperty(Wrapped, 'name', { value: 'RTCPeerConnection' }); } catch (e) { }
    window.RTCPeerConnection = Wrapped;
    if (window.webkitRTCPeerConnection) window.webkitRTCPeerConnection = Wrapped;
  }
  var md = navigator.mediaDevices;
  if (md && md.getUserMedia) {
    var gum = md.getUserMedia.bind(md);
    md.getUserMedia = function (c) { return gum(c).then(function (s) { try { s.getAudioTracks().forEach(addLocal); } catch (e) { } return s; }); };
  }

  /* ---------------- mixing ---------------- */
  function wire(t, isLocal) {
    if (srcs.has(t) || t.readyState === 'ended') return;
    try {
      var ms = new MediaStream([t]);
      if (!isLocal) { var a = new Audio(); a.muted = true; a.srcObject = ms; a.play().catch(function () { }); keep.push(a); if (keep.length > 60) keep.shift(); }      // Chrome only feeds remote WebRTC audio into Web Audio while an element plays it
      var s = ctx.createMediaStreamSource(ms);
      s.connect(dest); if (isLocal) s.connect(micMix);
      srcs.set(t, s);
    } catch (e) { post({ type: 'log', msg: 'wire: ' + e }); }
  }
  function ensureCtx() {
    if (ctx) { if (ctx.state === 'suspended') ctx.resume().catch(function () { }); return; }
    ctx = new AudioContext(); dest = ctx.createMediaStreamDestination();
    micMix = ctx.createGain(); analyser = ctx.createAnalyser(); analyser.fftSize = 1024; buf = new Float32Array(analyser.fftSize); micMix.connect(analyser);
    remote.forEach(function (t) { wire(t, false); }); local.forEach(function (t) { wire(t, true); });
    if (ctx.state === 'suspended') ctx.resume().catch(function () { });
    ['pointerdown', 'keydown'].forEach(function (ev) { window.addEventListener(ev, function () { if (ctx && ctx.state === 'suspended') ctx.resume().catch(function () { }); }, true); });
  }

  /* ---------------- own-microphone activity (who is speaking: you or someone else) ---------------- */
  var micOn = false, micFrom = 0, ranges = [], partStart = 0, micTimer = null;
  function micTick() {
    if (!analyser || !partStart) return;
    var live = local.some(function (t) { return t.readyState === 'live' && t.enabled && !t.muted; }), loud = false;
    if (live) { analyser.getFloatTimeDomainData(buf); var s = 0; for (var i = 0; i < buf.length; i++) s += buf[i] * buf[i]; loud = Math.sqrt(s / buf.length) > 0.02; }
    var now = (Date.now() - partStart) / 1000;
    if (loud && !micOn) { micOn = true; micFrom = now; }
    if (!loud && micOn) { micOn = false; addRange(micFrom, now); }
  }
  function addRange(a, b) { var last = ranges[ranges.length - 1]; if (last && a - last[1] < 1.5) last[1] = b; else ranges.push([a, b]); }
  function takeRanges(end) {
    if (micOn) addRange(micFrom, end);
    var out = ranges.filter(function (r) { return r[1] - r[0] >= 0.6; }).map(function (r) { return [Math.round(r[0] * 10) / 10, Math.round(r[1] * 10) / 10]; });
    ranges = []; micOn = false; return out;
  }

  /* ---------------- recording in parts ---------------- */
  var rec = null, partNo = 0, seq = 0, partSec = 600, rotateTimer = null, running = false;
  function mime() { return MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm'; }
  function startPart() {
    var r = new MediaRecorder(dest.stream, { mimeType: mime(), audioBitsPerSecond: 24000 }), no = ++partNo, st = Date.now(), n = 0;
    r.ondataavailable = function (e) {
      if (!e.data || !e.data.size) return;
      var my = n++, fr = new FileReader();
      fr.onload = function () { post({ type: 'chunk', part: no, seq: my, b64: String(fr.result).split(',')[1] || '' }); };
      fr.readAsDataURL(e.data);
    };
    r.onstop = function () { var end = Date.now(); setTimeout(function () { post({ type: 'partEnd', part: no, start: st, end: end, chunks: n, mic: r.__mic || [] }); }, 400); };
    partStart = st; seq = 0; r.start(10000); rec = r;
    post({ type: 'partStart', part: no, start: st });
    clearTimeout(rotateTimer); rotateTimer = setTimeout(rotate, partSec * 1000);
  }
  function stopPart() { if (!rec) return; var r = rec; rec = null; r.__mic = takeRanges((Date.now() - partStart) / 1000); try { r.stop(); } catch (e) { } }
  function rotate() { if (!running) return; stopPart(); startPart(); }
  function start(sec) {
    if (running) return; ensureCtx(); partSec = Math.max(5, Math.min(900, Number(sec) || 600)); running = true;
    startPart(); clearInterval(micTimer); micTimer = setInterval(micTick, 250);
  }
  function stop() { running = false; clearTimeout(rotateTimer); clearInterval(micTimer); stopPart(); }

  window.addEventListener('message', function (ev) {
    var d = ev.data; if (ev.source !== window || !d || d[TAG] !== 'ext') return;
    if (d.type === 'start') start(d.part_sec);
    else if (d.type === 'stop') stop();
    else if (d.type === 'status') post({ type: 'status', running: running, remote: remote.length, local: local.length, ctx: ctx ? ctx.state : 'none' });
  });
  window.addEventListener('pagehide', function () { if (running) stop(); });
})();
