/* md2docx 浏览器界面 —— 纯 DOM，无第三方依赖 */
'use strict';

(function () {
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const TOKEN = params.get('t') || '';
  const LS_KEY = 'md2docx.opts';

  const S = {
    pandoc: params.get('version') || 'pandoc', // 仅用于显示；转换用哪个 pandoc 由服务端决定
    cfg: null,
    places: [],
    dir: '',
    root: '',
    files: [],
    selected: new Set(),
    jobId: null,
    es: null,
    running: false,
    results: [],
    report: '',
    out: '',
    reference: '',
    openAfter: 'folder',
    done: false,
    dropId: '',
    lastRealDir: '',
  };

  const isDropDir = (p) => /[\\/]md2docx-drop[\\/]/.test(String(p));

  /* ---------------------------- 配置持久化 ---------------------------- */

  const readLS = () => {
    try { return JSON.parse(localStorage.getItem(LS_KEY) || '{}') || {}; } catch { return {}; }
  };

  let persistTimer = 0;
  let pendingPatch = {};

  function sendPatch(patch, keepalive) {
    const url = `/api/config?t=${encodeURIComponent(TOKEN)}`;
    const body = JSON.stringify({ patch });
    if (keepalive) {
      // 页面正在卸载：带上 keepalive，保证最后一次改动真的落盘
      try { fetch(url, { method: 'POST', headers: { 'x-md2docx-token': TOKEN, 'content-type': 'application/json' }, body, keepalive: true }); } catch { /* 来不及就算了 */ }
      return;
    }
    api('/api/config', { patch }).catch(() => {});
  }

  function flushPersist() {
    if (!Object.keys(pendingPatch).length) return;
    clearTimeout(persistTimer);
    const patch = pendingPatch;
    pendingPatch = {};
    sendPatch(patch, true);
  }

  /** 先本地立刻生效，再合并写回服务端配置文件（跨会话/跨端口都留得住） */
  function persist(patch) {
    S.cfg = { ...(S.cfg || {}), ...patch };
    try { localStorage.setItem(LS_KEY, JSON.stringify({ ...readLS(), ...patch })); } catch { /* 隐私模式 */ }
    pendingPatch = { ...pendingPatch, ...patch };
    clearTimeout(persistTimer);
    persistTimer = setTimeout(flushPersist, 250);
  }

  function currentOpts() {
    return {
      outmode: document.querySelector('input[name="outmode"]:checked').value,
      out: $('outInput').value.trim(),
      conflict: document.querySelector('input[name="conflict"]:checked').value,
      recursive: $('recursive').checked,
      autoScan: $('autoScan').checked,
      reference: $('refInput').value.trim(),
      openAfter: openMode(),
      format: $('formatAfter').checked,
      lastDir: S.lastRealDir || '',
    };
  }

  const saveOpts = () => persist(currentOpts());

  const currentOut = () =>
    document.querySelector('input[name="outmode"]:checked').value === 'custom'
      ? $('outInput').value.trim()
      : '';

  const currentConflict = () => document.querySelector('input[name="conflict"]:checked').value;

  /* 转换完成后做什么：none / folder / file */
  const OPEN_MODES = ['none', 'folder', 'file'];

  const openMode = () => {
    const el = document.querySelector('input[name="openmode"]:checked');
    return el && OPEN_MODES.includes(el.value) ? el.value : 'folder';
  };

  /** 旧版本存的是布尔值：true = 打开输出文件夹，false = 不打开 */
  function setOpenMode(v) {
    const mode = v === true ? 'folder' : v === false ? 'none' : String(v || '');
    document.querySelector(`input[name="openmode"][value="${OPEN_MODES.includes(mode) ? mode : 'folder'}"]`).checked = true;
  }

  /* ------------------------------ 小工具 ------------------------------ */

  let toastTimer = 0;
  function toast(msg, kind) {
    const el = $('toast');
    el.textContent = msg;
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, kind === 'err' ? 7000 : 4000);
  }

  function setChip(el, text, kind) {
    el.textContent = text;
    el.className = 'chip tiny' + (kind ? ' ' + kind : '');
    el.hidden = false;
  }

  function setStatus(text, sub) {
    $('statusText').textContent = text;
    if (sub !== undefined) $('statusSub').textContent = sub;
  }

  /** 有失败项时状态栏标红，扫一眼就知道该不该点「重试失败项」 */
  function markFailed(n) {
    $('statusText').classList.toggle('bad', n > 0);
  }

  async function api(pathname, body) {
    const res = await fetch(pathname, {
      method: body ? 'POST' : 'GET',
      headers: { 'x-md2docx-token': TOKEN, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || res.statusText);
    return data;
  }

  const fmtKB = (kb) => (kb >= 1024 ? (kb / 1024).toFixed(2) + ' MB' : kb.toFixed(1) + ' KB');
  /** 转换后自动排版的结果：成功显示处理了多少表格/公式，失败把原因亮出来 */
  const layoutText = (layout) => {
    if (!layout) return '';
    if (!layout.ok) return ` · 排版失败（${layout.msg || '未知原因'}）`;
    const parts = [];
    if (layout.tables) parts.push(`${layout.tables} 张表`);
    if (layout.equations) parts.push(`${layout.equations} 个公式`);
    return ` · 已排版${parts.length ? `（${parts.join('·')}）` : ''}`;
  };
  const fmtTime = (ms) => {
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  const isMd = (name) => /\.(md|markdown)$/i.test(name);
  const path_base = (p) => String(p).split(/[\\/]/).pop();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const STATUS_TEXT = { new: '待生成', stale: '待更新', fresh: '已是最新' };

  /* ---------------------------- 常用位置 ---------------------------- */

  function renderPlaces() {
    const box = $('places');
    box.innerHTML = '';
    if (!S.places.length) return;
    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = '常用：';
    box.appendChild(label);
    for (const p of S.places) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = p.name;
      b.title = p.path;
      b.addEventListener('click', () => enterDir(p.path, autoScan()));
      box.appendChild(b);
    }
  }

  function renderRecent(list) {
    const box = $('recent');
    box.innerHTML = '';
    const items = (list || []).filter((p) => p && p !== S.dir).slice(0, 5);
    if (!items.length) return;
    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = '最近：';
    box.appendChild(label);
    for (const p of items) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;
      b.title = p;
      b.addEventListener('click', () => enterDir(p, autoScan()));
      box.appendChild(b);
    }
  }

  const autoScan = () => $('autoScan').checked;

  /* ---------------------------- 文件夹浏览 ---------------------------- */

  async function enterDir(target, doScan) {
    let data;
    try {
      data = await api('/api/list?path=' + encodeURIComponent(target));
    } catch (e) {
      toast('打不开这个文件夹：' + e.message, 'err');
      return;
    }
    if (!data.ok) { toast(data.error || '打不开这个文件夹', 'err'); return; }

    $('dirInput').value = data.path;
    S.dir = data.path;
    if (!isDropDir(data.path)) S.lastRealDir = data.path;
    $('browser').open = true;

    const crumbs = $('crumbs');
    crumbs.innerHTML = '';
    const sep = data.path.includes('\\') ? '\\' : '/';
    const segs = data.path.replace(/[\\/]+$/, '').split(/[\\/]+/);
    let acc = '';
    segs.forEach((seg, i) => {
      acc = i === 0 ? seg + sep : acc.replace(/[\\/]+$/, '') + sep + seg;
      const here = acc;
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = seg || here;
      b.addEventListener('click', () => enterDir(here, false));
      crumbs.appendChild(b);
      if (i < segs.length - 1) {
        const s = document.createElement('span');
        s.textContent = '›';
        crumbs.appendChild(s);
      }
    });

    const list = $('dirList');
    list.innerHTML = '';
    if (!data.dirs.length) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = '这里没有子文件夹';
      list.appendChild(li);
    }
    for (const d of data.dirs) {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button';
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = d.name;
      const count = document.createElement('span');
      count.className = 'count';
      count.textContent = d.mdCount ? `${d.mdCount}${d.many ? '+' : ''} 个 md` : '';
      b.append(name, count);
      b.addEventListener('click', () => enterDir(d.path, autoScan()));
      li.appendChild(b);
      list.appendChild(li);
    }
    $('browserNote').textContent = `当前文件夹直接有 ${data.mdCount} 个 Markdown`
      + (data.parent ? '（单点文件夹 = 进入' + (autoScan() ? '并扫描' : '，点「扫描」才扫') + '）' : '');

    if (doScan) await scan();
  }

  /* ------------------------------ 扫描 ------------------------------ */

  async function scan(opts = {}) {
    const dir = $('dirInput').value.trim();
    if (!dir) { toast('先选一个文件夹', 'warn'); return; }
    const recursive = $('recursive').checked;
    $('scanBtn').disabled = true;
    setStatus('正在扫描…', '');
    try {
      const data = await api('/api/scan', {
        dir,
        recursive,
        out: currentOut(),
        conflict: currentConflict(),
        remember: opts.remember !== false,
      });
      S.root = data.root;
      S.dir = data.root;
      if (opts.remember !== false) S.lastRealDir = data.root;
      S.files = data.files || [];
      S.selected = new Set(S.files.filter((f) => f.status !== 'fresh').map((f) => f.path));
      $('cardFiles').hidden = false;
      $('cardOptions').hidden = false;
      $('cardResult').hidden = true;
      renderFiles();
      setStatus(S.files.length ? `找到 ${S.files.length} 个 Markdown` : '没找到 Markdown', S.root);
      if (!S.files.length) toast('这个文件夹里没有 .md 文件，换个文件夹或勾上「连子文件夹」', 'warn');
      // 只记真实来源：拖拽工作副本不能写进配置（S.lastRealDir 在 drop 场景下保持上一次真实目录）
      else persist({ lastDir: S.lastRealDir || '', recursive });
    } catch (e) {
      toast('扫描失败：' + e.message, 'err');
      setStatus('就绪', '');
    } finally {
      $('scanBtn').disabled = false;
      updateStart();
    }
  }

  /* ---------------------------- 文件列表 ---------------------------- */

  const MAX_ROWS = 400;

  function visibleFiles() {
    const q = $('filter').value.trim().toLowerCase();
    return q ? S.files.filter((f) => f.rel.toLowerCase().includes(q)) : S.files;
  }

  function renderFiles() {
    const list = $('fileList');
    const rows = visibleFiles();
    list.innerHTML = '';

    for (const f of rows.slice(0, MAX_ROWS)) {
      const li = document.createElement('li');

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = S.selected.has(f.path);
      cb.addEventListener('change', () => {
        if (cb.checked) S.selected.add(f.path); else S.selected.delete(f.path);
        updateStats();
        updateStart();
      });

      const name = document.createElement('span');
      name.className = 'fname';
      name.textContent = f.rel;
      name.title = f.rel;

      const meta = document.createElement('span');
      meta.className = 'fmeta';
      meta.textContent = `${fmtKB(f.size / 1024)} · ${fmtTime(f.mtime)}`;

      const badge = document.createElement('span');
      badge.className = 'badge ' + (f.willRename ? 'new' : f.status);
      badge.textContent = f.willRename
        ? `会另存为 ${f.destRel.split(/[\\/]/).pop()}`
        : STATUS_TEXT[f.status] + (f.destExists ? `（${fmtKB(f.destKB)}）` : '');
      if (f.willRename) badge.title = `旧文件保留：${f.destRel.replace(/[^\\/]+$/, '')}${path_base(f.dest).replace(/ \(\d+\)\.docx$/, '.docx')}`;

      li.append(cb, name, meta, badge);
      li.addEventListener('click', (ev) => {
        if (ev.target === cb) return;
        cb.checked = !cb.checked;
        cb.dispatchEvent(new Event('change'));
      });
      list.appendChild(li);
    }

    if (!rows.length) {
      const li = document.createElement('li');
      li.className = 'empty muted';
      li.textContent = '没有匹配的文件';
      list.appendChild(li);
    }

    const note = $('fileNote');
    const extra = [];
    if (rows.length > MAX_ROWS) extra.push(`列表只显示前 ${MAX_ROWS} 条，勾选与转换仍按全部 ${S.files.length} 个执行`);
    if (S.files.some((f) => f.status === 'fresh')) extra.push('「已是最新」的默认不勾选；要重做请勾上它并打开「直接覆盖」');
    note.textContent = extra.join('；');
    note.hidden = !extra.length;

    updateStats();
    updateStart();
    renderRecent((S.cfg && S.cfg.recent) || []);
  }

  function updateStats() {
    const c = { new: 0, stale: 0, fresh: 0 };
    for (const f of S.files) c[f.status]++;
    $('fileStats').textContent = `共 ${S.files.length} 个 · 已选 ${S.selected.size} 个 · 待生成 ${c.new} · 待更新 ${c.stale} · 已是最新 ${c.fresh}`
      + (currentConflict() === 'rename' && S.files.some((f) => f.willRename) ? `（${S.files.filter((f) => f.willRename).length} 个会另存为新名）` : '');
  }

  function updateStart() {
    $('startBtn').disabled = S.running || S.selected.size === 0;
  }

  /* ------------------------------ 开始转换 ---------------------------- */

  async function start() {
    if (S.running) return;
    if (!S.selected.size) { toast('先勾选要转换的文件', 'warn'); return; }

    const opts = currentOpts();
    S.out = opts.outmode === 'custom' ? opts.out : '';
    S.reference = opts.reference;
    S.openAfter = opts.openAfter;
    if (opts.outmode === 'custom' && !S.out) {
      toast('「放到指定文件夹」需要填一个输出路径', 'warn');
      $('outInput').focus();
      return;
    }
    persist(opts);

    S.running = true;
    S.done = false;
    S.results = [];
    S.report = '';
    $('startBtn').disabled = true;
    $('cancelBtn').hidden = false;
    markFailed(0);
    $('cardResult').hidden = true;
    $('resultList').innerHTML = '';
    $('failBox').hidden = true;
    $('downloadLink').hidden = true;
    $('progFill').style.width = '0%';
    setStatus('正在启动…', '');

    let info;
    try {
      info = await api('/api/convert', {
        root: S.root,
        files: [...S.selected],
        out: S.out,
        conflict: opts.conflict,
        reference: S.reference,
        outmode: opts.outmode,
        openAfter: opts.openAfter,
        recursive: opts.recursive,
        format: opts.format,
      });
    } catch (e) {
      S.running = false;
      $('cancelBtn').hidden = true;
      updateStart();
      // 失败原因留在状态栏里，不要只丢一个会自动消失的 toast
      setStatus('没能开始', e.message);
      markFailed(1);
      toast('没能开始：' + e.message, 'err');
      return;
    }

    S.jobId = info.jobId;
    watch(info.jobId);
  }

  function watch(jobId) {
    const url = `/api/stream?job=${encodeURIComponent(jobId)}&t=${encodeURIComponent(TOKEN)}`;
    const es = new EventSource(url);
    S.es = es;
    const counter = { ok: 0, skipped: 0, failed: 0 };

    es.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'start') {
        setStatus(`正在转换 0/${msg.total}`, '');
      } else if (msg.type === 'file-start') {
        setStatus(`正在转换 ${msg.i + 1}/${msg.total}`, msg.rel);
        pushResult({ rel: msg.rel, status: 'run', kb: 0, ms: 0, msg: '' });
      } else if (msg.type === 'file-end') {
        if (msg.status === 'ok') counter.ok++;
        else if (msg.status === 'skipped') counter.skipped++;
        else counter.failed++;
        S.results.push(msg);
        const done = msg.i + 1;        $('progFill').style.width = `${Math.round((done / msg.total) * 100)}%`;
        setStatus(`正在转换 ${done}/${msg.total}`, `成功 ${counter.ok} · 跳过 ${counter.skipped} · 失败 ${counter.failed}`);
        markFailed(counter.failed);
        pushResult(msg);
      } else if (msg.type === 'canceled' || msg.type === 'done') {
        finish(msg, counter, msg.type === 'canceled');
      }
    };

    es.onerror = () => {
      if (S.done) { es.close(); return; }
      if (es.readyState === EventSource.CLOSED) {
        S.done = true;
        es.close();
        if (S.running) finish({ ok: counter.ok, skipped: counter.skipped, failed: counter.failed }, counter, true);
      }
    };
  }

  const ROW_LIMIT = 300;

  function pushResult(r) {
    const list = $('resultList');
    const prev = list.querySelector(`li[data-rel="${CSS.escape(r.rel)}"]`);
    if (prev) prev.remove();

    const li = document.createElement('li');
    li.dataset.rel = r.rel;

    const name = document.createElement('span');
    name.className = 'fname';
    name.textContent = r.rel;
    name.title = r.rel;

    const meta = document.createElement('span');
    meta.className = 'fmeta';
    meta.textContent = r.status === 'ok'
      ? `${fmtKB(r.kb)} · ${(r.ms / 1000).toFixed(1)}s` + (r.renamed ? ` · 另存为 ${r.destRel.split(/[\\/]/).pop()}` : '') + layoutText(r.layout)
      : r.status === 'skipped' ? '跳过'
        : r.status === 'failed' ? (r.msg || '失败') : '';

    const map = { ok: ['ok', '已完成'], skipped: ['', '已跳过'], failed: ['err', '失败'], run: ['run', '转换中'] };
    const [cls, text] = map[r.status] || ['', ''];
    const badge = document.createElement('span');
    badge.className = 'badge ' + cls;
    badge.textContent = text;

    li.append(name, meta);
    // 生成好的（以及已存在被跳过的）都能单独打开，失败项没有产物可开
    if (r.dest && (r.status === 'ok' || r.status === 'skipped')) {
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'ghost tiny-btn';
      openBtn.textContent = '打开';
      openBtn.title = '用系统默认程序打开：' + r.dest;
      openBtn.addEventListener('click', async () => {
        openBtn.disabled = true;
        try { await api('/api/open', { path: r.dest }); }
        catch (e) { toast(`打不开 ${path_base(r.dest)}：${e.message}`, 'err'); }
        openBtn.disabled = false;
      });
      li.append(openBtn);
    }
    li.append(badge);
    list.appendChild(li);
    while (list.children.length > ROW_LIMIT) list.firstElementChild.remove();
    li.scrollIntoView({ block: 'nearest' });
  }

  function finish(msg, counter, canceled) {
    S.done = true;
    S.running = false;
    if (S.es) { S.es.close(); S.es = null; }
    $('cancelBtn').hidden = true;
    updateStart();
    if (!canceled) $('progFill').style.width = '100%';
    S.report = msg.report || '';

    setStatus(canceled ? '已停止' : '全部完成',
      `成功 ${msg.ok ?? counter.ok} · 跳过 ${msg.skipped ?? counter.skipped} · 失败 ${msg.failed ?? counter.failed}`
      + (msg.secs ? ` · 用时 ${msg.secs}s` : ''));
    markFailed(msg.failed ?? counter.failed);

    const tiles = [
      ['ok', msg.ok ?? counter.ok, '成功'],
      ['warn', msg.skipped ?? counter.skipped, '跳过'],
      [msg.failed ? 'err' : '', msg.failed ?? counter.failed, '失败'],
      ['', S.selected.size, '本次勾选'],
    ];
    const box = $('summary');
    box.innerHTML = '';
    for (const [cls, value, label] of tiles) {
      const d = document.createElement('div');
      d.className = 'tile ' + cls;
      const b = document.createElement('b');
      b.textContent = String(value);
      const s = document.createElement('span');
      s.textContent = label;
      d.append(b, s);
      box.appendChild(d);
    }

    const fails = S.results.filter((r) => r.status === 'failed');
    if (fails.length) {
      $('failBox').hidden = false;
      $('failText').textContent = fails.map((f) => `${f.rel}\n    ${f.msg}`).join('\n');
    }

    $('cleanDropBtn').hidden = !S.dropId;
    const retriable = S.results.filter((r) => r.status === 'failed' && r.path);
    $('retryBtn').hidden = !retriable.length;
    $('retryBtn').textContent = retriable.length ? `重试失败项（${retriable.length}）` : '重试失败项';
    const converted = convertedFiles();
    $('openFilesBtn').hidden = !converted.length;
    $('openFilesBtn').textContent = `打开转换后的文件（${converted.length}）`;
    $('cardResult').hidden = false;
    if (S.report) {
      $('downloadLink').hidden = false;
      $('downloadLink').href = `/api/report?job=${encodeURIComponent(S.jobId)}&t=${encodeURIComponent(TOKEN)}`;
    }
    if (!canceled) {
      toast(`转换完成：成功 ${msg.ok ?? counter.ok}，失败 ${msg.failed ?? counter.failed}`, msg.failed ? 'warn' : '');
      if (S.openAfter === 'folder') reveal();
      else if (S.openAfter === 'file') openConverted(converted);
    }
  }

  /** 这一批真正生成出来的 .docx（跳过的不算：那是旧文件，不是这次转出来的） */
  const convertedFiles = () => S.results.filter((r) => r.status === 'ok' && r.dest).map((r) => r.dest);

  const OPEN_MAX = 8;   // 一次全开出去会拖住 Word，多出来的留给结果列表里的「打开」

  /** 让系统默认程序一个个打开这些 .docx */
  async function openConverted(targets) {
    const list = targets || convertedFiles();
    if (!list.length) return;
    const batch = list.slice(0, OPEN_MAX);
    for (const p of batch) {
      try { await api('/api/open', { path: p }); }
      catch (e) { toast(`打不开 ${path_base(p)}：${e.message}`, 'err'); continue; }
      await sleep(150);   // 错开一点，别让系统同时拉起一堆 Word
    }
    if (list.length > batch.length) {
      toast(`已打开前 ${batch.length} 个（共 ${list.length} 个），其余在结果列表里逐个点「打开」`, 'warn');
    }
  }

  /** 只重跑本批失败的那几个（清障害后再点，就是常规补救手段） */
  function retryFailed() {
    const failed = S.results.filter((r) => r.status === 'failed' && r.path).map((r) => r.path);
    if (!failed.length) { toast('本批没有失败项', 'warn'); return; }
    S.selected = new Set(failed);
    $('cardFiles').hidden = false;
    renderFiles();
    toast(`只重试 ${failed.length} 个失败项`);
    start();
  }

  async function reveal() {
    const target = S.out || S.root;
    if (!target) return;
    try {
      await api('/api/reveal', { path: target });
    } catch (e) {
      toast('打不开文件夹：' + e.message, 'err');
    }
  }

  /* ------------------------------ 选项校验 ---------------------------- */

  function setOutMode(mode) {
    document.querySelector(`input[name="outmode"][value="${mode}"]`).checked = true;
    const custom = mode === 'custom';
    $('outInput').disabled = !custom;
    if (custom) $('outInput').focus();
  }

  function setConflict(mode) {
    const v = ['skip', 'rename', 'overwrite'].includes(mode) ? mode : 'skip';
    document.querySelector(`input[name="conflict"][value="${v}"]`).checked = true;
  }

  async function checkPath(input, chip, kind) {
    const v = input.value.trim();
    if (!v) { chip.hidden = true; return; }
    try {
      const d = await api('/api/check?path=' + encodeURIComponent(v));
      if (!d.exists) { setChip(chip, '找不到这个路径', 'err'); return; }
      if (kind === 'docx' && !d.docx) { setChip(chip, '不是 .docx 文件', 'err'); return; }
      if (kind === 'dir' && !d.dir) { setChip(chip, '这不是文件夹', 'err'); return; }
      setChip(chip, kind === 'docx' ? `样式文件可用（${fmtKB(d.kb)}）` : '输出位置可用', 'ok');
    } catch (e) {
      setChip(chip, '检查失败：' + e.message, 'err');
    }
  }

  async function makeReference() {
    $('refMakeBtn').disabled = true;
    try {
      const dir = $('outInput').value.trim() || S.root || S.dir;
      const r = await api('/api/make-reference', { dir });
      $('refInput').value = r.path;
      setChip($('refCheck'), `已生成（${fmtKB(r.kb)}），可在 Word 里改样式`, 'ok');
      persist({ reference: r.path });
      toast('样式模板已生成：' + r.path);
    } catch (e) {
      toast('生成失败：' + e.message, 'err');
    } finally {
      $('refMakeBtn').disabled = false;
    }
  }

  /* -------------------------- 拖拽 / 文件选择 -------------------------- */

  let dragDepth = 0;
  let dragWatchdog = 0;

  const hasFiles = (e) => !!(e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files'));

  function showOverlay(on) {
    $('dropOverlay').hidden = !on;
    $('dropZone').classList.toggle('hot', on);
    // 拖拽中途切窗口/取消时 dragleave 不一定到，加个看门狗免得提示层挂在那儿
    clearTimeout(dragWatchdog);
    if (on) dragWatchdog = setTimeout(() => { dragDepth = 0; showOverlay(false); }, 1500);
  }

  async function readEntries(reader) {
    const all = [];
    for (;;) {
      const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
      if (!batch.length) return all;
      all.push(...batch);
    }
  }

  async function walkEntry(entry, prefix, acc) {
    if (!entry) return;
    if (entry.isFile) {
      if (!isMd(entry.name)) return;
      const file = await new Promise((res, rej) => entry.file(res, rej));
      acc.push({ file, rel: prefix + entry.name });
    } else if (entry.isDirectory) {
      for (const child of await readEntries(entry.createReader())) {
        await walkEntry(child, prefix + entry.name + '/', acc);
      }
    }
  }

  async function handleDrop(dt) {
    if (!dt) return;
    const acc = [];
    const entries = [];
    if (dt.items && dt.items.length) {
      for (const it of dt.items) {
        const e = it.webkitGetAsEntry && it.webkitGetAsEntry();
        if (e) entries.push(e);
      }
    }
    try {
      if (entries.length) {
        for (const e of entries) await walkEntry(e, '', acc);
      } else {
        for (const f of dt.files || []) if (isMd(f.name)) acc.push({ file: f, rel: f.name });
      }
    } catch (e) {
      toast('读取拖入的内容失败：' + e.message, 'err');
      return;
    }
    if (!acc.length) {
      toast('只接收 .md 文件；拖整个文件夹时会自动找出里面的 Markdown', 'warn');
      return;
    }
    await uploadPicked(acc);
  }

  async function uploadPicked(picked) {
    let id = '';
    let dir = '';
    setStatus('正在接收拖入的文件…', '');
    try {
      for (let i = 0; i < picked.length; i++) {
        setStatus(`正在接收 ${i + 1}/${picked.length}`, picked[i].rel);
        const q = new URLSearchParams({ name: picked[i].rel, t: TOKEN });
        if (id) q.set('id', id);
        const res = await fetch('/api/upload?' + q.toString(), {
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream' },
          body: picked[i].file,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || res.statusText);
        id = data.id;
        dir = data.dir;
      }
    } catch (e) {
      setStatus('就绪', '');
      toast('接收失败：' + e.message, 'err');
      return;
    }

    S.dropId = id;
    $('dirInput').value = dir;
    S.dir = dir;
    $('recursive').checked = true;
    // 拖进来的只是工作副本，输出必须另选一个文件夹
    if (!$('outInput').value.trim()) {
      const desktop = S.places.find((p) => p.name === '桌面') || S.places.find((p) => p.name === '主目录');
      if (desktop) $('outInput').value = desktop.path;
    }
    setOutMode('custom');
    checkPath($('outInput'), $('outCheck'), 'dir');
    toast(`已接收 ${picked.length} 个 Markdown，请确认输出文件夹`);
    await scan({ remember: false });
    // 只记住“改成了指定目录”，自动兜底的桌面路径不算用户的选择
    persist({ outmode: 'custom' });
  }

  /* ---------------------------- 页面存活信号 ---------------------------- */

  /** 与界面服务保持一条长连接；断开即代表这个页面关了，服务会跟着结束 */
  function connectLive() {
    let closed = false;
    let es = null;

    const open = () => {
      if (closed) return;
      es = new EventSource(`/api/live?t=${encodeURIComponent(TOKEN)}`);
      // 连接断了交给浏览器自己重连；页面正在卸载时不再重连
      es.onerror = () => { if (closed) es.close(); };
    };

    const bye = () => {
      closed = true;
      flushPersist();   // 把来不及落盘的设置改动带出去
      if (es) { es.close(); es = null; }
    };
    window.addEventListener('pagehide', bye);
    window.addEventListener('beforeunload', bye);
    open();
  }

  /* -------------------------------- 绑定 ----------------------------- */

  function bind() {
    $('pandocChip').textContent = '转换引擎：' + S.pandoc;

    $('scanBtn').addEventListener('click', () => scan());
    $('dirInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') scan(); });
    $('dirInput').addEventListener('input', () => { $('scanBtn').disabled = !$('dirInput').value.trim(); });
    $('upBtn').addEventListener('click', () => {
      const cur = $('dirInput').value.trim();
      if (!cur) return;
      const parent = cur.replace(/[\\/]+$/, '').replace(/[\\/][^\\/]*$/, '');
      enterDir(parent || cur, false);
    });

    $('recursive').addEventListener('change', () => { if (S.root && !String(S.root).includes('md2docx-drop')) scan(); else saveOpts(); });
    $('autoScan').addEventListener('change', () => {
      saveOpts();
      toast(autoScan() ? '选好文件夹将自动扫描' : '已改为：只在点「扫描」时扫描');
    });
    $('filter').addEventListener('input', renderFiles);

    for (const b of document.querySelectorAll('[data-select]')) {
      b.addEventListener('click', () => {
        const mode = b.dataset.select;
        if (mode === 'all') S.selected = new Set(S.files.map((f) => f.path));
        else if (mode === 'none') S.selected = new Set();
        else S.selected = new Set(visibleFiles().filter((f) => f.status !== 'fresh').map((f) => f.path));
        renderFiles();
      });
    }

    for (const r of document.querySelectorAll('input[name="outmode"]')) {
      r.addEventListener('change', () => {
        const custom = document.querySelector('input[name="outmode"]:checked').value === 'custom';
        $('outInput').disabled = !custom;
        if (custom) $('outInput').focus();
        else if (S.files.length) scan();
        saveOpts();
      });
    }
    for (const r of document.querySelectorAll('input[name="conflict"]')) {
      r.addEventListener('change', () => {
        saveOpts();
        // 目标名会变（会写成“名称 (2).docx”），列表得重扫一遍才对得上
        if (S.files.length && S.root && !String(S.root).includes('md2docx-drop')) scan();
        toast(currentConflict() === 'rename' ? '已存在时将另存为「名称 (2).docx」，旧文件保留'
          : currentConflict() === 'overwrite' ? '已存在时将直接覆盖' : '已存在时将跳过不动');
      });
    }
    $('outInput').addEventListener('blur', () => { checkPath($('outInput'), $('outCheck'), 'dir'); saveOpts(); });
    $('refInput').addEventListener('blur', () => { checkPath($('refInput'), $('refCheck'), 'docx'); saveOpts(); });
    $('refMakeBtn').addEventListener('click', makeReference);
    for (const r of document.querySelectorAll('input[name="openmode"]')) {
      r.addEventListener('change', () => {
        saveOpts();
        const mode = openMode();
        toast(mode === 'file' ? '转换完成后会用系统默认程序打开生成的 .docx'
          : mode === 'folder' ? '转换完成后打开输出文件夹' : '转换完成后什么都不打开');
      });
    }
    $('formatAfter').addEventListener('change', () => {
      saveOpts();
      toast($('formatAfter').checked
        ? '转换后会按笔记版式排一遍（表格网格 / 窄页边距 / 字体 / 单倍行距 / 全正体）'
        : '已关闭自动排版，docx 保持 pandoc 的原样');
    });
    $('forgetBtn').addEventListener('click', forget);

    $('startBtn').addEventListener('click', start);
    $('cancelBtn').addEventListener('click', async () => {
      if (!S.jobId) return;
      $('cancelBtn').disabled = true;
      try { await api('/api/cancel', { jobId: S.jobId }); } catch (e) { toast(e.message, 'err'); }
      $('cancelBtn').disabled = false;
    });

    $('revealBtn').addEventListener('click', reveal);
    $('copyBtn').addEventListener('click', async () => {
      if (!S.report) { toast('还没有报告', 'warn'); return; }
      try {
        await navigator.clipboard.writeText(S.report);
        toast('报告已复制到剪贴板');
      } catch {
        toast('浏览器不允许自动复制，请用「下载报告」', 'warn');
      }
    });
    $('againBtn').addEventListener('click', () => {
      $('cardResult').hidden = true;
      $('progFill').style.width = '0%';
      setStatus('就绪', '');
      updateStart();
    });
    $('retryBtn').addEventListener('click', retryFailed);
    $('cleanDropBtn').addEventListener('click', async () => {
      if (!S.dropId) return;
      const id = S.dropId;
      try {
        await api('/api/drop/cleanup', { id });
        S.dropId = '';
        $('cleanDropBtn').hidden = true;
        toast('工作副本已清理');
      } catch (e) {
        toast('清理失败：' + e.message, 'err');
      }
    });

    // 拖拽：整个窗口都能接收
    window.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth++;
      showOverlay(true);
    });
    window.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      showOverlay(true);
    });
    window.addEventListener('dragleave', (e) => {
      if (!hasFiles(e)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth) showOverlay(false);
    });
    window.addEventListener('drop', (e) => {
      dragDepth = 0;
      showOverlay(false);
      if (!hasFiles(e)) return;
      e.preventDefault();
      handleDrop(e.dataTransfer);
    });
    window.addEventListener('dragend', () => { dragDepth = 0; showOverlay(false); });
    window.addEventListener('blur', () => { dragDepth = 0; showOverlay(false); });

    const pickFiles = $('pickFiles');
    const pickDir = $('pickDir');
    $('dropZone').addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      pickFiles.click();
    });
    $('pickDirBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      pickDir.click();
    });
    for (const input of [pickFiles, pickDir]) {
      input.addEventListener('change', async () => {
        const picked = [];
        for (const f of input.files || []) {
          const rel = f.webkitRelativePath || f.name;
          if (isMd(rel)) picked.push({ file: f, rel });
        }
        input.value = '';
        if (!picked.length) { toast('这批文件里没有 .md', 'warn'); return; }
        await uploadPicked(picked);
      });
    }

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); start(); }
      if (e.key === 'Escape' && S.running) $('cancelBtn').click();
    });
  }

  async function forget() {    try {
      const r = await api('/api/config/forget', {});
      S.cfg = r.config || {};
      try { localStorage.removeItem(LS_KEY); } catch { /* 忽略 */ }
      toast('已清除记住的设置');
      $('configNote').textContent = '设置已重置，下次操作会重新开始记';
    } catch (e) {
      toast('清除失败：' + e.message, 'err');
    }
  }

  /* ------------------------------- 初始化 ---------------------------- */

  function applyConfig(cfg) {
    const saved = readLS();
    const base = cfg || saved;

    $('recursive').checked = !!base.recursive;
    $('autoScan').checked = base.autoScan !== false;
    const conflict = ['skip', 'rename', 'overwrite'].includes(base.conflict) ? base.conflict
      : base.force ? 'overwrite' : 'skip';
    setConflict(conflict);
    setOpenMode(base.openAfter);
    $('formatAfter').checked = base.format !== false;
    setOutMode(base.outmode === 'custom' ? 'custom' : 'same');
    if (base.out) $('outInput').value = base.out;
    if (base.reference) $('refInput').value = base.reference;
    if (base.lastDir) $('dirInput').value = base.lastDir;

    // 命令行/链接给的值优先级最高
    if (params.get('recursive') === '1') $('recursive').checked = true;
    if (params.get('force') === '1') setConflict('overwrite');
    if (params.get('conflict')) setConflict(params.get('conflict'));
    if (params.get('format') === '0') $('formatAfter').checked = false;
    else if (params.get('format') === '1') $('formatAfter').checked = true;
    if (params.get('out')) { $('outInput').value = params.get('out'); setOutMode('custom'); }
    if (params.get('reference')) $('refInput').value = params.get('reference');
    if (params.get('dir')) $('dirInput').value = params.get('dir');
  }

  async function init() {
    bind();
    connectLive();
    let cfg = null;
    try {
      const data = await api('/api/bootstrap');
      S.places = data.places || [];
      cfg = data.config || null;
      S.cfg = cfg || {};
      renderPlaces();
      renderRecent(data.recent);
      $('configNote').textContent = `这些设置会自动记住（${data.configPath}）`;
    } catch (e) {
      toast('读取常用位置失败：' + e.message, 'err');
    }
    applyConfig(cfg);

    if ($('refInput').value.trim()) checkPath($('refInput'), $('refCheck'), 'docx');

    const dir = $('dirInput').value.trim();
    if (dir) await enterDir(dir, autoScan());
    else await enterDir(S.dir || '', false);
  }

  init();
})();
