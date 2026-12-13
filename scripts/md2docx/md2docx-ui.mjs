/**
 * md2docx-ui.mjs —— md2docx 的浏览器界面后端（本机 127.0.0.1，零第三方依赖）
 *
 * 只做三件事：列目录、按需扫 md、跑 pandoc 并把进度推给页面。
 * 接口全部要求一次性令牌（页面 URL 里带 ?t=…），且只监听回环地址。
 */

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  HERE,
  MD_EXT,
  CONFIG_PATH,
  CONFLICT_MODES,
  OPEN_MODES,
  collectMarkdown,
  computeDest,
  describeFile,
  forgetConfig,
  makeReferenceDoc,
  pandocVersion,
  readConfig,
  rememberConfig,
  convertOne,
} from './md2docx.mjs';
import { describeLayout } from './md2docx-layout.mjs';

const ASSETS = {
  '/': ['md2docx-ui.html', 'text/html; charset=utf-8'],
  '/app.css': ['md2docx-ui.css', 'text/css; charset=utf-8'],
  '/app.js': ['md2docx-ui.js', 'text/javascript; charset=utf-8'],
};

const MAX_BODY = 4 << 20;
const MAX_UPLOAD = 32 << 20;
const jobs = new Map();
const drops = new Map();
const DROP_ROOT = path.join(os.tmpdir(), 'md2docx-drop');
// 页面存活信号：每个打开的页面一条 SSE 长连接。路由（handleApi）和 startUi 里的
// 收摊定时器要共用同一份，所以放在模块级 —— 以前这两处各自持有，路由那侧直接抛
// ReferenceError，浏览器连上来也永远记不上。
const live = new Set();
let sawPage = false;   // 有过页面连上来吗
let idleSince = 0;     // 页面全关之后从什么时候开始算

/* ------------------------------ 小工具 -------------------------------- */

const json = (res, code, data) => {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store' });
  res.end(body);
};

const fail = (res, code, msg) => json(res, code, { error: msg });

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      try { resolve(JSON.parse(text)); } catch { reject(new Error('请求体不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

function readRaw(req, limit = MAX_UPLOAD) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('文件太大，单个文件请控制在 32 MB 以内')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/* --------------------------- 拖拽工作副本 --------------------------- */

const dropDir = (id) => path.join(DROP_ROOT, id);

/** 只留安全的相对路径，挡掉盘符、上级目录与空段 */
function safeRel(name) {
  return String(name)
    .replace(/\\/g, '/')
    .split('/')
    .filter((p) => p && p !== '.' && p !== '..' && !/^[a-zA-Z]:$/.test(p))
    .join('/');
}

function moveDropDir(id) {
  const dir = dropDir(id);
  // 只删自己造的那个前缀目录
  if (!path.resolve(dir).startsWith(path.resolve(DROP_ROOT) + path.sep)) return false;
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 已没了 */ }
  drops.delete(id);
  return true;
}

/** 上次进程被硬杀（关窗口/任务管理器）时会留下工作副本，启动时清掉旧的 */
function sweepDropRoot(maxAgeMs = 3600 * 1000) {
  let names = [];
  try { names = fs.readdirSync(DROP_ROOT); } catch { return 0; }
  let n = 0;
  const now = Date.now();
  for (const name of names) {
    const dir = path.join(DROP_ROOT, name);
    try {
      if (now - fs.statSync(dir).mtimeMs < maxAgeMs) continue;
      fs.rmSync(dir, { recursive: true, force: true });
      n++;
    } catch { /* 删不掉就算了 */ }
  }
  return n;
}

function windowsDrives() {
  if (process.platform !== 'win32') return [];
  const out = [];
  for (let i = 65; i <= 90; i++) {
    const root = `${String.fromCharCode(i)}:\\`;
    try { if (fs.existsSync(root)) out.push({ name: `${String.fromCharCode(i)}:`, path: root }); } catch { /* 跳过 */ }
  }
  return out;
}

function homeDirs() {
  const home = os.homedir();
  const cands = [
    ['主目录', home],
    ['桌面', path.join(home, 'Desktop')],
    ['下载', path.join(home, 'Downloads')],
    ['文档', path.join(home, 'Documents')],
    ['脚本所在目录', HERE],
  ];
  return cands.filter(([, p]) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } })
    .map(([name, p]) => ({ name, path: p }));
}

