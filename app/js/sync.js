/* Sincronização entre aparelhos (TV, celular...). ES5: roda no webOS e no Android.
   Guarda uma cópia do estado do perfil num servidor simples (Cloudflare Worker, veja worker/ e docs/sincronizacao.md)
   e funde com a cópia local: o item mais recente vence. Itens apagados viram "lápides" (tomb / favmeta) para
   não voltarem de outro aparelho. O que sincroniza: continuar assistindo (resume/cont), favoritos, histórico e
   o último episódio de cada série. Login do servidor IPTV NÃO sincroniza. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) { module.exports = factory(); }
  else { root.Sync = factory(); }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var Sy = {};

  /* Se quiser não digitar o endereço em cada aparelho, preencha aqui (já preenchido com o servidor do dono do app). */
  Sy.DEFAULT_URL = 'https://master-sync.rodrigotrindade92.workers.dev';
  Sy.transport = null;   // só para testes: function (method, url, body) -> Promise({status, text})

  var DAY = 86400000;
  var LIMITS = { resume: 300, cont: 30, hist: 40, tomb: 300, seen: 500 };

  /* ---------- código e endereço ---------- */

  var ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // sem 0, O, 1, I (não confunde na TV)

  Sy.newCode = function () {
    var b = [], out = '', i, g = null;
    try { g = typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : null); } catch (e) { g = null; }
    if (g && g.crypto && g.crypto.getRandomValues && typeof Uint8Array !== 'undefined') {
      b = g.crypto.getRandomValues(new Uint8Array(16));
    } else {
      for (i = 0; i < 16; i++) { b[i] = Math.floor(Math.random() * 256); }
    }
    for (i = 0; i < 16; i++) { out += ALPHA.charAt(b[i] % ALPHA.length); }
    return out;
  };

  Sy.normCode = function (s) { return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); };
  Sy.validCode = function (s) { var c = Sy.normCode(s); return c.length >= 16 && c.length <= 64; };
  Sy.fmtCode = function (s) { return Sy.normCode(s).replace(/(.{4})(?=.)/g, '$1-'); };

  Sy.normUrl = function (u) {
    u = String(u || '').replace(/\s+/g, '');
    if (!u) { return ''; }
    if (!/^https?:\/\//i.test(u)) { u = 'https://' + u; }
    return u.replace(/[?#].*$/, '').replace(/\/sync\/[^\/]*$/, '').replace(/\/+$/, '');
  };

  /* aceita só o código, ou "endereço#código" (um texto só para parear outro aparelho) */
  Sy.parsePair = function (s) {
    s = String(s || '').replace(/^\s+|\s+$/g, '');
    var i = s.lastIndexOf('#');
    if (i >= 0) { return { url: Sy.normUrl(s.slice(0, i)), code: Sy.normCode(s.slice(i + 1)) }; }
    return { url: '', code: Sy.normCode(s) };
  };

  Sy.pairString = function (url, code) {
    var u = Sy.normUrl(url), c = Sy.fmtCode(code);
    if (!u || u === Sy.normUrl(Sy.DEFAULT_URL)) { return c; }
    return u.replace(/^https:\/\//i, '') + '#' + c;
  };

  /* ---------- fusão (função pura) ---------- */

  function keys(o) { return Object.keys(o || {}); }
  function atOf(x) { return (x && x.at) || 0; }

  function mergeAt(a, b) {   // mapa de itens com .at: o mais novo de cada chave (empate: o primeiro)
    var out = {}, seen = {};
    keys(a).concat(keys(b)).forEach(function (k) {
      if (seen[k]) { return; }
      seen[k] = 1;
      var x = a && a[k], y = b && b[k];
      out[k] = x && y ? (atOf(y) > atOf(x) ? y : x) : (x || y);
    });
    return out;
  }

  function newest(map, max) {   // mantém só os `max` mais recentes
    var ks = keys(map);
    if (ks.length <= max) { return; }
    ks.sort(function (p, q) { return atOf(map[q]) - atOf(map[p]); });
    ks.slice(max).forEach(function (k) { delete map[k]; });
  }

  Sy.merge = function (a, b, now) {
    a = a || {}; b = b || {};
    now = now || Date.now();
    var k, out = { v: 1 };

    // lápides de "terminou de assistir"/"limpou o histórico": vale o instante mais novo
    var tomb = {};
    keys(a.tomb).concat(keys(b.tomb)).forEach(function (key) {
      var t = Math.max((a.tomb && a.tomb[key]) || 0, (b.tomb && b.tomb[key]) || 0);
      if (t > now - 60 * DAY) { tomb[key] = { at: t }; }
    });
    newest(tomb, LIMITS.tomb);
    out.tomb = {};
    keys(tomb).forEach(function (key) { out.tomb[key] = tomb[key].at; });

    var resume = mergeAt(a.resume, b.resume), cont = mergeAt(a.cont, b.cont);
    keys(resume).forEach(function (key) { if (out.tomb[key] && out.tomb[key] >= atOf(resume[key])) { delete resume[key]; } });
    keys(cont).forEach(function (key) { if (out.tomb[key] && out.tomb[key] >= atOf(cont[key])) { delete cont[key]; } });
    // um card por série: só o episódio mais recente
    var bySeries = {};
    keys(cont).forEach(function (key) {
      var o = cont[key];
      if (!o || o.kind !== 'ep' || !o.item) { return; }
      var sk = o.item.type + ':' + o.item.id, cur = bySeries[sk];
      if (!cur) { bySeries[sk] = key; }
      else if (atOf(o) > atOf(cont[cur])) { delete cont[cur]; bySeries[sk] = key; }
      else { delete cont[key]; }
    });
    newest(resume, LIMITS.resume);
    newest(cont, LIMITS.cont);
    out.resume = resume;
    out.cont = cont;

    // favoritos: cada item tem o instante em que foi marcado/desmarcado (favmeta); sem registro = antigo (1)
    var fa = a.fav || {}, fb = b.fav || {}, ma = a.favmeta || {}, mb = b.favmeta || {};
    var fav = {}, favmeta = {}, seen = {};
    keys(fa).concat(keys(fb), keys(ma), keys(mb)).forEach(function (key) {
      if (seen[key]) { return; }
      seen[key] = 1;
      var ta = ma[key] ? atOf(ma[key]) : (fa[key] ? 1 : 0), tb = mb[key] ? atOf(mb[key]) : (fb[key] ? 1 : 0);
      var da = ma[key] ? !!ma[key].del : !fa[key], db = mb[key] ? !!mb[key].del : !fb[key];
      var t, del;
      if (ta > tb) { t = ta; del = da; }
      else if (tb > ta) { t = tb; del = db; }
      else { t = ta; del = da && db; }
      if (del) {
        if (t > now - 90 * DAY) { favmeta[key] = { at: t, del: true }; }
      } else {
        favmeta[key] = { at: t };
        fav[key] = fa[key] || fb[key];
      }
    });
    out.fav = fav;
    out.favmeta = favmeta;

    // histórico (base das recomendações) e último episódio de cada série
    var hist = {}, hl = [];
    (a.hist || []).concat(b.hist || []).forEach(function (x) {
      if (!x) { return; }
      var key = x.type + ':' + x.id;
      if (!hist[key] || atOf(x) > atOf(hist[key])) { hist[key] = x; }
    });
    keys(hist).forEach(function (key) { hl.push(hist[key]); });
    hl.sort(function (p, q) { return atOf(q) - atOf(p); });
    out.hist = hl.slice(0, LIMITS.hist);
    out.last = mergeAt(a.last, b.last);

    // títulos que o perfil já terminou de assistir (não voltam nas recomendações): vale o instante mais novo
    var sn = {};
    keys(a.seen).concat(keys(b.seen)).forEach(function (key) { sn[key] = { at: Math.max((a.seen && a.seen[key]) || 0, (b.seen && b.seen[key]) || 0) }; });
    newest(sn, LIMITS.seen);
    out.seen = {};
    keys(sn).forEach(function (key) { out.seen[key] = sn[key].at; });

    // nome/cor/avatar do perfil: a edição mais recente vence
    var pa = a.prof, pb = b.prof;
    if (pa && pb) { out.prof = atOf(pb) > atOf(pa) ? pb : pa; } else if (pa || pb) { out.prof = pa || pb; }
    return out;
  };

  function canon(v) {
    if (Array.isArray(v)) { return '[' + v.map(canon).join(',') + ']'; }
    if (v && typeof v === 'object') {
      return '{' + Object.keys(v).sort().map(function (k) { return JSON.stringify(k) + ':' + canon(v[k]); }).join(',') + '}';
    }
    return JSON.stringify(v);
  }
  Sy.same = function (a, b) { return canon(a) === canon(b); };

  function pick(x) {
    x = x || {};
    var o = { v: 1, resume: x.resume || {}, cont: x.cont || {}, tomb: x.tomb || {}, fav: x.fav || {}, favmeta: x.favmeta || {}, hist: x.hist || [], last: x.last || {}, seen: x.seen || {} };
    if (x.prof) { o.prof = x.prof; }
    return o;
  }

  /* ---------- rede ---------- */

  function request(method, url, body) {
    if (Sy.transport) { return Sy.transport(method, url, body); }
    return new Promise(function (resolve, reject) {
      var x = new XMLHttpRequest();
      x.open(method, url, true);
      x.timeout = 20000;
      if (body !== undefined) { x.setRequestHeader('Content-Type', 'text/plain;charset=UTF-8'); }   // sem pré-validação CORS
      x.onload = function () { resolve({ status: x.status, text: x.responseText }); };
      x.onerror = function () { reject(new Error('Sem conexão com o servidor de sincronização')); };
      x.ontimeout = function () { reject(new Error('Tempo esgotado')); };
      x.send(body);
    });
  }

  function runOnce(o) {
    var url = Sy.normUrl(o.url) + '/sync/' + Sy.normCode(o.code);
    return request('GET', url).then(function (r) {
      var remote = null;
      if (r.status === 200) {
        try { remote = JSON.parse(r.text); } catch (e) { throw new Error('Resposta inválida do servidor'); }
        if (!remote || typeof remote !== 'object') { remote = null; }
      } else if (r.status !== 404) {
        throw new Error('Servidor respondeu ' + r.status);
      }
      var local = pick(o.local());
      var merged = Sy.merge(local, remote || {}, o.now);
      var pulled = !Sy.same(merged, local);
      if (pulled) { o.apply(merged); }
      var pushed = !remote || !Sy.same(merged, Sy.merge(remote, {}, o.now));
      if (!pushed) { return { pulled: pulled, pushed: false }; }
      return request('POST', url, JSON.stringify(merged)).then(function (w) {
        if (w.status < 200 || w.status >= 300) { throw new Error('Servidor recusou a gravação (' + w.status + ')'); }
        return { pulled: pulled, pushed: true };
      });
    });
  }

  /* só lê a cópia que está no servidor (null = não existe esse código) */
  Sy.peek = function (url, code) {
    return request('GET', Sy.normUrl(url) + '/sync/' + Sy.normCode(code)).then(function (r) {
      if (r.status === 404) { return null; }
      if (r.status !== 200) { throw new Error('Servidor respondeu ' + r.status); }
      try { var j = JSON.parse(r.text); return j && typeof j === 'object' ? j : null; } catch (e) { throw new Error('Resposta inválida do servidor'); }
    });
  };

  /* o: { url, code, local: function () -> estado, apply: function (estado), now? }  (uma execução por vez) */
  var chain = Promise.resolve();
  Sy.run = function (o) {
    var p = chain.then(function () { return runOnce(o); });
    chain = p.then(function () {}, function () {});
    return p;
  };

  /* ---------- login da TV pelo celular ----------
     A TV mostra um código aleatório (o segredo). O celular grava o login nele; a TV lê, apaga e entra. */
  function pairUrl(url, code) { return Sy.normUrl(url) + '/sync/' + Sy.normCode(code); }
  /* login (opcional) e/ou chave do TMDB (opcional) enviados a um código de 16 caracteres que o outro aparelho está mostrando */
  Sy.pairSend = function (url, code, login, tmdb) {
    var body = { v: 1, at: Date.now() };
    if (login) { body.login = { server: login.server, user: login.user, pass: login.pass }; }
    if (tmdb) { body.tmdb = String(tmdb); }
    return request('POST', pairUrl(url, code), JSON.stringify(body)).then(function (w) {
      if (w.status < 200 || w.status >= 300) { throw new Error('Servidor recusou (' + w.status + ')'); }
      return true;
    });
  };
  Sy.pairPoll = function (url, code) {   // -> Promise({ server, user, pass, tmdb } | null); server ausente = só a chave do TMDB
    return request('GET', pairUrl(url, code)).then(function (r) {
      if (r.status !== 200) { return null; }
      var j; try { j = JSON.parse(r.text); } catch (e) { return null; }
      var l = j && j.login, out = {}, any = false;
      if (l && l.server && l.user && l.pass) { out.server = String(l.server); out.user = String(l.user); out.pass = String(l.pass); any = true; }
      if (j && typeof j.tmdb === 'string' && /^[\w.-]{20,400}$/.test(j.tmdb)) { out.tmdb = j.tmdb; any = true; }
      return any ? out : null;
    });
  };
  Sy.pairWipe = function (url, code) { return request('POST', pairUrl(url, code), '{}').then(function () { return true; }, function () { return false; }); };

  return Sy;
});
