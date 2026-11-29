// ==UserScript==
// @name         98堂/色花堂 搜索过滤
// @namespace    local.sehuatang-search-filter
// @version      0.2.1
// @description  在 sehuatang.org / sehuatang.net 搜索结果列表中按板块、关键字规则隐藏条目（默认屏蔽「求片问答悬赏区」），并可在过滤后自动读取后续分页补足本页条数（仅同源分页请求，遵守站点翻页冷却）。右侧悬浮按钮+设置面板，规则保存在本机。
// @author       Jerry
// @match        *://sehuatang.org/*
// @match        *://sehuatang.net/*
// @match        *://www.sehuatang.org/*
// @match        *://www.sehuatang.net/*
// @noframes
// @run-at       document-end
// @grant        GM_getValue
// @grant        GM_setValue
// ==/UserScript==

(function () {
  'use strict';

  /* 重复注入保护（开发热重载用）：先销毁旧实例 */
  if (window.__SHF && typeof window.__SHF.destroy === 'function') {
    window.__SHF.destroy();
  }

  /* ========== 常量 ========== */
  var HIDE_ATTR = 'data-shf-hidden';        // 命中规则 => 打标记，由 CSS 隐藏（不删节点）
  var REFILL_ATTR = 'data-shf-refill';      // 跨页补位克隆条目的来源页码
  var STYLE_ID = 'shf-style';
  var UI_ROOT_ID = 'shf-ui';
  var BAR_ID = 'shf-bar';
  var BAR2_ID = 'shf-bar2';
  var SETTINGS_KEY = 'sehuatang-search-filter.settings.v1';
  var SETTINGS_VERSION = 1;
  var BOARD_HREF_RES = [
    /forum-(\d+)-\d+\.html/,                      // 游客模板：SEO 静态链接 forum-<fid>-<page>.html
    /mod=forumdisplay&(?:amp;)?fid=(\d+)/         // 登录模板：动态链接 forum.php?mod=forumdisplay&fid=<fid>
  ];
  var COOLDOWN_RE = /请\s*(\d+)\s*秒后再试/;    // 站点翻页冷却提示
  var HARD_MAX_PAGES = 200;                     // 单次补位绝对上限（防失控）
  var DEFAULT_REFILL = { enabled: true, intervalMs: 4000, maxPages: 0 }; // maxPages 0 = 读满为止

  /* ========== 存储（GM 优先，localStorage 回退便于注入调试） ========== */
  var store = (typeof GM_getValue === 'function' && typeof GM_setValue === 'function')
    ? { get: function (k, d) { return GM_getValue(k, d); }, set: function (k, v) { GM_setValue(k, v); } }
    : {
        get: function (k, d) { try { var v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
        set: function (k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
      };

  /* ========== 规则引擎（未来扩展入口） ==========
   * 新增一种规则类型 = 在 RULE_TYPES 注册 { label(r), match(li, r) }，
   * 并在 normalize() 里为该类型补充字段校验、在面板"添加区"补充录入控件即可。
   * rule 统一形状：{ id, type, enabled, ...类型字段 }
   */
  var RULE_TYPES = {
    forum: {
      label: function (r) {
        return '屏蔽板块：' + (r.name || '未命名') + (r.fid ? '（fid ' + r.fid + '）' : '');
      },
      match: function (li, r) {
        var b = itemBoard(li);
        if (!b) return false;
        if (r.fid && b.fid === r.fid) return true;                    // 优先 fid 精确匹配
        if (r.name && b.name && b.name.indexOf(r.name) !== -1) return true; // 名称兜底
        return false;
      }
    },
    keyword: {
      label: function (r) {
        return '屏蔽关键字：「' + r.kw + '」' + (r.field === 'any' ? '（标题+简介）' : '（仅标题）');
      },
      match: function (li, r) {
        if (!r.kw) return false;
        var hay = itemTitle(li);
        if (r.field === 'any') hay += '\n' + itemExcerpt(li);
        return hay.toLowerCase().indexOf(r.kw.toLowerCase()) !== -1;
      }
    }
    // 预留示例：'author': { label: ..., match: ... } —— 按发帖人屏蔽
  };

  /* ========== 默认设置 ========== */
  var DEFAULT_SETTINGS = {
    version: SETTINGS_VERSION,
    enabled: true,
    rules: [
      { id: 'r-default-forum-143', type: 'forum', enabled: true, fid: '143', name: '求片问答悬赏区' }
    ],
    refill: JSON.parse(JSON.stringify(DEFAULT_REFILL))
  };

  function uid() { return 'r-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7); }

  /* schema 归一化：坏数据/旧数据一律清洗，未知类型丢弃 */
  function normalize(raw) {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.rules)) {
      return JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
    }
    var s = { version: SETTINGS_VERSION, enabled: raw.enabled !== false, rules: [] };
    raw.rules.forEach(function (r) {
      if (!r || typeof r !== 'object' || !RULE_TYPES[r.type]) return;
      var rr = { id: String(r.id || uid()), type: r.type, enabled: r.enabled !== false };
      if (r.type === 'forum') {
        rr.fid = r.fid ? String(r.fid) : '';
        rr.name = r.name ? String(r.name) : '';
        if (!rr.fid && !rr.name) return;
      } else if (r.type === 'keyword') {
        rr.kw = r.kw ? String(r.kw) : '';
        rr.field = (r.field === 'any') ? 'any' : 'title';
        if (!rr.kw) return;
      }
      s.rules.push(rr);
    });
    s.refill = JSON.parse(JSON.stringify(DEFAULT_REFILL));
    var rf = raw.refill;
    if (rf && typeof rf === 'object') {
      if (typeof rf.enabled === 'boolean') s.refill.enabled = rf.enabled;
      var iv = +rf.intervalMs;
      if (isFinite(iv) && iv >= 1500 && iv <= 60000) s.refill.intervalMs = Math.round(iv);
      var mp = +rf.maxPages;
      if (isFinite(mp) && mp >= 0 && mp <= HARD_MAX_PAGES) s.refill.maxPages = Math.round(mp);
    }
    return s;
  }

  var settings = normalize(store.get(SETTINGS_KEY, null));
  function save() {
    store.set(SETTINGS_KEY, settings);
    apply();
    maybeAutoRefill();
  }

  /* ========== 页面解析 ========== */
  function listRoot() { return document.querySelector('#threadlist'); }
  function resultItems() {
    var l = listRoot();
    return l ? Array.prototype.slice.call(l.querySelectorAll('li[id]')) : [];
  }
  function itemTitle(li) {
    var a = li.querySelector('h3 a');
    return a ? a.textContent.trim() : li.textContent.trim();
  }
  function itemExcerpt(li) {
    return Array.prototype.slice.call(li.querySelectorAll('p:not(.xg1)'))
      .map(function (p) { return p.textContent; }).join('\n').trim();
  }
  function itemBoard(li) {
    var as = li.querySelectorAll('a');
    for (var i = 0; i < as.length; i++) {
      var href = as[i].getAttribute('href') || '';
      for (var j = 0; j < BOARD_HREF_RES.length; j++) {
        var m = href.match(BOARD_HREF_RES[j]);
        if (m) return { fid: m[1], name: as[i].textContent.trim() };
      }
    }
    return null;
  }
  function hitLabelsFor(li) {
    var labels = [];
    if (!settings.enabled) return labels;
    settings.rules.forEach(function (r) {
      if (r.enabled === false || !RULE_TYPES[r.type]) return;
      try { if (RULE_TYPES[r.type].match(li, r)) labels.push(RULE_TYPES[r.type].label(r)); } catch (e) {}
    });
    return labels;
  }
  function visibleCount() {
    var v = 0;
    resultItems().forEach(function (li) { if (!li.hasAttribute(HIDE_ATTR)) v++; });
    return v;
  }

  /* ========== 应用规则（本页原始条目 + 已补位条目统一重算） ========== */
  var tempShowAll = false;   // 仅本次页面浏览内有效，不持久化
  var lastHidden = 0;        // 本页命中规则条数
  var baseCount = 0;         // 当前页原始结果条数（补位目标）

  function apply() {
    var items = resultItems();
    var n = 0;
    items.forEach(function (li) {
      var labels = hitLabelsFor(li);
      if (labels.length) {
        n++;
        if (tempShowAll) li.removeAttribute(HIDE_ATTR);
        else li.setAttribute(HIDE_ATTR, labels.join('；'));
      } else {
        li.removeAttribute(HIDE_ATTR);
      }
    });
    lastHidden = settings.enabled ? n : 0;
    renderBar();
    renderBadge();
    var box = document.getElementById('shf-rules');
    if (box) renderRules();
    var hint = document.getElementById('shf-count');
    if (hint) hint.textContent = String(lastHidden);
  }

  /* ========== 跨页补位 ========== */
  var refill = { running: false, waiting: false, cooldownTimer: null, userStopped: false, stopReq: false,
                 page: 0, added: 0, readPages: 0, cooldownFails: 0, status: '', resumable: false };
  var lastFetchAt = 0;

  function refillAvailable() {
    return settings.enabled && settings.refill.enabled && baseCount > 0;
  }
  function needCount() { return baseCount - visibleCount(); }
  function currentPageNumber() {
    var m = location.search.match(/[?&]page=(\d+)/i);
    return m ? parseInt(m[1], 10) : 1;
  }
  function buildPageUrl(n) {
    var u = new URL(location.href);
    u.searchParams.set('page', String(n));
    return u.toString();
  }
  function markRefill(liClone, page) {
    liClone.setAttribute(REFILL_ATTR, String(page));
    var ps = liClone.querySelectorAll('p');
    if (ps.length) {
      var s = document.createElement('span');
      s.className = 'xg1';
      s.textContent = ' · 补位第' + page + '页';
      ps[ps.length - 1].appendChild(s);
    }
  }
  function startRefill(fresh) {
    if (refill.running || !refillAvailable()) return;
    if (needCount() <= 0) return;
    refill.running = true; refill.stopReq = false; refill.userStopped = false;
    refill.resumable = false;
    if (fresh || !refill.page || refill.page <= currentPageNumber()) {
      refill.page = currentPageNumber() + 1;
      refill.readPages = 0; refill.added = 0;
    }
    refill.cooldownFails = 0;
    loop();
  }
  function maybeAutoRefill() {
    if (refill.userStopped || refill.running) return;
    if (!refillAvailable() || tempShowAll) return;
    if (needCount() > 0) startRefill(false);   // 续读上次进度，避免重复请求已读页
  }
  function clearCooldownTimer() {
    if (refill.cooldownTimer) { clearTimeout(refill.cooldownTimer); refill.cooldownTimer = null; }
    refill.waiting = false;
  }
  function setRunning(msg) {
    refill.status = msg;
    renderRefillUI();
  }
  function finishRefill(msg, resumable) {
    clearCooldownTimer();
    refill.running = false;
    refill.status = msg;
    refill.resumable = !!resumable;   // 仅"中断可续"（手动停止/冷却中止/网络失败）才提供继续
    renderRefillUI();
  }
  function toggleRefill() {
    if (refill.running) {
      refill.stopReq = true; refill.userStopped = true; // 手动停止：不自动重开，但可点"继续"续读
      finishRefill('已手动停止（已读 ' + refill.readPages + ' 页，补入 ' + refill.added + ' 条），可继续', true);
    } else {
      refill.userStopped = false;
      startRefill(false);   // 续读上次进度；无进度/进度失效时内部自动重开
    }
  }
  function loop() {
    if (!refill.running || refill.waiting) return;
    if (refill.stopReq) { finishRefill('已手动停止（已读 ' + refill.readPages + ' 页，补入 ' + refill.added + ' 条），可继续', true); return; }
    if (tempShowAll) { finishRefill('临时显示全部中，补位已暂停'); return; }
    if (!settings.enabled || !settings.refill.enabled) { finishRefill('补位已关闭'); return; }
    var need = needCount();
    if (need <= 0) { finishRefill('已补满（本页 ' + baseCount + ' 条，其中补入 ' + refill.added + ' 条）'); return; }
    var limit = settings.refill.maxPages > 0 ? settings.refill.maxPages : HARD_MAX_PAGES;
    if (refill.readPages >= limit) { finishRefill('已达读取上限（' + limit + ' 页），共补入 ' + refill.added + ' 条'); return; }
    var wait = Math.max(0, lastFetchAt + settings.refill.intervalMs - Date.now());
    setRunning('读取第 ' + refill.page + ' 页中（已读 ' + refill.readPages + '，补入 ' + refill.added + '，还差 ' + need + '）' + (wait > 400 ? ' · 冷却 ' + Math.ceil(wait / 1000) + 's' : ''));
    setTimeout(function () {
      if (!refill.running || refill.stopReq) { finishRefill('已手动停止（已读 ' + refill.readPages + ' 页，补入 ' + refill.added + ' 条），可继续', true); return; }
      fetch(buildPageUrl(refill.page), { credentials: 'same-origin', cache: 'no-store' })
        .then(function (r) { return r.text(); })
        .then(function (txt) {
          lastFetchAt = Date.now();
          if (!refill.running || refill.stopReq) { finishRefill('已手动停止（已读 ' + refill.readPages + ' 页，补入 ' + refill.added + ' 条），可继续', true); return; }
          var cd = txt.match(COOLDOWN_RE);
          if (cd) {
            refill.cooldownFails++;
            if (refill.cooldownFails > 3) { finishRefill('连续被站点冷却拒绝，已停止（稍后可点"继续"续读）', true); return; }
            var secs = parseInt(cd[1], 10) + 1;
            setRunning('站点冷却：' + cd[1] + ' 秒后重试第 ' + refill.page + ' 页…');
            refill.waiting = true;
            refill.cooldownTimer = setTimeout(function () {
              refill.cooldownTimer = null; refill.waiting = false; loop();
            }, secs * 1000);
            return;
          }
          refill.cooldownFails = 0;
          var doc = new DOMParser().parseFromString(txt, 'text/html');
          var lis = doc.querySelectorAll('#threadlist li[id]');
          if (!lis.length) {
            var errEl = doc.querySelector('.alert_error') || doc.querySelector('#messagetext');
            var why = errEl ? errEl.textContent.replace(/\s+/g, ' ').trim().slice(0, 50) : '后续无更多结果';
            finishRefill('读取至第 ' + refill.page + ' 页结束：' + why + '；共补入 ' + refill.added + ' 条');
            return;
          }
          var items = resultItems();
          var have = {};
          items.forEach(function (x) { have[x.id] = 1; });
          var container = items.length ? items[items.length - 1].parentNode : listRoot();
          var page = refill.page;
          Array.prototype.forEach.call(lis, function (src) {
            if (needCount() <= 0 || refill.stopReq) return;
            if (have[src.id]) return;
            var clone = document.importNode(src, true);
            if (hitLabelsFor(clone).length) return;   // 补位条目同样过规则，命中即不入列
            markRefill(clone, page);
            container.appendChild(clone);
            have[src.id] = 1;
            refill.added++;
          });
          refill.readPages++;
          refill.page++;
          apply();
          loop();
        })
        .catch(function (e) { finishRefill('读取失败：' + (e && e.message ? e.message : e) + '（可点"继续"重试）', true); });
    }, wait);
  }

  /* ========== 样式 ========== */
  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = [
      'li[' + HIDE_ATTR + ']{display:none !important;}',
      '#shf-btn{position:fixed;right:0;top:38%;z-index:2147483000;width:46px;height:46px;',
      '  border:none;border-radius:23px 0 0 23px;background:#2673d9;color:#fff;cursor:pointer;',
      '  box-shadow:0 2px 10px rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center;',
      '  padding:0;transition:background .15s;}',
      '#shf-btn:hover{background:#1c5cb4;}',
      '#shf-btn.shf-off{background:#9aa0a6;}',
      '#shf-badge{position:absolute;top:-4px;left:-4px;min-width:18px;height:18px;padding:0 4px;',
      '  border-radius:9px;background:#d93025;color:#fff;font:700 11px/18px Arial,sans-serif;',
      '  text-align:center;display:none;box-shadow:0 1px 3px rgba(0,0,0,.4);}',
      '#shf-panel{position:fixed;right:10px;top:calc(38% + 54px);width:320px;max-height:76vh;overflow:auto;',
      '  z-index:2147483000;background:#fff;color:#222;border:1px solid #cfcfcf;border-radius:10px;',
      '  box-shadow:0 6px 24px rgba(0,0,0,.28);padding:12px 14px;',
      '  font:13px/1.65 "Microsoft YaHei","PingFang SC",sans-serif;display:none;}',
      '#shf-panel.shf-open{display:block;}',
      '#shf-panel .shf-head{display:flex;justify-content:space-between;align-items:center;',
      '  font-size:14px;font-weight:700;margin-bottom:6px;border-bottom:1px solid #eee;padding-bottom:6px;}',
      '#shf-panel .shf-x{border:none;background:none;color:#888;font-size:16px;cursor:pointer;line-height:1;}',
      '#shf-panel .shf-x:hover{color:#c33;}',
      '#shf-panel .shf-sec{margin:10px 0 4px;font-weight:700;color:#555;font-size:12px;}',
      '#shf-panel .shf-rule{display:flex;align-items:center;gap:6px;padding:4px 0;border-bottom:1px dashed #eee;}',
      '#shf-panel .shf-rule span{flex:1;word-break:break-all;}',
      '#shf-panel .shf-del{border:none;background:none;color:#c33;cursor:pointer;font-size:12px;padding:2px 4px;}',
      '#shf-panel .shf-row{display:flex;gap:6px;align-items:center;margin-top:4px;}',
      '#shf-panel input[type=text],#shf-panel input[type=number],#shf-panel select{flex:1;min-width:0;padding:4px 6px;',
      '  border:1px solid #bbb;border-radius:4px;font-size:12px;background:#fff;color:#222;box-sizing:border-box;}',
      '#shf-panel button.shf-add{padding:4px 10px;border:1px solid #2673d9;border-radius:4px;background:#fff;',
      '  color:#2673d9;cursor:pointer;font-size:12px;white-space:nowrap;}',
      '#shf-panel button.shf-add:hover{background:#2673d9;color:#fff;}',
      '#shf-panel .shf-empty{color:#999;font-size:12px;padding:4px 0;}',
      '#shf-panel .shf-status{color:#555;font-size:12px;margin-top:4px;}',
      '#shf-panel .shf-foot{margin-top:10px;padding-top:8px;border-top:1px solid #eee;color:#888;font-size:12px;}',
      '#shf-panel .shf-foot a{color:#2673d9;cursor:pointer;text-decoration:none;margin-right:10px;}',
      '#shf-panel .shf-foot a:hover{text-decoration:underline;}',
      '#shf-bar,#shf-bar2{display:none;align-items:center;gap:12px;margin:6px 0;padding:5px 10px;',
      '  background:#f0f6ff;border:1px solid #cfe0f5;border-radius:4px;color:#2a5b9c;font-size:12px;}',
      '#shf-bar.shf-show,#shf-bar2.shf-show{display:flex;}',
      '#shf-bar2{margin-top:8px;}',
      '#shf-bar a,#shf-bar2 a{color:#2673d9;cursor:pointer;text-decoration:none;}',
      '#shf-bar a:hover,#shf-bar2 a:hover{text-decoration:underline;}'
    ].join('\n');
    (document.head || document.documentElement).appendChild(st);
  }

  /* ========== 悬浮按钮 + 面板 ========== */
  function el(tag, attrs, children) {
    var e = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (k === 'text') e.textContent = v;
      else if (k === 'html') e.innerHTML = v;
      else if (k === 'dataset') Object.assign(e.dataset, v);
      else e.setAttribute(k, v);
    });
    (children || []).forEach(function (c) { e.appendChild(c); });
    return e;
  }

  var panelOpen = false;

  function ensureUI() {
    if (document.getElementById(UI_ROOT_ID)) return;
    var root = document.createElement('div');
    root.id = UI_ROOT_ID;

    var btn = el('button', { id: 'shf-btn', title: '搜索过滤（sehuatang-search-filter）' }, [
      el('span', { html: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">' +
        '<path fill="currentColor" d="M3 4h18l-7 8.5V20l-4 1.5v-9L3 4z"/></svg>' }),
      el('span', { id: 'shf-badge' })
    ]);
    btn.addEventListener('click', function () {
      panelOpen = !panelOpen;
      var p = document.getElementById('shf-panel');
      if (panelOpen) { populateBoardSelect(); renderRules(); renderRefillUI(); }
      p.classList.toggle('shf-open', panelOpen);
    });
    root.appendChild(btn);

    /* ---- 面板 ---- */
    var panel = el('div', { id: 'shf-panel' });

    panel.appendChild(el('div', { class: 'shf-head' }, [
      el('span', { text: '搜索结果过滤' }),
      el('button', { class: 'shf-x', text: '×', title: '收起' })
    ]));
    panel.querySelector('.shf-x').addEventListener('click', function () {
      panelOpen = false; panel.classList.remove('shf-open');
    });

    var master = el('input', { type: 'checkbox' });
    master.checked = settings.enabled;
    master.addEventListener('change', function () {
      settings.enabled = master.checked;
      if (!settings.enabled && refill.running) refill.stopReq = true;
      save();
    });
    panel.appendChild(el('label', { style: 'display:flex;gap:6px;align-items:center;cursor:pointer;' }, [
      master, el('span', { text: '启用过滤（总开关）' })
    ]));

    panel.appendChild(el('div', { class: 'shf-sec', text: '当前规则' }));
    panel.appendChild(el('div', { id: 'shf-rules' }));

    /* ---- 添加板块规则 ---- */
    panel.appendChild(el('div', { class: 'shf-sec', text: '＋ 添加板块规则' }));
    var boardSel = el('select', { id: 'shf-board-sel' });
    panel.appendChild(el('div', { class: 'shf-row' }, [boardSel]));
    var btnBoardSel = el('button', { class: 'shf-add', text: '添加所选板块' });
    btnBoardSel.addEventListener('click', function () {
      var opt = boardSel.options[boardSel.selectedIndex];
      if (!opt || !opt.value) return;
      addRule({ type: 'forum', fid: opt.value, name: opt.dataset ? opt.dataset.name : '' });
    });
    panel.appendChild(el('div', { class: 'shf-row' }, [btnBoardSel]));

    var fidIn = el('input', { type: 'text', id: 'shf-fid-in', placeholder: '板块 fid（数字）' });
    var fnameIn = el('input', { type: 'text', id: 'shf-fname-in', placeholder: '板块名称' });
    var btnBoardManual = el('button', { class: 'shf-add', text: '按 fid/名称添加' });
    btnBoardManual.addEventListener('click', function () {
      var fid = fidIn.value.trim(), name = fnameIn.value.trim();
      if (!/^\d*$/.test(fid) || (!fid && !name)) { alert('fid 须为数字，且 fid/名称至少填一项'); return; }
      addRule({ type: 'forum', fid: fid, name: name });
      fidIn.value = ''; fnameIn.value = '';
    });
    panel.appendChild(el('div', { class: 'shf-row' }, [fidIn, fnameIn]));
    panel.appendChild(el('div', { class: 'shf-row' }, [btnBoardManual]));

    /* ---- 添加关键字规则 ---- */
    panel.appendChild(el('div', { class: 'shf-sec', text: '＋ 添加关键字规则' }));
    var kwIn = el('input', { type: 'text', id: 'shf-kw-in', placeholder: '关键字（命中即隐藏）' });
    var kwField = el('select', { id: 'shf-kw-field' }, [
      el('option', { value: 'title', text: '仅标题' }),
      el('option', { value: 'any', text: '标题+简介' })
    ]);
    var btnKw = el('button', { class: 'shf-add', text: '添加' });
    btnKw.addEventListener('click', function () {
      var kw = kwIn.value.trim();
      if (!kw) return;
      addRule({ type: 'keyword', kw: kw, field: kwField.value });
      kwIn.value = '';
    });
    kwIn.addEventListener('keydown', function (e) { if (e.key === 'Enter') btnKw.click(); });
    panel.appendChild(el('div', { class: 'shf-row' }, [kwIn, kwField, btnKw]));

    /* ---- 跨页补位 ---- */
    panel.appendChild(el('div', { class: 'shf-sec', text: '↻ 跨页补位' }));
    var rfCb = el('input', { type: 'checkbox', id: 'shf-rf-on' });
    rfCb.checked = settings.refill.enabled;
    rfCb.addEventListener('change', function () {
      settings.refill.enabled = rfCb.checked;
      if (settings.refill.enabled) refill.userStopped = false;
      else if (refill.running) refill.stopReq = true;
      save();
    });
    panel.appendChild(el('div', { class: 'shf-row' }, [
      el('label', { style: 'display:flex;gap:6px;align-items:center;cursor:pointer;flex:1;' }, [
        rfCb, el('span', { text: '过滤后自动读取后续页补足' })
      ])
    ]));
    var rfInt = el('input', { type: 'number', id: 'shf-rf-int', min: '2', max: '60', step: '0.5' });
    rfInt.value = String(settings.refill.intervalMs / 1000);
    rfInt.addEventListener('change', function () {
      var v = +rfInt.value * 1000;
      if (isFinite(v) && v >= 1500 && v <= 60000) settings.refill.intervalMs = Math.round(v);
      rfInt.value = String(settings.refill.intervalMs / 1000);
      save();
    });
    var rfMax = el('input', { type: 'number', id: 'shf-rf-max', min: '0', max: String(HARD_MAX_PAGES), step: '1' });
    rfMax.value = String(settings.refill.maxPages);
    rfMax.addEventListener('change', function () {
      var v = +rfMax.value;
      if (isFinite(v) && v >= 0 && v <= HARD_MAX_PAGES) settings.refill.maxPages = Math.round(v);
      rfMax.value = String(settings.refill.maxPages);
      save();
    });
    panel.appendChild(el('div', { class: 'shf-row' }, [
      el('span', { text: '间隔(秒)', style: 'font-size:12px;color:#666;' }), rfInt,
      el('span', { text: '上限页(0=读满)', style: 'font-size:12px;color:#666;' }), rfMax
    ]));
    panel.appendChild(el('div', { class: 'shf-row' }, [
      el('button', { class: 'shf-add', id: 'shf-rf-btn', text: '停止/继续' }),
      el('span', { class: 'shf-status', id: 'shf-rf-status' })
    ]));

    /* ---- 底部 ---- */
    var foot = el('div', { class: 'shf-foot' });
    var cnt = el('span', {}, [
      el('span', { text: '本页命中 ' }),
      el('b', { id: 'shf-count', text: '0' }),
      el('span', { text: ' 条 ' })
    ]);
    var aTemp = el('a', { id: 'shf-temp', text: '临时显示全部' });
    aTemp.addEventListener('click', function () {
      tempShowAll = !tempShowAll;
      aTemp.textContent = tempShowAll ? '恢复过滤' : '临时显示全部';
      apply();
      if (!tempShowAll) maybeAutoRefill();
    });
    foot.appendChild(cnt);
    foot.appendChild(el('div', {}, [aTemp]));
    panel.appendChild(foot);

    root.appendChild(panel);
    document.body.appendChild(root);

    document.getElementById('shf-rf-btn').addEventListener('click', function () { toggleRefill(); });
    renderRefillUI();
  }

  function renderRefillUI() {
    var st = document.getElementById('shf-rf-status');
    var bt = document.getElementById('shf-rf-btn');
    var cb = document.getElementById('shf-rf-on');
    if (cb && document.activeElement !== cb) cb.checked = settings.refill.enabled;
    if (st) st.textContent = refill.status || (refillAvailable() ? '空闲' : '不可用');
    if (bt) bt.textContent = refill.running ? '停止补位' : (refill.resumable ? '继续补位' : '开始补位');
    /* 列表下方提示行 */
    var l = listRoot();
    if (l) {
      var bar2 = document.getElementById(BAR2_ID);
      if (refill.status || refill.running) {
        if (!bar2) { bar2 = el('div', { id: BAR2_ID }); l.parentNode.insertBefore(bar2, l.nextSibling); }
        bar2.textContent = '';
        bar2.appendChild(el('span', { text: '补位：' + refill.status }));
        if (refill.running || refill.resumable) {   // 仅进行中/可续读时才出链接，补满等终态不出死链
          var a = el('a', { text: refill.running ? '停止' : '继续' });
          a.addEventListener('click', function () { toggleRefill(); });
          bar2.appendChild(a);
        }
        bar2.classList.add('shf-show');
      } else if (bar2) {
        bar2.classList.remove('shf-show');
      }
    }
  }

  function addRule(partial) {
    /* 去重：板块按 fid 或名称，关键字按 kw+field */
    var dup = settings.rules.some(function (r) {
      if (r.type !== partial.type) return false;
      if (partial.type === 'forum') {
        return (partial.fid && r.fid === partial.fid) || (partial.name && r.name === partial.name);
      }
      return r.kw === partial.kw && r.field === partial.field;
    });
    if (dup) return;
    var r = normalize({ version: SETTINGS_VERSION, enabled: true, rules: [Object.assign({ id: uid(), enabled: true }, partial)] }).rules[0];
    if (r) settings.rules.push(r);
    save();
  }

  function renderRules() {
    var box = document.getElementById('shf-rules');
    if (!box) return;
    box.textContent = '';
    if (!settings.rules.length) {
      box.appendChild(el('div', { class: 'shf-empty', text: '（暂无规则）' }));
      return;
    }
    settings.rules.forEach(function (r) {
      var cb = el('input', { type: 'checkbox' });
      cb.checked = r.enabled !== false;
      cb.addEventListener('change', function () { r.enabled = cb.checked; save(); });
      var sp = el('span', { text: RULE_TYPES[r.type] ? RULE_TYPES[r.type].label(r) : r.type });
      var del = el('button', { class: 'shf-del', text: '删除' });
      del.addEventListener('click', function () {
        settings.rules = settings.rules.filter(function (x) { return x.id !== r.id; });
        save();
      });
      box.appendChild(el('div', { class: 'shf-rule' }, [cb, sp, del]));
    });
  }

  function populateBoardSelect() {
    var sel = document.getElementById('shf-board-sel');
    if (!sel) return;
    var seen = {};
    resultItems().forEach(function (li) {
      var b = itemBoard(li);
      if (b && !seen[b.fid]) seen[b.fid] = b.name;
    });
    var fids = Object.keys(seen);
    sel.textContent = '';
    var o0 = el('option', { value: '', text: fids.length ? '（选择本页出现的板块）' : '（本页没有板块信息）' });
    sel.appendChild(o0);
    fids.forEach(function (fid) {
      var o = el('option', { value: fid, text: (seen[fid] || '未名') + '（fid ' + fid + '）' });
      if (o.dataset) o.dataset.name = seen[fid] || '';
      sel.appendChild(o);
    });
  }

  function renderBadge() {
    var badge = document.getElementById('shf-badge');
    var btn = document.getElementById('shf-btn');
    if (!badge || !btn) return;
    btn.classList.toggle('shf-off', !settings.enabled);
    if (settings.enabled && lastHidden > 0 && !tempShowAll) {
      badge.textContent = String(lastHidden);
      badge.style.display = 'block';
    } else {
      badge.style.display = 'none';
    }
  }

  function renderBar() {
    var l = listRoot();
    if (!l) return;
    var bar = document.getElementById(BAR_ID);
    if (settings.enabled && lastHidden > 0) {
      if (!bar) { bar = el('div', { id: BAR_ID }); l.parentNode.insertBefore(bar, l); }
      bar.textContent = '';
      bar.appendChild(el('span', {}, [
        el('span', { text: '搜索过滤：已隐藏 ' }),
        el('b', { text: String(lastHidden) }),
        el('span', { text: ' 条' })
      ]));
      var a = el('a', { text: tempShowAll ? '恢复过滤' : '临时显示全部' });
      a.addEventListener('click', function () {
        tempShowAll = !tempShowAll;
        apply();
        if (!tempShowAll) maybeAutoRefill();
      });
      bar.appendChild(a);
      bar.classList.add('shf-show');
    } else if (bar) {
      bar.classList.remove('shf-show');
    }
  }

  /* ========== 变更监听（ajax 分页/追加时重算） ========== */
  var mo = null, moTimer = null;
  function observe() {
    var l = listRoot();
    if (!l) return;
    if (mo) mo.disconnect();
    mo = new MutationObserver(function () {
      clearTimeout(moTimer);
      moTimer = setTimeout(apply, 200);
    });
    mo.observe(l, { childList: true, subtree: true });
  }

  /* ========== 挂载 ========== */
  function tryMount(retry) {
    if (listRoot()) {
      ensureStyle(); ensureUI();
      baseCount = resultItems().length;   // 当前页原始条数 = 补位目标
      observe(); apply();
      maybeAutoRefill();
      return true;
    }
    if (retry < 20) setTimeout(function () { tryMount(retry + 1); }, 300); // 等结果区出现
    return false;
  }

  function destroy() {
    try { if (mo) mo.disconnect(); } catch (e) {}
    if (refill.cooldownTimer) { clearTimeout(refill.cooldownTimer); refill.cooldownTimer = null; }
    refill.running = false; refill.waiting = false; refill.stopReq = true;
    [UI_ROOT_ID, BAR_ID, BAR2_ID, STYLE_ID].forEach(function (id) {
      var n = document.getElementById(id); if (n) n.remove();
    });
    resultItems().forEach(function (li) { li.removeAttribute(HIDE_ATTR); });
    document.querySelectorAll('li[' + REFILL_ATTR + ']').forEach(function (n) { n.remove(); });
    try { delete window.__SHF; } catch (e) { window.__SHF = undefined; }
  }

  tryMount(0);

  /* 开发调试钩子（正式版留着也无害） */
  window.__SHF = {
    get settings() { return settings; },
    setSettings: function (obj) { settings = normalize(obj); save(); },
    apply: apply,
    countHidden: function () { return document.querySelectorAll('li[' + HIDE_ATTR + ']').length; },
    countVisible: visibleCount,
    countRefilled: function () { return document.querySelectorAll('li[' + REFILL_ATTR + ']').length; },
    boards: function () { return resultItems().map(itemBoard).filter(Boolean); },
    refillState: function () { return { running: refill.running, waiting: refill.waiting, status: refill.status, resumable: refill.resumable, page: refill.page, added: refill.added, readPages: refill.readPages }; },
    startRefill: function () { refill.userStopped = false; startRefill(true); },
    stopRefill: toggleRefill,
    destroy: destroy
  };
})();