/** 数 md 个数：深度受限 + 带时间预算，避免大盘拖慢界面 */
function countMd(dir, maxDepth, budgetMs = 250) {
  const deadline = Date.now() + budgetMs;
  let n = 0;
  let truncated = false;
  const walk = (d, depth) => {
    if (truncated) return;
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (truncated || Date.now() > deadline) { truncated = true; return; }
      if (e.name.startsWith('.')) continue;
      if (e.isFile()) { if (MD_EXT.test(e.name)) n++; }
      else if (e.isDirectory() && depth < maxDepth && !['node_modules'].includes(e.name)) walk(path.join(d, e.name), depth + 1);
    }
  };
  walk(dir, 0);
  return { n, truncated };
}

/* ------------------------------ 目录浏览 ------------------------------ */

function listDir(target) {
  const dir = path.resolve(target);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return { ok: false, error: `打不开这个文件夹：${e.code || e.message}` };
  }
  const dirs = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => {
      const p = path.join(dir, e.name);
      const { n, truncated } = countMd(p, 4);
      return { name: e.name, path: p, mdCount: n, many: truncated };
    })
    .sort((a, b) => b.mdCount - a.mdCount || a.name.localeCompare(b.name, 'zh'));
  const parent = path.dirname(dir);
  const self = countMd(dir, 1);
  return {
    ok: true,
    path: dir,
    name: path.basename(dir) || dir,
    parent: parent === dir ? null : parent,
    dirs,
    mdCount: self.n,
    drives: windowsDrives(),
  };
}

/* ------------------------------ 转换任务 ------------------------------ */

function emit(job, ev) {
  job.events.push(ev);
  const line = `data: ${JSON.stringify(ev)}\n\n`;
  for (const sub of job.subs) {
    try { sub.write(line); } catch { /* 断开的连接 */ }
  }
}

function reportText(job, root) {
  const o = job.opts;
  const lines = [];
  lines.push('md → docx 转换报告');
  lines.push(`时间：${new Date(job.startedAt).toLocaleString('zh-CN')}`);
  lines.push(`来源：${root}`);
  lines.push(`输出：${o.out || '与源文件同目录'}`);
  if (o.reference) lines.push(`参考样式：${o.reference}`);
  lines.push(`结果：成功 ${job.ok} · 跳过 ${job.skipped} · 失败 ${job.failed.length} · 用时 ${((job.endedAt - job.startedAt) / 1000).toFixed(1)}s`);
  const MODE_TEXT = { skip: '已存在就跳过', rename: '已存在就自动重命名', overwrite: '已存在就覆盖' };
  lines.push(`已存在时：${MODE_TEXT[job.opts.conflict] || job.opts.conflict}`);
  lines.push(`自动排版：${job.opts.format === false ? '关' : '开（表格网格 / 窄页边距 / vivo Sans SC VF + Times New Roman / 单倍行距 / 全正体）'}`);
  lines.push('');
  lines.push('明细：');
  for (const r of job.results) {
    const tag = r.status === 'ok' ? '成功' : r.status === 'skipped' ? '跳过' : '失败';
    const extra = r.status === 'ok'
      ? `${String(r.kb).padStart(7)} KB${r.renamed ? `  → ${r.destRel}（重命名）` : ''}${r.layout ? `  · ${describeLayout(r.layout)}` : ''}`
      : r.msg || '';
    lines.push(`  [${tag}] ${r.rel}  ${extra}`);
  }
  return lines.join('\n');
}

async function runJob(job, root) {
  const o = job.opts;
  const total = job.files.length;
  emit(job, { type: 'start', total, out: o.out || '', startedAt: job.startedAt });
  for (let i = 0; i < total; i++) {
    if (job.canceled) break;
    const src = job.files[i];
    const dest = computeDest(src, root, o.out || '');
    const rel = path.relative(root, src);
    emit(job, { type: 'file-start', i, total, rel, destRel: path.relative(root, dest) });
    const r = await convertOne({
      pandoc: o.pandoc,
      src,
      dest,
      reference: o.reference,
      conflict: o.conflict,
      format: o.format !== false,
      onChild: (c) => { job.child = c; },
    });
    job.child = null;
    if (r.status === 'ok') job.ok++;
    else if (r.status === 'skipped') job.skipped++;
    else job.failed.push({ rel, msg: r.msg });
    const realDest = r.dest || dest;
    // dest 是绝对路径：页面上的「打开」按钮要拿它去调 /api/open
    const row = { i, rel, path: src, dest: realDest, destRel: path.relative(root, realDest), renamed: !!r.renamed, status: r.status, kb: r.kb || 0, ms: r.ms, msg: r.msg || '', layout: r.layout || null };
    job.results.push(row);
    emit(job, { type: 'file-end', total, ...row });
  }
  job.endedAt = Date.now();
  job.report = reportText(job, root);
  if (job.canceled) {
    emit(job, { type: 'canceled', ok: job.ok, skipped: job.skipped, failed: job.failed.length, report: job.report });
  } else {
    emit(job, {
      type: 'done',
      ok: job.ok,
      skipped: job.skipped,
      failed: job.failed.length,
      secs: +((job.endedAt - job.startedAt) / 1000).toFixed(1),
      out: o.out || '',
      report: job.report,
    });
  }
  for (const sub of job.subs) { try { sub.end(); } catch { /* 忽略 */ } }
  job.subs.clear();
}

