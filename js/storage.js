/*
 * 本地棋谱存储 —— 围棋助手（localStorage）
 * 对外 window.Ku = { list, get, save, remove, rename, nextId, importSgf, exportSgf, seedExamples }
 * kifu: { id, name, size, komi, rules, result, sgf, moves, setup, created, updated }
 */
(function () {
  'use strict';
  var KEY = 'wz_kifu_v1';

  function read() {
    try { return JSON.parse(localStorage.getItem(KEY) || '[]'); }
    catch (e) { return []; }
  }
  function write(arr) { localStorage.setItem(KEY, JSON.stringify(arr)); }

  function list() {
    return read().map(function (k) {
      return { id: k.id, name: k.name, size: k.size, result: k.result, updated: k.updated, moves: (k.moves || []).length };
    }).sort(function (a, b) { return (b.updated || 0) - (a.updated || 0); });
  }
  function get(id) {
    var arr = read();
    for (var i = 0; i < arr.length; i++) if (arr[i].id === id) return arr[i];
    return null;
  }
  function raw() { return read(); }
  function nextId() { return 'k' + Date.now().toString(36) + Math.floor(Math.random() * 1000).toString(36); }

  function save(kifu) {
    var arr = read(), now = Date.now(), found = false;
    kifu.updated = now;
    if (!kifu.created) kifu.created = now;
    for (var i = 0; i < arr.length; i++) {
      if (arr[i].id === kifu.id) { arr[i] = kifu; found = true; break; }
    }
    if (!found) arr.push(kifu);
    write(arr);
    return kifu;
  }
  function remove(id) { write(read().filter(function (k) { return k.id !== id; })); }
  function rename(id, name) {
    var arr = read();
    for (var i = 0; i < arr.length; i++) if (arr[i].id === id) { arr[i].name = name; arr[i].updated = Date.now(); }
    write(arr);
  }

  function fromGame(game, name) {
    return {
      id: nextId(), name: name || ('新棋谱 ' + new Date().toLocaleString('zh-CN')),
      size: game.size || 19, komi: game.komi, rules: game.rules, result: game.result || '',
      black: game.black || '', white: game.white || '',
      moves: game.moves || [], setup: game.setup || [], comments: game.comments || {},
      sgf: window.SGF.stringify(game), created: 0, updated: 0
    };
  }

  function importSgf(text, name) {
    var game = window.SGF.parse(text);
    var kifu = fromGame(game, name);
    kifu.sgf = text; // 保留原始
    return save(kifu);
  }

  function exportSgf(id) {
    var k = get(id);
    return k ? k.sgf : '';
  }

  function seedExamples() {
    var arr = read();
    var examples = window.SGF.examples;
    var added = 0;
    examples.forEach(function (ex) {
      var exists = arr.some(function (k) { return k.name === ex.name; });
      if (exists) return;
      var game = window.SGF.parse(ex.sgf);
      var k = fromGame(game, ex.name);
      k.sgf = ex.sgf;
      arr.push(k);
      added++;
    });
    write(arr);
    return added;
  }

  window.Ku = {
    list: list, get: get, raw: raw, save: save, remove: remove, rename: rename,
    nextId: nextId, fromGame: fromGame, importSgf: importSgf, exportSgf: exportSgf,
    seedExamples: seedExamples
  };
})();
