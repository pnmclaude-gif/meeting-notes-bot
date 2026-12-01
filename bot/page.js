/* Runs inside the Meet page of the notetaker: names on screen, live captions, and "is anyone still here?". */
(function () {
  if (window.__mom) return;
  var caps = [], capMap = new WeakMap();
  function leafTexts(el) {
    var out = [], w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (w.nextNode()) { var t = w.currentNode.nodeValue.replace(/\s+/g, ' ').trim(); if (t) { var p = w.currentNode.parentElement; if (out.length && out[out.length - 1].el === p) out[out.length - 1].t += ' ' + t; else out.push({ el: p, t: t }); } }
    return out;
  }
  function looksName(t) { return t && t.length <= 40 && t.length >= 2 && !/[0-9:@?!]/.test(t) && t.split(' ').length <= 5 && !/^(you|presentation|meeting host|more options|mute|unmute)$/i.test(t); }
  function names(self) {
    var seen = {}, out = [];
    var add = function (n) { n = String(n || '').replace(/\((you|presenting|host)\)/ig, '').trim(); var k = n.toLowerCase(); if (looksName(n) && !seen[k] && n !== self) { seen[k] = 1; out.push(n); } };
    document.querySelectorAll('[data-participant-id]').forEach(function (tile) { var l = leafTexts(tile).map(function (x) { return x.t; }).filter(looksName); if (l.length) add(l[0]); });
    document.querySelectorAll('[role="listitem"][aria-label]').forEach(function (e) { add(e.getAttribute('aria-label')); });
    return out.slice(0, 80);
  }
  function capRegion() { return document.querySelector('[role="region"][aria-label*="aption" i]') || document.querySelector('div[jsname="dsyhDe"]'); }
  function readCaptions() {
    var r = capRegion(); if (!r) return;
    var blocks = [], seen = new Set();
    r.querySelectorAll('img').forEach(function (img) { var b = img.parentElement; while (b && b !== r && leafTexts(b).length < 2) b = b.parentElement; if (b && b !== r && !seen.has(b)) { seen.add(b); blocks.push(b); } });
    if (!blocks.length) Array.prototype.forEach.call(r.children, function (c) { if (leafTexts(c).length >= 2) blocks.push(c); });
    blocks.forEach(function (b) {
      var l = leafTexts(b); if (l.length < 2) return;
      var who = l[0].t, text = l.slice(1).map(function (x) { return x.t; }).join(' ').trim(); if (!looksName(who) || !text) return;
      var c = capMap.get(b); if (!c) { c = { t: Date.now(), who: who, text: text }; capMap.set(b, c); caps.push(c); if (caps.length > 4000) caps.splice(0, 500); } else { c.text = text; c.who = who; }
    });
  }
  setInterval(readCaptions, 1000);
  function capLines(start, end) {
    readCaptions();
    var mm = function (s) { s = Math.max(0, Math.round(s)); return ('0' + Math.floor(s / 60)).slice(-2) + ':' + ('0' + s % 60).slice(-2); };
    return caps.filter(function (c) { return c.t >= start && c.t < end; }).map(function (c) { return mm((c.t - start) / 1000) + ' ' + c.who + ': ' + c.text.slice(0, 400); }).join('\n').slice(0, 30000);
  }
  function btn(re) { return Array.prototype.find.call(document.querySelectorAll('button,[role="button"],a,[role="link"]'), function (b) { if (!b.offsetParent && b.getClientRects().length === 0) return false; var t = (b.getAttribute('aria-label') || '') + ' ' + (b.innerText || ''); return re.test(t) && !b.disabled; }); }
  function state() {
    var txt = document.body ? document.body.innerText : '';
    if (/you can.t join this (video )?call|denied your request|your request to join was denied|you have been removed|you.ve been removed|the call has ended|this meeting has ended|you left the meeting|return to home screen/i.test(txt)) return 'out';
    var inCall = !!btn(/leave call/i);
    if (!inCall) return /asking to be let in|please wait until a meeting host|someone will let you in|waiting for the host/i.test(txt) ? 'lobby' : 'other';
    var tiles = document.querySelectorAll('[data-participant-id]').length;
    if (/you.re the only one here|no one else is here/i.test(txt) || tiles === 1) return 'alone';
    return 'call';
  }
  window.__mom = { names: names, capLines: capLines, state: state, click: function (src) { var b = btn(new RegExp(src, 'i')); if (b) { b.click(); return true; } return false; },
    captionsOn: function () { if (capRegion()) return true; var b = btn(/turn on captions/i); if (b) { b.click(); return true; } return false; } };
  window.addEventListener('message', function (ev) { var d = ev.data; if (ev.source === window && d && d.__momNotes === 'page' && window.momOut) window.momOut(d); });
})();