/* --------------------------------- 路由 ------------------------------- */

/**
 * 交给系统去打开一个路径：文件夹交给文件管理器，文件交给它的默认程序（.docx 通常就是 Word）。
 * Windows 上都不经过 cmd —— cmd 会把路径/地址里的 & 当命令分隔符拆开，参数会丢。
 */
function launch(p, isDir) {
  const detached = { detached: true, stdio: 'ignore', windowsHide: true };
  let child;
  if (process.platform === 'win32') {
    // 文件走 FileProtocolHandler，等价于在资源管理器里双击（explorer.exe 对文件不一定认）
    child = isDir
      ? spawn('explorer.exe', [p], detached)
      : spawn('rundll32.exe', ['url.dll,FileProtocolHandler', p], detached);
  } else {
    child = spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [p], detached);
  }
  // 拉不起来（比如没有 xdg-open）只当这次没打开，别把服务带崩
  child.on('error', () => { /* 页面那边会看到失败 */ });
  child.unref();
}

/** 打开这个路径本身：文件夹 → 文件管理器，文件 → 它的默认程序（.docx 通常就是 Word） */
function openTarget(target) {
  const p = path.resolve(String(target || ''));
  let st;
  try { st = fs.statSync(p); } catch { return { ok: false, error: `找不到这个路径：${p}` }; }
  try {
    launch(p, st.isDirectory());
    return { ok: true, path: p, dir: st.isDirectory() };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** 定位到所在文件夹：给文件就开它所在的目录 */
function reveal(target) {
  const p = path.resolve(target);
  const dir = (() => { try { return fs.statSync(p).isDirectory() ? p : path.dirname(p); } catch { return p; } })();
  try {
    launch(dir, true);
    return { ok: true, path: dir };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function handleApi(req, res, url, token, session) {
  const provided = req.headers['x-md2docx-token'] || url.searchParams.get('t');
  if (provided !== token) return fail(res, 403, '会话令牌不匹配，请刷新页面');
  const route = url.pathname;

  if (req.method === 'GET' && route === '/api/bootstrap') {
    const cfg = readConfig();
    return json(res, 200, {
      pandoc: url.searchParams.get('version') || '',
      cwd: HERE,
      sep: path.sep,
      places: [...homeDirs(), ...windowsDrives()],
      config: cfg,
      configPath: CONFIG_PATH,
      recent: cfg.recent,
      defaults: {
        dir: cfg.lastDir && fs.existsSync(cfg.lastDir) ? path.resolve(cfg.lastDir) : '',
        out: cfg.out || '',
        reference: cfg.reference || '',
        recursive: !!cfg.recursive,
        force: !!cfg.force,
        format: cfg.format !== false,
      },
    });
  }

  if (req.method === 'POST' && route === '/api/config') {
    const body = await readBody(req);
    const cfg = rememberConfig(body && typeof body.patch === 'object' && body.patch ? body.patch : {});
    return json(res, 200, { ok: true, config: cfg });
  }

  if (req.method === 'POST' && route === '/api/config/forget') {
    return json(res, 200, { ok: true, config: forgetConfig() });
  }

  if (req.method === 'GET' && route === '/api/list') {
    const target = url.searchParams.get('path') || HERE;
    return json(res, 200, listDir(target));
  }

  if (req.method === 'GET' && route === '/api/check') {
    const target = url.searchParams.get('path') || '';
    if (!target) return json(res, 200, { exists: false });
    try {
      const s = fs.statSync(target);
      return json(res, 200, {
        exists: true,
        dir: s.isDirectory(),
        kb: +(s.size / 1024).toFixed(1),
        docx: s.isFile() && /\.docx$/i.test(target),
      });
    } catch {
      return json(res, 200, { exists: false });
    }
  }

  if (req.method === 'POST' && route === '/api/scan') {
    const body = await readBody(req);
    const root = path.resolve(String(body.dir || ''));
    let st;
    try { st = fs.statSync(root); } catch { return fail(res, 400, `找不到这个路径：${root}`); }
    if (!st.isDirectory()) return fail(res, 400, '请给一个文件夹（单个文件请放进文件夹里一起扫）');
    const out = body.out ? path.resolve(String(body.out)) : '';
    const conflict = CONFLICT_MODES.includes(body.conflict) ? body.conflict : 'skip';
    const files = collectMarkdown(root, !!body.recursive).map((f) => describeFile(f, root, out, conflict));
    // 扫过的位置本身就是有效配置，直接记住；拖拽产生的工作副本不写入配置
    const remember = body.remember !== false;
    if (remember) rememberConfig({ lastDir: root, recursive: !!body.recursive, out, conflict });
    return json(res, 200, { root, out, recursive: !!body.recursive, files });
  }

  if (req.method === 'POST' && route === '/api/convert') {
    const body = await readBody(req);
    const root = path.resolve(String(body.root || ''));
    const list = Array.isArray(body.files) ? body.files : [];
    if (!list.length) return fail(res, 400, '没有勾选任何文件');
    const files = [];
    for (const f of list) {
      const p = path.resolve(String(f));
      if (!MD_EXT.test(p)) continue;
      try { if (!fs.statSync(p).isFile()) continue; } catch { continue; }
      files.push(p);
    }
    if (!files.length) return fail(res, 400, '勾选的文件都不可用，请重新扫描');
    const out = body.out ? path.resolve(String(body.out)) : '';
    const reference = body.reference ? path.resolve(String(body.reference)) : '';
    const conflict = CONFLICT_MODES.includes(body.conflict) ? body.conflict : 'skip';   // 得在 rememberConfig 之前声明
    const openAfter = OPEN_MODES.includes(body.openAfter) ? body.openAfter : 'folder';
    const format = body.format !== false;
    if (reference) {
      if (!/\.docx$/i.test(reference)) return fail(res, 400, '参考样式文档要选 .docx 文件');
      if (!fs.existsSync(reference)) return fail(res, 400, `参考样式文档不存在：${reference}`);
    }
    // 拖拽工作副本的路径不写进配置，避免把临时目录记成「上次用的位置」
    const isDrop = path.resolve(root).startsWith(path.resolve(DROP_ROOT) + path.sep);
    rememberConfig({
      ...(isDrop ? {} : { lastDir: root }),
      out,
      reference,
      conflict,
      recursive: !!body.recursive,
      outmode: body.outmode === 'custom' ? 'custom' : 'same',
      openAfter,
      format,
    });
    const id = crypto.randomBytes(6).toString('hex');
    const job = {
      id,
      files,
      opts: { out, reference, force: conflict === 'overwrite', conflict, pandoc: session.pandoc, format },
      ok: 0,
      skipped: 0,
      failed: [],
      results: [],
      events: [],
      subs: new Set(),
      canceled: false,
      child: null,
      startedAt: Date.now(),
      endedAt: 0,
      report: '',
    };
    jobs.set(id, job);
    runJob(job, root).catch((e) => {
      job.endedAt = Date.now();
      emit(job, { type: 'done', ok: job.ok, skipped: job.skipped, failed: job.failed.length + 1, secs: 0, out, report: `任务中断：${e.message}` });
    });
    return json(res, 200, { jobId: id, total: files.length });
  }

  if (req.method === 'POST' && route === '/api/upload') {
    const rel = safeRel(url.searchParams.get('name') || '');
    if (!rel || !MD_EXT.test(rel)) return fail(res, 400, '只接收 .md / .markdown 文件');
    let id = String(url.searchParams.get('id') || '');
    if (id && !drops.has(id)) return fail(res, 404, '这批文件已过期，请重新拖入');
    if (!id) {
      id = crypto.randomBytes(5).toString('hex');
      drops.set(id, { files: 0, bytes: 0, createdAt: Date.now() });
    }
    const base = dropDir(id);
    const dest = path.join(base, rel);
    if (!path.resolve(dest).startsWith(path.resolve(base) + path.sep)) return fail(res, 400, '文件名不合法');
    const buf = await readRaw(req);
    if (!buf.length) return fail(res, 400, '文件是空的');
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, buf);
    } catch (e) {
      return fail(res, 500, `写入工作副本失败：${e.message}`);
    }
    const info = drops.get(id);
    info.files++;
    info.bytes += buf.length;
    return json(res, 200, { id, dir: base, path: dest, bytes: buf.length, files: info.files });
  }

  if (req.method === 'POST' && route === '/api/drop/cleanup') {
    const body = await readBody(req);
    const id = String(body.id || '');
    if (!id) return fail(res, 400, '缺少会话 id');
    return json(res, 200, { ok: moveDropDir(id) });
  }

  // 页面存活信号：一条长连接代表一个打开的页面，断了就说明页面关了
  if (req.method === 'GET' && route === '/api/live') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    });
    res.write(': live\n\n');
    live.add(res);
    sawPage = true;
    idleSince = 0;
    const tick = setInterval(() => { try { res.write(': tick\n\n'); } catch { /* 连接已断 */ } }, 20000);
    const drop = () => {
      clearInterval(tick);
      live.delete(res);
    };
    res.on('close', drop);
    req.on('close', drop);
    return undefined;
  }

  if (req.method === 'GET' && route === '/api/stream') {
    const job = jobs.get(url.searchParams.get('job') || '');
    if (!job) return fail(res, 404, '任务不存在或已结束太久');
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    });
    res.write(': connected\n\n');
    for (const ev of job.events) res.write(`data: ${JSON.stringify(ev)}\n\n`);
    if (job.endedAt) { res.end(); return; }
    job.subs.add(res);
    req.on('close', () => job.subs.delete(res));
    return undefined;
  }

  if (req.method === 'POST' && route === '/api/cancel') {
    const body = await readBody(req);
    const job = jobs.get(String(body.jobId || ''));
    if (!job) return fail(res, 404, '任务不存在');
    job.canceled = true;
    if (job.child) { try { job.child.kill(); } catch { /* 已退出 */ } }
    return json(res, 200, { ok: true });
  }

  if (req.method === 'GET' && route === '/api/report') {
    const job = jobs.get(url.searchParams.get('job') || '');
    if (!job || !job.report) return fail(res, 404, '还没有报告可下载');
    const body = Buffer.from(job.report, 'utf8');
    res.writeHead(200, {
      'content-type': 'text/plain; charset=utf-8',
      'content-disposition': `attachment; filename="md2docx-report-${job.id}.txt"`,
      'content-length': body.length,
    });
    return res.end(body);
  }

  if (req.method === 'POST' && route === '/api/reveal') {
    const body = await readBody(req);
    if (!body.path) return fail(res, 400, '缺少路径');
    const r = reveal(String(body.path));
    return r.ok ? json(res, 200, r) : fail(res, 400, r.error);
  }

  // 打开转换出来的文件本身（交给系统默认程序，一般是 Word）
  if (req.method === 'POST' && route === '/api/open') {
    const body = await readBody(req);
    if (!body.path) return fail(res, 400, '缺少要打开的路径');
    const r = openTarget(body.path);
    return r.ok ? json(res, 200, r) : fail(res, 400, r.error);
  }

  if (req.method === 'POST' && route === '/api/make-reference') {
    const body = await readBody(req);
    const base = path.resolve(String(body.dir || HERE));
    try { fs.mkdirSync(base, { recursive: true }); } catch { /* 交给下面报错 */ }
    const dest = path.join(base, 'pandoc-reference.docx');
    const r = makeReferenceDoc(session.pandoc, dest);
    if (!r.ok) return fail(res, 400, `生成失败：${r.msg}`);
    return json(res, 200, r);
  }

  return fail(res, 404, '没有这个接口');
}

