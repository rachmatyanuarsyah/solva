/**
 * Bingkai Pixel Meta dan TikTok (kontrak R1a `17` §4.1, §9 #17) [K].
 *
 * Kedua Pixel selalu melaporkan alamat halaman lengkap dengan query dan menulis cookie tingkat domain
 * (diuji dengan skrip aslinya, 2026-12-29). Di bingkai `sandbox` tanpa `allow-same-origin`, alamat yang
 * terbaca hanya `/privasi/tag`, cookie dan penyimpanan toko tidak terjangkau, dan isi halaman toko
 * (form checkout) tidak dapat dibaca. Penyimpanan tiruan di memori diperlukan TikTok.
 */
const SCRIPT = `(function () {
  var jar = '';
  try {
    Object.defineProperty(document, 'cookie', {
      configurable: true,
      get: function () { return jar; },
      set: function (v) {
        var pair = String(v).split(';')[0];
        var key = pair.split('=')[0];
        jar = jar.split('; ').filter(function (x) { return x && x.split('=')[0] !== key; }).concat([pair]).join('; ');
      }
    });
  } catch (e) {}
  ['localStorage', 'sessionStorage'].forEach(function (name) {
    var data = {};
    try {
      Object.defineProperty(window, name, {
        configurable: true,
        value: {
          getItem: function (k) { return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null; },
          setItem: function (k, v) { data[k] = String(v); },
          removeItem: function (k) { delete data[k]; },
          clear: function () { data = {}; },
          key: function () { return null; },
          length: 0
        }
      });
    } catch (e) {}
  });

  function script(src) {
    var s = document.createElement('script');
    s.async = true;
    s.src = src;
    document.head.appendChild(s);
  }

  function meta(id) {
    var n = window.fbq = function () {
      if (n.callMethod) n.callMethod.apply(n, arguments); else n.queue.push(arguments);
    };
    window._fbq = n; n.push = n; n.loaded = true; n.version = '2.0'; n.queue = [];
    n.disablePushState = true;
    n('set', 'autoConfig', false, id);
    n('init', id);
    script('https://connect.facebook.net/en_US/fbevents.js');
    return function (e) { n('track', e.name, e.params, { eventID: e.id }); };
  }

  function tiktok(id) {
    window.TiktokAnalyticsObject = 'ttq';
    var q = window.ttq = [];
    q.methods = ['page', 'track', 'identify', 'instances', 'debug', 'on', 'off', 'once', 'ready', 'alias', 'group', 'enableCookie', 'disableCookie'];
    q.setAndDefer = function (t, m) { t[m] = function () { t.push([m].concat([].slice.call(arguments))); }; };
    q.methods.forEach(function (m) { q.setAndDefer(q, m); });
    q.instance = function (t) {
      var e = q._i[t] || [];
      q.methods.forEach(function (m) { q.setAndDefer(e, m); });
      return e;
    };
    var url = 'https://analytics.tiktok.com/i18n/pixel/events.js';
    q._i = {}; q._i[id] = []; q._i[id]._u = url;
    q._t = {}; q._t[id] = +new Date();
    q._o = {}; q._o[id] = {};
    script(url + '?sdkid=' + encodeURIComponent(id) + '&lib=ttq');
    return function (e) { q.track(e.name, e.params, { event_id: e.id }); };
  }

  var send = null;
  addEventListener('message', function (m) {
    if (m.source !== parent || !m.data) return;
    var d = m.data;
    if (send === null && d.init) {
      if (d.init === 'META' && /^[0-9]{5,20}$/.test(d.id)) send = meta(d.id);
      else if (d.init === 'TIKTOK' && /^[A-Z0-9]{10,40}$/.test(d.id)) send = tiktok(d.id);
    } else if (send !== null && d.event) {
      send(d.event);
    }
  });
  parent.postMessage({ solvaTag: 'ready' }, '*');
})();`;

export const TAG_FRAME_HTML = `<!doctype html><html lang="id"><head><meta charset="utf-8"><title>Tag</title><script>${SCRIPT}</script></head><body></body></html>`;

export const TAG_FRAME_CSP = [
  'sandbox allow-scripts',
  "default-src 'none'",
  "script-src 'unsafe-inline' https://connect.facebook.net https://*.tiktok.com",
  'connect-src https://*.facebook.com https://connect.facebook.net https://*.tiktok.com',
  'img-src https://*.facebook.com https://*.tiktok.com',
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join('; ');
