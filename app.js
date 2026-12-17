/* 勉強記録アプリ（LIFF + PWA）
 * データは Apps Script（API_URL）経由でスプレッドシートに保存する。
 * 記録はまず端末に保存し、送信できたら消す（電波が悪くても記録が消えない）。 */
(function () {
  'use strict';

  const CFG = window.APP_CONFIG || {};
  const LS = {
    session: 'sr.session',
    cache: 'sr.cache',
    pending: 'sr.pending',
    timer: 'sr.timer',
    lastMaterial: 'sr.lastMaterial'
  };
  const PALETTE = ['#16a37f', '#4f46e5', '#d9a441', '#9b4dde', '#e5486b', '#0e9aa7', '#7c8a2e'];
  const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];

  let data = { attributes: [], materials: [], records: [] };
  let showArchived = false;
  let historyDays = 30;
  let tick = null;
  let recordContext = null; // 'manual' | 'timer'

  const $ = (id) => document.getElementById(id);
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* 保存できない環境 */ } },
    del(k) { try { localStorage.removeItem(k); } catch (e) { /* noop */ } }
  };

  /* ================= 小道具 ================= */

  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function ymd(d) {
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }
  function parseYmd(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
    return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
  }
  function addDays(d, n) { return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n); }
  function mondayOf(d) { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); return addDays(x, -((x.getDay() + 6) % 7)); }
  function fmtShort(min) { // 9h33m 形式
    min = Math.round(min || 0);
    const h = Math.floor(min / 60), m = min % 60;
    if (!h) return m + 'm';
    return h + 'h' + (m ? String(m).padStart(2, '0') + 'm' : '');
  }
  function fmtClock(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return h + ':' + String(m).padStart(2, '0') + ':' + String(sec).padStart(2, '0');
  }
  function fmtDateJa(s) {
    const d = parseYmd(s);
    if (!d) return s;
    return (d.getMonth() + 1) + '/' + d.getDate() + '(' + WEEKDAYS[d.getDay()] + ')';
  }
  function fmtDateSlash(s) {
    const d = parseYmd(s);
    return d ? d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate() : '';
  }
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { t.hidden = true; }, 2400);
  }
  function vibrate(p) { try { navigator.vibrate && navigator.vibrate(p); } catch (e) { /* noop */ } }

  /* ================= API ================= */

  async function api(action, payload) {
    if (!CFG.API_URL) throw new Error('API_URL が設定されていません（config.js）');
    const body = Object.assign({ action: action, session: store.get(LS.session, null) }, payload || {});
    const res = await fetch(CFG.API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // 事前確認（CORS）を発生させないため
      body: JSON.stringify(body),
      redirect: 'follow'
    });
    const json = await res.json();
    if (!json.ok && json.error === 'unauthorized') {
      store.del(LS.session);
      showLogin('ログインの有効期限が切れました。もう一度ログインしてください。');
      throw new Error('unauthorized');
    }
    if (!json.ok) throw new Error(json.error || 'error');
    if (json.data) applyServerData(json.data);
    return json;
  }

  function applyServerData(d) {
    data = { attributes: d.attributes || [], materials: d.materials || [], records: d.records || [] };
    store.set(LS.cache, data);
    // サーバーに届いた記録は「未送信」から外す
    const ids = new Set(data.records.map((r) => r.id));
    const pending = store.get(LS.pending, []).filter((r) => !ids.has(r.id));
    store.set(LS.pending, pending);
    render();
  }

  let syncing = false;
  async function sync() {
    if (syncing) return;
    syncing = true;
    try {
      const pending = store.get(LS.pending, []);
      if (pending.length) await api('addRecords', { records: pending });
      else await api('load');
    } catch (e) {
      if (e.message !== 'unauthorized') console.warn(e);
    } finally {
      syncing = false;
      renderSyncBadge();
    }
  }

  /* ================= ログイン ================= */

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src; s.onload = resolve; s.onerror = reject;
      document.head.appendChild(s);
    });
  }

  async function initLiff() {
    if (!CFG.LIFF_ID) return null;
    if (!window.liff) await loadScript('https://static.line-scdn.net/liff/edge/2/sdk.js');
    await window.liff.init({ liffId: CFG.LIFF_ID });
    return window.liff;
  }

  async function loginWithLiff(liff) {
    const idToken = liff.getIDToken();
    if (!idToken) throw new Error('no id token');
    const res = await fetch(CFG.API_URL, {
      method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action: 'liffLogin', idToken: idToken })
    }).then((r) => r.json());
    if (!res.ok) throw new Error(res.error === 'forbidden' ? 'このLINEアカウントでは使えません' : 'ログインに失敗しました');
    store.set(LS.session, res.session);
  }

  function showLogin(msg) {
    $('boot').hidden = true;
    $('app').hidden = true;
    $('login').hidden = false;
    $('btn-line-login').hidden = !CFG.LIFF_ID;
    const err = $('login-error');
    err.hidden = !msg;
    err.textContent = msg || '';
  }

  function showApp() {
    $('boot').hidden = true;
    $('login').hidden = true;
    $('app').hidden = false;
  }

  async function boot() {
    data = store.get(LS.cache, data);
    if (store.get(LS.session, null)) {
      showApp();
      render();
      restoreTimer();
      sync();
      return;
    }
    // LINE の中で開いた、または LINE ログインから戻ってきた場合は自動でログイン
    try {
      const liff = await initLiff();
      if (liff && (liff.isInClient() || liff.isLoggedIn())) {
        await loginWithLiff(liff);
        showApp();
        render();
        restoreTimer();
        await sync();
        return;
      }
    } catch (e) {
      console.warn(e);
      showLogin(e.message && !/id token/.test(e.message) ? e.message : '');
      return;
    }
    showLogin();
  }

  $('btn-line-login').addEventListener('click', async () => {
    try {
      const liff = await initLiff();
      if (!liff) return;
      if (!liff.isLoggedIn()) liff.login({ redirectUri: location.href.split('#')[0] });
      else { await loginWithLiff(liff); location.reload(); }
    } catch (e) {
      showLogin('LINEログインを開始できませんでした。連携コードをお試しください。');
    }
  });

  $('pair-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const code = $('pair-code').value.trim();
    if (!/^\d{6}$/.test(code)) { showLogin('6桁の数字を入れてください'); return; }
    try {
      const res = await fetch(CFG.API_URL, {
        method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ action: 'pair', code: code })
      }).then((r) => r.json());
      if (!res.ok) { showLogin('コードが正しくないか、有効期限が切れています'); return; }
      store.set(LS.session, res.session);
      showApp();
      render();
      restoreTimer();
      sync();
    } catch (e) {
      showLogin('通信できませんでした。電波の良いところでお試しください。');
    }
  });

  /* ================= 集計 ================= */

  function allRecords() {
    const server = data.records || [];
    const ids = new Set(server.map((r) => r.id));
    const pending = store.get(LS.pending, []).filter((r) => !ids.has(r.id)).map((r) => Object.assign({ _pending: true }, r));
    return server.concat(pending);
  }

  function materialById(id) { return (data.materials || []).find((m) => m.id === id) || null; }

  function subjectColor(subject) {
    const subjects = [];
    (data.materials || []).forEach((m) => { const s = m.subject || ''; if (subjects.indexOf(s) === -1) subjects.push(s); });
    const i = subjects.indexOf(subject || '');
    return PALETTE[(i < 0 ? 0 : i) % PALETTE.length];
  }
  function colorOf(materialId) {
    const m = materialById(materialId);
    return m ? subjectColor(m.subject) : '#c5c8d4';
  }

  function stats() {
    const recs = allRecords();
    const today = ymd(new Date());
    const monday = ymd(mondayOf(new Date()));
    let total = 0, week = 0, day = 0;
    recs.forEach((r) => {
      total += r.minutes;
      if (r.date >= monday) week += r.minutes;
      if (r.date === today) day += r.minutes;
    });
    return { total, week, day, count: recs.length };
  }

  function materialStats() {
    const map = {};
    allRecords().forEach((r) => {
      const k = r.materialId || '';
      map[k] = map[k] || { total: 0, last: '' };
      map[k].total += r.minutes;
      if (r.date > map[k].last) map[k].last = r.date;
    });
    return map;
  }

  /* ================= 描画 ================= */

  function render() {
    renderAttributes();
    renderStats();
    renderMaterials();
    renderTimer();
    renderHistory();
    renderSyncBadge();
  }

  function renderAttributes() {
    const el = $('attr-chips');
    const attrs = data.attributes || [];
    el.innerHTML = attrs.length
      ? attrs.map((a) => '<span class="chip">' + esc(a) + '</span>').join('')
      : '<button class="chip chip-empty" id="btn-attr-empty">＋ 受験先や校種を追加</button>';
    const b = $('btn-attr-empty');
    if (b) b.addEventListener('click', openSettings);
  }

  function renderStats() {
    const s = stats();
    $('stat-total').textContent = fmtShort(s.total);
    $('stat-week').textContent = fmtShort(s.week);
    $('stat-today').textContent = fmtShort(s.day);
    $('stat-count').innerHTML = s.count + '<small>回</small>';
  }

  function renderMaterials() {
    const list = $('material-list');
    const ms = materialStats();
    const mats = (data.materials || []).filter((m) => showArchived || !m.archived);
    const archivedCount = (data.materials || []).filter((m) => m.archived).length;

    if (!mats.length) {
      list.innerHTML = '<div class="empty">まだ教材がありません。<br>「＋ 教材を追加」から登録しましょう。</div>';
    } else {
      list.innerHTML = mats.map((m) => {
        const st = ms[m.id] || { total: 0, last: '' };
        const color = subjectColor(m.subject);
        const hasPages = m.totalPages > 0;
        const pct = hasPages ? Math.min(100, Math.round((m.currentPage || 0) / m.totalPages * 100)) : 0;
        const line1 = [esc(m.subject || '分野未設定'),
          hasPages ? 'p.' + (m.currentPage || 0) + ' / ' + m.totalPages + '（' + pct + '%）' : 'ページ未設定',
          m.targetDate ? '目標：' + esc(m.targetDate) : ''].filter(Boolean).join('　');
        const lines = [line1];
        if (m.memo) lines.push('メモ：' + esc(m.memo));
        if (st.total) lines.push('累計：<b>' + fmtShort(st.total) + '</b>　最終：' + fmtDateSlash(st.last));
        return '<div class="material' + (m.archived ? ' archived' : '') + '">'
          + '<div class="material-main" data-edit="' + esc(m.id) + '">'
          + '<div class="material-name"><span class="dot" style="background:' + color + '"></span>' + esc(m.name)
          + (m.archived ? '<span class="chip">使用終了</span>' : '') + '</div>'
          + '<div class="material-meta">' + lines.join('<br>') + '</div>'
          + (hasPages ? '<div class="progress"><span style="width:' + pct + '%;background:' + color + '"></span></div>' : '')
          + '</div>'
          + (m.archived ? '' : '<button class="material-play" data-play="' + esc(m.id) + '" aria-label="この教材でタイマー開始">'
            + '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M8 5.5v13l11-6.5z"/></svg></button>')
          + '</div>';
      }).join('');
    }
    const t = $('btn-toggle-archived');
    t.hidden = !archivedCount;
    t.textContent = showArchived ? '使い終わった教材を隠す' : '使い終わった教材（' + archivedCount + '件）を表示';

    list.querySelectorAll('[data-edit]').forEach((el) => el.addEventListener('click', () => openMaterial(el.dataset.edit)));
    list.querySelectorAll('[data-play]').forEach((el) => el.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const t = getTimer();
      if (t && t.state !== 'idle') { toast('タイマーが動いています'); openFocus(); return; }
      store.set(LS.lastMaterial, el.dataset.play);
      startTimer();
    }));
  }

  function renderHistory() {
    const recs = allRecords();
    // 直近7日の棒グラフ
    const today = new Date();
    const days = [];
    for (let i = 6; i >= 0; i--) days.push(ymd(addDays(today, -i)));
    const sums = days.map((d) => recs.filter((r) => r.date === d).reduce((a, r) => a + r.minutes, 0));
    const max = Math.max(60, ...sums);
    $('bars').innerHTML = days.map((d, i) => {
      const dd = parseYmd(d);
      return '<div class="bar' + (i === 6 ? ' today' : '') + '">'
        + '<div class="bar-val">' + (sums[i] ? fmtShort(sums[i]) : '') + '</div>'
        + '<div class="bar-fill" style="height:' + Math.round(sums[i] / max * 100) + '%"></div>'
        + '<div class="bar-day">' + WEEKDAYS[dd.getDay()] + '</div></div>';
    }).join('');
    $('week-sum').textContent = '合計 ' + fmtShort(sums.reduce((a, b) => a + b, 0));

    // 日付ごとの記録
    const since = ymd(addDays(today, -historyDays));
    const groups = {};
    recs.filter((r) => r.date >= since).forEach((r) => { (groups[r.date] = groups[r.date] || []).push(r); });
    const dates = Object.keys(groups).sort().reverse();
    $('history-list').innerHTML = dates.length ? dates.map((d) => {
      const items = groups[d];
      const sum = items.reduce((a, r) => a + r.minutes, 0);
      return '<div class="day-group"><div class="day-head"><span>' + fmtDateJa(d) + '</span><b>' + fmtShort(sum) + '</b></div>'
        + '<div class="card">' + items.map((r) => {
          const m = materialById(r.materialId);
          const sub = [r.page ? 'p.' + r.page + 'まで' : '', r.memo ? esc(r.memo) : ''].filter(Boolean).join('　');
          return '<div class="record"><div class="record-main">'
            + '<div class="record-title"><span class="dot" style="background:' + colorOf(r.materialId) + '"></span><span>'
            + esc(m ? m.name : '教材なし') + '</span></div>'
            + (sub || r._pending ? '<div class="record-sub">' + sub + (r._pending ? ' <span class="pending">未送信</span>' : '') + '</div>' : '')
            + '</div><div class="record-min">' + fmtShort(r.minutes) + '</div>'
            + '<button class="record-del" data-del="' + esc(r.id) + '" aria-label="削除">'
            + '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg></button>'
            + '</div>';
        }).join('') + '</div></div>';
    }).join('') : '<div class="card empty">まだ記録がありません</div>';
    $('btn-more-history').hidden = !recs.some((r) => r.date < since);

    $('history-list').querySelectorAll('[data-del]').forEach((el) => el.addEventListener('click', () => deleteRecord(el.dataset.del)));
  }

  function renderSyncBadge() {
    const n = store.get(LS.pending, []).length;
    const b = $('sync-badge');
    b.hidden = !n;
    b.textContent = '未送信 ' + n + '件';
    $('pending-row').hidden = !n;
    $('pending-text').textContent = 'まだ送信できていない記録が ' + n + ' 件あります';
  }

  /* ================= タイマー ================= */
  // 保存する状態：{ state: 'running'|'paused', materialId, startedAt, acc, runFrom }
  // 経過時間は時刻の差で計算するので、画面を閉じても正しく続く

  function getTimer() { return store.get(LS.timer, null); }
  function setTimer(t) { if (t) store.set(LS.timer, t); else store.del(LS.timer); }
  function elapsed(t) { return t ? t.acc + (t.state === 'running' ? Date.now() - t.runFrom : 0) : 0; }

  function currentPickId() {
    const t = getTimer();
    if (t) return t.materialId || '';
    const last = store.get(LS.lastMaterial, '');
    const m = materialById(last);
    return m && !m.archived ? last : '';
  }

  function startTimer() {
    const now = Date.now();
    setTimer({ state: 'running', materialId: currentPickId(), startedAt: now, acc: 0, runFrom: now });
    vibrate(30);
    renderTimer();
    openFocus();
  }
  function pauseTimer() {
    const t = getTimer(); if (!t || t.state !== 'running') return;
    t.acc = elapsed(t); t.state = 'paused'; setTimer(t); renderTimer();
  }
  function resumeTimer() {
    const t = getTimer(); if (!t || t.state !== 'paused') return;
    t.state = 'running'; t.runFrom = Date.now(); setTimer(t); renderTimer();
    openFocus();
  }
  function stopTimer() {
    let t = getTimer(); if (!t) return;
    const wasRunning = t.state === 'running';
    if (wasRunning) pauseTimer();
    t = getTimer(); t.resumeOnCancel = wasRunning; setTimer(t);
    vibrate([20, 40, 20]);
    closeFocus();
    openRecord('timer');
  }

  function restoreTimer() {
    const t = getTimer();
    renderTimer();
    if (t && t.state === 'running') openFocus();
  }

  function renderTimer() {
    const t = getTimer();
    const card = $('timer-card');
    const pickId = currentPickId();
    const m = materialById(pickId);
    $('pick-name').textContent = m ? m.name + (m.subject ? '（' + m.subject + '）' : '') : '教材を選ぶ';
    $('pick-dot').style.background = m ? subjectColor(m.subject) : '#c5c8d4';
    $('focus-name').textContent = m ? m.name : '教材なし';
    $('focus-dot').style.background = m ? subjectColor(m.subject) : '#c5c8d4';

    card.classList.toggle('running', !!t && t.state === 'running');
    card.classList.toggle('paused', !!t && t.state === 'paused');
    $('focus').classList.toggle('paused', !!t && t.state === 'paused');
    $('focus-state').textContent = t && t.state === 'paused' ? '一時停止中' : '集中しよう';

    const actions = $('timer-actions');
    const focusActions = $('focus-actions');
    if (!t) {
      actions.innerHTML = '<button class="btn btn-primary btn-lg" id="t-start">▶ スタート</button>';
      focusActions.innerHTML = '';
    } else {
      const pr = t.state === 'running'
        ? '<button class="btn btn-ghost btn-lg" data-t="pause">一時停止</button>'
        : '<button class="btn btn-ghost btn-lg" data-t="resume">再開</button>';
      const html = pr + '<button class="btn btn-primary btn-lg" data-t="stop">終了して記録</button>';
      actions.innerHTML = html + '';
      focusActions.innerHTML = html;
    }
    const start = $('t-start');
    if (start) start.addEventListener('click', startTimer);
    [actions, focusActions].forEach((wrap) => wrap.querySelectorAll('[data-t]').forEach((b) => b.addEventListener('click', () => {
      ({ pause: pauseTimer, resume: resumeTimer, stop: stopTimer })[b.dataset.t]();
    })));

    updateClock();
    clearInterval(tick);
    if (t && t.state === 'running') tick = setInterval(updateClock, 500);
  }

  function updateClock() {
    const txt = fmtClock(elapsed(getTimer()));
    $('timer-display').textContent = txt;
    $('focus-time').textContent = txt;
    const t = getTimer();
    document.title = t && t.state === 'running' ? txt + ' ・勉強記録' : '勉強記録';
  }

  function openFocus() { $('focus').hidden = false; document.body.style.overflow = 'hidden'; }
  function closeFocus() { $('focus').hidden = true; document.body.style.overflow = ''; }
  $('btn-focus-close').addEventListener('click', closeFocus);
  $('timer-display').addEventListener('click', () => { if (getTimer()) openFocus(); });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) { updateClock(); sync(); }
  });

  /* ================= 教材を選ぶ ================= */

  $('btn-pick-material').addEventListener('click', () => {
    const cur = currentPickId();
    const mats = (data.materials || []).filter((m) => !m.archived);
    $('picker-list').innerHTML = mats.map((m) => '<button class="picker-item' + (m.id === cur ? ' selected' : '') + '" data-id="' + esc(m.id) + '">'
      + '<span class="dot" style="background:' + subjectColor(m.subject) + '"></span><span>' + esc(m.name)
      + '<small>' + esc(m.subject || '') + '</small></span></button>').join('')
      + '<button class="picker-item' + (!cur ? ' selected' : '') + '" data-id=""><span class="dot"></span><span>教材なし</span></button>'
      + '<button class="picker-item" data-new="1"><span>＋ 新しい教材を追加</span></button>';
    $('picker-list').querySelectorAll('[data-id]').forEach((b) => b.addEventListener('click', () => {
      const t = getTimer();
      if (t) { t.materialId = b.dataset.id; setTimer(t); } else store.set(LS.lastMaterial, b.dataset.id);
      $('sheet-picker').close();
      renderTimer();
    }));
    $('picker-list').querySelector('[data-new]').addEventListener('click', () => { $('sheet-picker').close(); openMaterial(null); });
    $('sheet-picker').showModal();
  });
  $('picker-close').addEventListener('click', () => $('sheet-picker').close());

  /* ================= 記録シート ================= */

  function fillMaterialSelect(selected) {
    const mats = (data.materials || []).filter((m) => !m.archived || m.id === selected);
    $('rec-material').innerHTML = mats.map((m) => '<option value="' + esc(m.id) + '"' + (m.id === selected ? ' selected' : '') + '>'
      + esc(m.name) + (m.subject ? '（' + esc(m.subject) + '）' : '') + '</option>').join('')
      + '<option value=""' + (!selected ? ' selected' : '') + '>教材なし</option>';
    updatePageField();
  }

  function updatePageField() {
    const m = materialById($('rec-material').value);
    $('rec-page-wrap').hidden = !m;
    $('rec-page').value = '';
    $('rec-page').placeholder = m && m.currentPage ? String(m.currentPage) : '';
    $('rec-page-total').textContent = m && m.totalPages ? '/ ' + m.totalPages : '';
  }
  $('rec-material').addEventListener('change', updatePageField);

  function openRecord(context) {
    recordContext = context;
    const t = getTimer();
    $('rec-error').hidden = true;
    $('rec-memo').value = '';
    if (context === 'timer' && t) {
      const min = Math.max(1, Math.round(elapsed(t) / 60000));
      $('record-title').textContent = 'おつかれさま！記録しよう';
      $('rec-date').value = ymd(new Date(t.startedAt));
      $('rec-h').value = Math.floor(min / 60) || '';
      $('rec-m').value = min % 60;
      fillMaterialSelect(t.materialId || '');
      $('rec-discard').hidden = false;
      $('rec-cancel').textContent = 'タイマーに戻る';
    } else {
      $('record-title').textContent = '手入力で記録';
      $('rec-date').value = ymd(new Date());
      $('rec-h').value = '';
      $('rec-m').value = '';
      fillMaterialSelect(currentPickId());
      $('rec-discard').hidden = true;
      $('rec-cancel').textContent = 'キャンセル';
    }
    $('sheet-record').showModal();
  }

  $('btn-manual').addEventListener('click', () => openRecord('manual'));
  $('rec-cancel').addEventListener('click', () => {
    $('sheet-record').close();
    const t = getTimer();
    if (recordContext === 'timer' && t) {
      if (t.resumeOnCancel) resumeTimer();
      openFocus();
    }
  });
  $('rec-discard').addEventListener('click', () => {
    if (!confirm('このタイマーの時間を記録せずに破棄しますか？')) return;
    setTimer(null);
    $('sheet-record').close();
    renderTimer();
  });

  $('record-form').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const minutes = (parseInt($('rec-h').value, 10) || 0) * 60 + (parseInt($('rec-m').value, 10) || 0);
    const err = $('rec-error');
    if (minutes <= 0) { err.textContent = '勉強時間を入れてください'; err.hidden = false; return; }
    if (minutes > 24 * 60) { err.textContent = '24時間以内で入れてください'; err.hidden = false; return; }
    const date = $('rec-date').value;
    if (!parseYmd(date)) { err.textContent = '日付を入れてください'; err.hidden = false; return; }
    const pageVal = $('rec-page').value;
    const t = getTimer();
    const rec = {
      id: uuid(),
      date: date,
      minutes: minutes,
      materialId: $('rec-material').value,
      page: pageVal === '' ? null : parseInt(pageVal, 10),
      memo: $('rec-memo').value.trim(),
      startedAt: recordContext === 'timer' && t ? new Date(t.startedAt).toISOString() : '',
      source: recordContext === 'timer' ? 'timer' : 'manual'
    };
    // まず端末に保存してから送る
    store.set(LS.pending, store.get(LS.pending, []).concat([rec]));
    if (rec.materialId && rec.page) {
      const m = materialById(rec.materialId);
      if (m) { m.currentPage = rec.page; store.set(LS.cache, data); }
    }
    if (rec.materialId) store.set(LS.lastMaterial, rec.materialId);
    if (recordContext === 'timer') setTimer(null);
    $('sheet-record').close();
    render();
    toast(fmtShort(minutes) + ' を記録しました');
    sync();
  });

  async function deleteRecord(id) {
    const pending = store.get(LS.pending, []);
    if (pending.some((r) => r.id === id)) {
      if (!confirm('この記録（未送信）を削除しますか？')) return;
      store.set(LS.pending, pending.filter((r) => r.id !== id));
      render();
      return;
    }
    if (!confirm('この記録を削除しますか？')) return;
    try {
      await api('deleteRecord', { id: id });
      toast('削除しました');
    } catch (e) {
      if (e.message !== 'unauthorized') toast('削除できませんでした。電波の良いところでお試しください');
    }
  }

  /* ================= 教材の編集 ================= */

  let editingId = null;
  function openMaterial(id) {
    editingId = id;
    const m = id ? materialById(id) : null;
    $('material-title').textContent = m ? '教材を編集' : '教材を追加';
    $('mat-name').value = m ? m.name : '';
    $('mat-subject').value = m ? m.subject : '';
    $('mat-current').value = m && m.currentPage ? m.currentPage : '';
    $('mat-total').value = m && m.totalPages ? m.totalPages : '';
    $('mat-target').value = m ? m.targetDate : '';
    $('mat-memo').value = m ? m.memo : '';
    $('mat-archived').checked = !!(m && m.archived);
    $('mat-archived-row').hidden = !m;
    $('mat-delete').hidden = !m;
    $('mat-error').hidden = true;
    const subjects = [...new Set((data.materials || []).map((x) => x.subject).filter(Boolean))];
    $('subject-options').innerHTML = subjects.map((s) => '<option value="' + esc(s) + '">').join('');
    $('sheet-material').showModal();
  }
  $('btn-add-material').addEventListener('click', () => openMaterial(null));
  $('mat-cancel').addEventListener('click', () => $('sheet-material').close());
  $('mat-delete').addEventListener('click', async () => {
    if (!editingId) return;
    const m = materialById(editingId);
    const n = allRecords().filter((r) => r.materialId === editingId).length;
    const msg = n
      ? '「' + m.name + '」には ' + n + ' 件の記録があります。\n削除すると、その記録は「教材なし」として残ります。\n\n記録を教材ごとに残したい場合は「使い終わった」にチェックするのがおすすめです。削除しますか？'
      : '「' + m.name + '」を削除しますか？';
    if (!confirm(msg)) return;
    try {
      await api('deleteMaterial', { id: editingId });
      if (store.get(LS.lastMaterial, '') === editingId) store.del(LS.lastMaterial);
      $('sheet-material').close();
      toast('削除しました');
    } catch (e) {
      if (e.message !== 'unauthorized') { $('mat-error').textContent = '削除できませんでした'; $('mat-error').hidden = false; }
    }
  });
  $('btn-toggle-archived').addEventListener('click', () => { showArchived = !showArchived; renderMaterials(); });

  $('material-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const material = {
      id: editingId || '',
      name: $('mat-name').value.trim(),
      subject: $('mat-subject').value.trim(),
      currentPage: parseInt($('mat-current').value, 10) || 0,
      totalPages: parseInt($('mat-total').value, 10) || 0,
      targetDate: $('mat-target').value,
      memo: $('mat-memo').value.trim(),
      archived: $('mat-archived').checked
    };
    const err = $('mat-error');
    if (!material.name) { err.textContent = '教材名を入れてください'; err.hidden = false; return; }
    if (material.totalPages && material.currentPage > material.totalPages) {
      err.textContent = 'いまのページが全ページ数を超えています'; err.hidden = false; return;
    }
    const btn = ev.submitter || $('material-form').querySelector('[type=submit]');
    btn.disabled = true;
    try {
      const res = await api('saveMaterial', { material: material });
      if (!editingId && res.id && !getTimer()) store.set(LS.lastMaterial, res.id);
      $('sheet-material').close();
      render();
      toast('保存しました');
    } catch (e) {
      if (e.message !== 'unauthorized') { err.textContent = '保存できませんでした（' + e.message + '）'; err.hidden = false; }
    } finally {
      btn.disabled = false;
    }
  });

  /* ================= 設定 ================= */

  function renderAttrEditor() {
    $('attr-edit').innerHTML = (data.attributes || []).map((a, i) => '<span class="chip">' + esc(a)
      + '<button data-i="' + i + '" aria-label="削除">×</button></span>').join('') || '<span class="muted">まだありません</span>';
    $('attr-edit').querySelectorAll('[data-i]').forEach((b) => b.addEventListener('click', () => {
      const attrs = (data.attributes || []).slice();
      attrs.splice(+b.dataset.i, 1);
      saveAttrs(attrs);
    }));
  }
  async function saveAttrs(attrs) {
    data.attributes = attrs;
    renderAttrEditor();
    renderAttributes();
    try { await api('saveAttributes', { attributes: attrs }); } catch (e) { if (e.message !== 'unauthorized') toast('保存できませんでした'); }
    renderAttrEditor();
  }
  function openSettings() {
    renderAttrEditor();
    renderSyncBadge();
    $('sheet-settings').showModal();
  }
  $('btn-settings').addEventListener('click', openSettings);
  $('settings-close').addEventListener('click', () => $('sheet-settings').close());
  $('attr-form').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const v = $('attr-input').value.trim();
    if (!v) return;
    $('attr-input').value = '';
    saveAttrs((data.attributes || []).concat([v]));
  });
  $('btn-resend').addEventListener('click', async () => { await sync(); toast(store.get(LS.pending, []).length ? 'まだ送信できません' : '送信しました'); });
  $('btn-logout').addEventListener('click', async () => {
    if (store.get(LS.pending, []).length && !confirm('未送信の記録があります。ログアウトすると消えてしまいます。よろしいですか？')) return;
    try { await api('logout'); } catch (e) { /* noop */ }
    Object.values(LS).forEach((k) => store.del(k));
    try { if (window.liff && window.liff.isLoggedIn && window.liff.isLoggedIn() && !window.liff.isInClient()) window.liff.logout(); } catch (e) { /* noop */ }
    location.reload();
  });

  /* ================= タブ ================= */

  document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
    $('view-home').hidden = tab.dataset.view !== 'home';
    $('view-history').hidden = tab.dataset.view !== 'history';
    window.scrollTo({ top: 0 });
  }));
  $('btn-more-history').addEventListener('click', () => { historyDays += 60; renderHistory(); });

  // シートの外側（背景）をタップしたら閉じる
  document.querySelectorAll('dialog.sheet').forEach((dlg) => dlg.addEventListener('click', (ev) => {
    if (ev.target === dlg) {
      const r = dlg.getBoundingClientRect();
      const inside = ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom;
      if (!inside) {
        if (dlg.id === 'sheet-record' && recordContext === 'timer') { $('rec-cancel').click(); return; }
        dlg.close();
      }
    }
  }));

  window.addEventListener('online', sync);

  /* ================= PWA ================= */
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => { /* noop */ });
  }

  boot();
})();