/* --------------------------------- 启动 ------------------------------- */

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (e) => { server.removeListener('listening', onOk); reject(e); };
    const onOk = () => { server.removeListener('error', onError); resolve(server.address().port); };
    server.once('error', onError);
    server.once('listening', onOk);
    server.listen(port, '127.0.0.1');
  });
}

function openBrowser(url) {
  // Windows 上同样不能走 cmd 的 start：地址里的 & 会被当成命令分隔符，?t= 之后的参数全丢
  try { launch(url, false); } catch { /* 打不开就自己点打印出来的地址 */ }
}

export async function startUi(opts) {
  const version = pandocVersion(opts.pandoc);
  if (!version) {
    console.error(`找不到 pandoc（${opts.pandoc}）。安装：scoop install pandoc`);
    process.exit(1);
  }

  const stay = !!opts.stay;          // 常驻模式：不跟随页面退出
  const startedAt = Date.now();
  const activeJob = () => [...jobs.values()].some((j) => !j.endedAt);

  // 存活信号是模块级的（handleApi 里那条 SSE 路由要往上记），重开服务时清零
  live.clear();
  sawPage = false;
  idleSince = 0;

  const token = crypto.randomBytes(16).toString('hex');
  const session = { pandoc: opts.pandoc };   // 转换用哪个 pandoc 只由服务端决定，页面传什么都不采信
  const swept = sweepDropRoot();
  if (swept) console.log(`（清掉了 ${swept} 个上次遗留的工作副本）`);
  const server = http.createServer((req, res) => {
    (async () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname.startsWith('/api/')) return handleApi(req, res, url, token, session);

      const asset = ASSETS[url.pathname];
      if (!asset) {
        if (url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
        return fail(res, 404, '页面不存在');
      }
      let body;
      try {
        body = fs.readFileSync(path.join(HERE, asset[0]));
      } catch (e) {
        return fail(res, 500, `读不到 ${asset[0]}：${e.message}`);
      }
      res.writeHead(200, { 'content-type': asset[1], 'cache-control': 'no-store', 'content-length': body.length });
      return res.end(body);
    })().catch((e) => {
      if (!res.headersSent) return fail(res, 500, e.message);
      try { res.end(); } catch { /* 已断开 */ }
    });
  });

  const candidates = [opts.port, 8788, 8789, 8790, 8791, 0].filter((p, i, a) => a.indexOf(p) === i);
  let port = 0;
  let lastErr = null;
  for (const p of candidates) {
    try { port = await listen(server, p); lastErr = null; break; } catch (e) {
      lastErr = e;
      if (e.code !== 'EADDRINUSE') throw e;
    }
  }
  if (lastErr) throw lastErr;

  const q = new URLSearchParams({ t: token });
  if (opts.dir) q.set('dir', opts.dir);
  if (opts.out) q.set('out', opts.out);
  if (opts.reference) q.set('reference', opts.reference);
  if (opts.recursive) q.set('recursive', '1');
  if (opts.force) q.set('force', '1');
  if (opts.format === false) q.set('format', '0');
  else if (opts.format === true) q.set('format', '1');
  q.set('version', version);
  const url = `http://127.0.0.1:${port}/?${q.toString()}`;

  console.log(`md2docx 界面已启动：${url}`);
  console.log(stay
    ? '（常驻模式：Ctrl+C 或关掉这个窗口才结束）'
    : '（关掉浏览器页面就自动结束；也可在本窗口按 Ctrl+C）');
  if (opts.open) openBrowser(url);

  const shutdown = () => {
    for (const job of jobs.values()) {
      job.canceled = true;
      if (job.child) { try { job.child.kill(); } catch { /* 已退出 */ } }
    }
    for (const id of [...drops.keys()]) moveDropDir(id);
    for (const r of live) { try { r.end(); } catch { /* 已断开 */ } }
    live.clear();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 800).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  if (!stay) {
    // 页面全关了就收摊：留 3 秒宽限，避开刷新/重连，也不会把多标签页误判
    const idleExit = setInterval(() => {
      if (live.size > 0) { idleSince = 0; return; }
      if (activeJob()) { idleSince = 0; return; }        // 转换中不退出
      if (!sawPage) {
        // 自己去开的浏览器迟迟没连上（比如被拦了），一分钟也别干挂着了
        if (opts.open && Date.now() - startedAt > 60000) {
          console.log('浏览器没有连上来，界面服务结束。');
          clearInterval(idleExit);
          shutdown();
        }
        return;
      }
      if (!idleSince) { idleSince = Date.now(); return; }
      if (Date.now() - idleSince > 3000) {
        console.log('页面已关闭，界面服务随之结束。');
        clearInterval(idleExit);
        shutdown();
      }
    }, 1000);
    idleExit.unref();
  }

  // stats：页面存活检测的现状，交给自检脚本核对（也方便排查“浏览器到底连上没有”）
  return { url, port, server, token, stats: () => ({ live: live.size, sawPage }) };
}
