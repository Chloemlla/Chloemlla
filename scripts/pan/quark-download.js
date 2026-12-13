#!/usr/bin/env node
/**
 * 夸克网盘 · 登录态浏览 / 下载
 *
 * 网页端抓包（pan.quark.cn.har）里切目录、翻页、搜索，桌面端抓包里换直链：
 *   列目录  GET  /1/clouddrive/file/sort?pdir_fid=&_page=&_size=50
 *            _sort=file_type:asc,updated_at:desc
 *   搜索    GET  /1/clouddrive/file/search?q=&_page=&_size=50&_is_hl=1
 *   换直链  POST /1/clouddrive/file/download   body {"fids":[...]}
 *   拉文件  GET  data[].download_url          （OSS 预签名，带 Expires）
 *
 * 和 quark-save.js 共用 pan.quark.cn 的 cookie。转存脚本选完批次后可以
 *   node quark-save.js ... --download
 * 把刚转存的目录交给本脚本接着挑文件下。
 *
 * 用法：
 *   node quark-download.js                      # 交互：进目录、多选、下载
 *   node quark-download.js --dir <fid>          # 从指定目录开始浏览
 *   node quark-download.js <fid> [fid...]       # 不进交互，直接下这些文件/目录
 *   node quark-download.js --out <输出目录>
 *   node quark-download.js --concurrency 5      # 同时下载的文件数，1-5，超过 5 个任务才并发
 *
 *   不带 fid 且不是交互终端时，改成只打印根目录。
 *   cookie 默认用脚本目录的 .quark-cookie，和 quark-save.js 共用。
 *   没有这个文件时读一次剪贴板（Console 里 copy(document.cookie)）并写下来。
 *   过期或换号：--refresh-cookies。指定别的文件：--cookies <路径>。
 *
 * 交互命令（当前目录下列表，序号从 1 开始）：
 *   <序号>          进入该文件夹；若是文件则加入选择
 *   <序号>,<序号>   一次选中多项（夹和文件都可以）
 *   a               选中当前页全部
 *   d               下载已选。文件夹递归，按网盘目录结构存到 --out
 *   n / p           下一页 / 上一页（网页一页 50 条）
 *   /关键词         在全盘搜索，结果里同样可以选、下
 *   u 或 ..         返回上级
 *   c               清空选择
 *   q               退出
 */
'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const args = process.argv.slice(2);
const hasFlag = (name) => args.includes(name);
function flagValue(name, fallback) {
  const i = args.indexOf(name);
  if (i === -1 || i + 1 >= args.length) return fallback;
  return args[i + 1];
}

const VALUE_OPTS = new Set(['--cookies', '--out', '--concurrency', '--dir']);
const COOKIE_FILE = path.join(__dirname, '.quark-cookie');
// __puus 是 HttpOnly，document.cookie 拿不到，缺它就是 31001 require login。
// 所以只认请求头里复制出来的完整 Cookie，不认 Console 的 copy(document.cookie)。
const COOKIE_MARK = /(?:^|;\s*)__puus=/;
const COOKIE_HELP = [
  'cookie 不完整，缺 __puus（HttpOnly，Console 的 copy(document.cookie) 拿不到）。',
  '在已登录的 pan.quark.cn 按 F12 → Network → 刷新 → 点任意一条 drive-pc.quark.cn 请求',
  '→ 右键 Copy as cURL，整段粘贴后再跑。脚本只取出其中的 cookie。',
].join('\n');
const consumed = new Set();
args.forEach((a, i) => { if (VALUE_OPTS.has(a)) { consumed.add(i); consumed.add(i + 1); } });
const fids = args.filter((a, i) => !consumed.has(i) && !a.startsWith('-'));

const PAGE = 50; // 网页端 file/sort、file/search 的 _size
const PART = 10 * 1024 * 1024;

const CONFIG = {
  // 显式 - / none 表示不缓存、每次读剪贴板；没给就用脚本目录的缓存。
  cookiesFile: (() => {
    const v = flagValue('--cookies', process.env.QUARK_COOKIES || '');
    if (v.trim() === '') return COOKIE_FILE;
    if (/^(-|none|null|no)$/i.test(v.trim())) return null;
    return v;
  })(),
  refreshCookies: hasFlag('--refresh-cookies'),
  out: path.resolve(flagValue('--out', process.env.QUARK_OUT || '.')),
  concurrency: Math.max(1, Math.min(5, parseInt(flagValue('--concurrency', '5'), 10) || 5)),
  startFid: flagValue('--dir', '0'),
  verbose: hasFlag('--verbose'),
};

const API = 'https://drive-pc.quark.cn';
const SORT = 'file_type:asc,updated_at:desc';
const WEB_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36';
// 网页端对超过约 100MB 的文件换直链会回 23018 download file size limit。
// 桌面端抓包（pauds.quark.cn）里同一条 POST 用客户端标识，并带上
// support_error_code / dns_sw / cn_sw / ab_tag，返回的直链在 dl-pc-zb.drive.quark.cn，
// 用 auth_key 和 token 鉴权，不再是网页那条 OSS 预签名。
const PC_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 QuarkPC/7.0.6.771 QuarkCloudDrivePC/7.0.6.771 quark-cloud-drive/2.5.40';
const PC_QUERY = {
  bi: '999', ch: 'pckk@clouddrive_share_ch', device_model: 'HP', fr: 'win', la: 'zh-CN',
  nt: '99', nw: '0', pf: '7010', pr: 'qk_clouddrive', sys: 'win32',
  uc_param_str: 'dsdnfrpfbivesscpgimibtbmnijblauputogpintnwktprchmt', ve: '7.0.6.771',
  where_entry: 'task_init',
};
const PC_BODY = { support_error_code: ['41060'], dns_sw: 'open', cn_sw: 'open', ab_tag: '_' };
// QuarkPan-plus 的换链方式：查询串带 ve/ut/guid，请求体只放 fids。
// share missing 的文件用网页和桌面端这两组都会被拒，这一组作为最后一次重试。
const ALT_PARAMS = { pr: 'ucpro', fr: 'pc', sys: 'win32', ve: '2.5.56', ut: '', guid: '' };

function browserHeaders(cookie, ua = WEB_UA) {
  return {
    accept: 'application/json, text/plain, */*',
    'accept-language': 'zh-CN,zh;q=0.9',
    origin: 'https://pan.quark.cn',
    referer: 'https://pan.quark.cn/',
    'user-agent': ua,
    cookie: cookie.header,
  };
}

function loadCookies(file, { refresh = false } = {}) {
  const cached = file && !refresh && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const fromClipboard = !cached.trim();
  const raw = (fromClipboard ? readClipboard() : cached).replace(/^\uFEFF/, '').trim();
  const text = extractCookie(raw);
  if (!COOKIE_MARK.test(text)) {
    // 残缺的不落盘，避免下次还拿它去请求。
    if (file && fs.existsSync(file) && !COOKIE_MARK.test(cached)) fs.rmSync(file);
    throw new Error(fromClipboard ? COOKIE_HELP : `缓存的 cookie 不完整，已删除 ${file}。\n` + COOKIE_HELP);
  }
  if (fromClipboard && file) {
    fs.writeFileSync(file, text + '\n', { encoding: 'utf8', mode: 0o600 });
    console.log(`cookie 已缓存到 ${file}，下次不用再复制。换号或过期时加 --refresh-cookies`);
  }
  const pairs = text.split(/;\s*/).map((p) => {
    const i = p.indexOf('=');
    return i === -1 ? null : [p.slice(0, i).trim(), p.slice(i + 1).trim()];
  }).filter(Boolean);
  return { header: pairs.map(([k, v]) => `${k}=${v}`).join('; ') };
}

function readClipboard() {
  const buf = execFileSync('powershell', ['-NoProfile', '-Command',
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Clipboard -Raw'], { encoding: 'buffer' });
  return buf.toString('utf8').replace(/^\uFEFF/, '').trim();
}

// 剪贴板里可能是三种东西，统一收成 name=value; name=value：
//   1. 请求头里的 cookie 串
//   2. Chrome「Copy as cURL」整段，cookie 在 -b / --cookie 后面
//   3. 浏览器导出的 cookies JSON（交给调用方按 JSON 解析，这里原样返回）
function extractCookie(text) {
  const s = String(text || '').trim();
  if (!s || s[0] === '[' || s[0] === '{') return s;
  if (!/^curl\b/i.test(s)) return s.replace(/^cookie:\s*/i, '');
  const tokens = tokenizeCurl(s);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const inline = /^(?:-b|--cookie|-H|--header)$/.test(t) ? null : t.match(/^(?:-b|--cookie)=([\s\S]+)$/);
    if (inline) return inline[1];
    if (/^(-b|--cookie)$/.test(t) && tokens[i + 1]) return tokens[i + 1];
    const header = /^(-H|--header)=([\s\S]+)$/.test(t) ? t.replace(/^(-H|--header)=/, '') : (/^(-H|--header)$/.test(t) ? tokens[i + 1] : null);
    if (header) {
      const m = header.match(/^cookie:\s*([\s\S]+)$/i);
      if (m) return m[1].trim();
    }
  }
  throw new Error('这段 curl 里没有 -b / --cookie，也没有 Cookie 请求头。');
}

// 按 shell 规则切：单引号整段、双引号保留内容、反斜杠续行。
function tokenizeCurl(s) {
  const out = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote === "'") {
      if (c === "'") quote = '';
      else cur += c;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = '';
      else cur += c;
      continue;
    }
    if (c === '\\' && /\s/.test(s[i + 1] || '')) { i += 1; continue; }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (/\s/.test(c)) { if (cur) { out.push(cur); cur = ''; } continue; }
    cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

async function api(cookie, reqPath, { method = 'GET', query = {}, body = null, ua = null, params = null } = {}) {
  // params 给定时不再套网页默认的 pr/fr，桌面端换直链用的是另一组查询串。
  const qs = new URLSearchParams(params || { pr: 'ucpro', fr: 'pc', uc_param_str: '', ...query });
  const headers = browserHeaders(cookie, ua || WEB_UA);
  if (body) headers['content-type'] = 'application/json';
  const url = `${API}${reqPath}?${qs}`;
  if (CONFIG.verbose) console.log(`${method} ${reqPath}`);
  const res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : null });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { throw new Error(`HTTP ${res.status} 非 JSON: ${text.slice(0, 160)}`); }
  // share missing 是这一份文件的分享来源不完整，同一次任务里别的文件照样能下，
  // 不是登录失效，不能删缓存。只有明确的未登录才清掉 cookie。
  if (/share missing/i.test(json.message || '')) {
    throw new Error(`文件来源缺失，服务端拒绝下载（${json.code} ${json.message}）。不是 cookie 失效`);
  }
  if (res.status === 401 && /require login|未登录/i.test(json.message || '')) {
    if (CONFIG.cookiesFile && fs.existsSync(CONFIG.cookiesFile)) fs.rmSync(CONFIG.cookiesFile);
    throw new Error(`登录失效（HTTP ${res.status} code=${json.code} ${json.message || ''}）。\n` + COOKIE_HELP);
  }
  if (!res.ok || json.code !== 0) {
    throw new Error(`HTTP ${res.status} code=${json.code} ${json.message || ''} ${reqPath}`);
  }
  return json;
}

function mapItem(it) {
  return {
    fid: it.fid,
    name: it.file_name,
    dir: !!it.dir,
    size: it.size || 0,
    pdir: it.pdir_fid || '0',
  };
}

// 网页端一页 50 条，交互时按页取；all=true 时翻完，给递归下载用。
async function listPage(cookie, pdirFid, page) {
  const json = await api(cookie, '/1/clouddrive/file/sort', {
    query: {
      pdir_fid: pdirFid,
      _page: String(page),
      _size: String(PAGE),
      _fetch_total: '1',
      _fetch_sub_dirs: '0',
      _sort: SORT,
      fetch_all_file: '1',
      fetch_risk_file_name: '1',
    },
  });
  const list = ((json.data && json.data.list) || []).map(mapItem);
  const total = (json.metadata && json.metadata._total) || list.length;
  return { list, total };
}

async function listAll(cookie, pdirFid) {
  const items = [];
  let page = 1;
  let total = Infinity;
  while (items.length < total) {
    const { list, total: t } = await listPage(cookie, pdirFid, page);
    total = t;
    items.push(...list);
    if (list.length === 0) break;
    page += 1;
  }
  return items;
}

async function searchPage(cookie, keyword, page) {
  const json = await api(cookie, '/1/clouddrive/file/search', {
    query: {
      q: keyword,
      _page: String(page),
      _size: String(PAGE),
      _fetch_total: '1',
      _sort: 'file_type:desc,updated_at:desc',
      _is_hl: '1',
    },
  });
  const list = ((json.data && json.data.list) || []).map(mapItem);
  const total = (json.metadata && json.metadata._total) || list.length;
  return { list, total };
}

async function getDownloadLinks(cookie, ids) {
  const web = () => api(cookie, '/1/clouddrive/file/download', {
    method: 'POST',
    ua: WEB_UA,
    body: { fids: ids },
  });
  // 桌面端不带网页那组 pr=ucpro。查询串和请求体都按客户端抓包。
  const pc = () => api(cookie, '/1/clouddrive/file/download', {
    method: 'POST',
    ua: PC_UA,
    params: PC_QUERY,
    body: { fids: ids, ...PC_BODY },
  });
  const alt = () => api(cookie, '/1/clouddrive/file/download', {
    method: 'POST',
    ua: WEB_UA,
    params: ALT_PARAMS,
    body: { fids: ids },
  });
  const retryable = (e) => /23018|31001|share missing/.test(e.message);
  try {
    return (await web()).data || [];
  } catch (e) {
    if (!retryable(e)) throw e;
    try {
      return (await pc()).data || [];
    } catch (again) {
      if (!retryable(again)) throw again;
      try {
        return (await alt()).data || [];
      } catch (last) {
        if (/23018/.test(last.message)) throw new Error('超过大小限制，三种换链方式都被拒绝（23018）');
        if (/31001|share missing/.test(last.message)) {
          throw new Error('文件来源缺失，三种换链方式都被拒绝（31001 share missing）。这份登录态下不了，用夸克客户端下载');
        }
        throw last;
      }
    }
  }
}

function safeName(name) {
  return String(name).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '') || 'unnamed';
}

function fmtSize(n) {
  if (!n) return '-';
  if (n < 1024) return `${n} B`;
  const u = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${u[i]}`;
}

function expiresAt(url) {
  const m = String(url).match(/[?&]Expires=(\d+)/);
  return m ? parseInt(m[1], 10) * 1000 : 0;
}

async function fetchRange(cookie, url, start, end) {
  const res = await fetch(url, {
    headers: {
      cookie: cookie.header,
      referer: 'https://pan.quark.cn/',
      'user-agent': browserHeaders(cookie)['user-agent'],
      range: `bytes=${start}-${end}`,
    },
  });
  if (res.status !== 206 && !(start === 0 && res.status === 200)) {
    throw new Error(`分片 HTTP ${res.status} bytes=${start}-${end}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

// 断点续传按 fid 记在保存目录里。重跑时先看记录，再看落盘文件大小，对得上就跳过。
const stateFile = () => path.join(CONFIG.out, '.quark-download.json');
let state = { version: 1, completed: {} };

function loadState() {
  try {
    const obj = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    if (obj && obj.completed && typeof obj.completed === 'object') state = obj;
  } catch (e) { /* 第一次跑没有状态文件 */ }
}

function saveState() {
  try {
    fs.mkdirSync(CONFIG.out, { recursive: true });
    fs.writeFileSync(stateFile(), JSON.stringify(state, null, 2), 'utf8');
  } catch (e) {
    console.error(`状态文件写入失败: ${e.message}`);
  }
}

function markDone(item, dest, size) {
  state.completed[item.fid] = { name: item.name, saved: dest, size, ts: Date.now() };
  saveState();
}

function alreadyDone(item, dest, size) {
  const rec = state.completed[item.fid];
  if (rec && rec.saved === dest && rec.size === size && fs.existsSync(dest) && fs.statSync(dest).size === size) return true;
  if (size > 0 && fs.existsSync(dest) && fs.statSync(dest).size === size) {
    markDone(item, dest, size);
    return true;
  }
  return false;
}

async function downloadFile(cookie, item, destDir) {
  const dest = path.join(destDir, safeName(item.name));
  const part = dest + '.part';
  fs.mkdirSync(destDir, { recursive: true });

  let links = await getDownloadLinks(cookie, [item.fid]);
  let meta = links.find((x) => x.fid === item.fid) || links[0];
  if (!meta || !meta.download_url) throw new Error(`${item.name}: 没拿到 download_url`);
  const size = meta.size || item.size;
  let url = meta.download_url;

  if (alreadyDone(item, dest, size)) {
    console.log(`  已完成，跳过 ${item.name}`);
    return;
  }

  const have = fs.existsSync(part) ? fs.statSync(part).size : 0;
  const fd = fs.openSync(part, have > 0 && have < size ? 'r+' : 'w');
  let offset = have > 0 && have < size ? have : 0;
  if (offset === 0) fs.ftruncateSync(fd, 0);

  const refresh = async () => {
    if (expiresAt(url) - Date.now() > 60_000) return;
    links = await getDownloadLinks(cookie, [item.fid]);
    meta = links.find((x) => x.fid === item.fid) || links[0];
    if (!meta || !meta.download_url) throw new Error(`${item.name}: 直链刷新失败`);
    url = meta.download_url;
  };

  try {
    const jobs = [];
    for (let s = offset; s < size; s += PART) jobs.push([s, Math.min(s + PART, size) - 1]);
    if (jobs.length === 0 && size === 0) {
      // 空文件，换链成功即可
    } else if (CONFIG.concurrency <= 1 || jobs.length <= 1) {
      for (const [s, e] of jobs) {
        await refresh();
        const buf = await fetchRange(cookie, url, s, e);
        fs.writeSync(fd, buf, 0, buf.length, s);
        offset = s + buf.length;
        process.stdout.write(`\r  ${item.name}  ${fmtSize(offset)} / ${fmtSize(size)}   `);
      }
    } else {
      let done = offset;
      let cursor = 0;
      const worker = async () => {
        while (cursor < jobs.length) {
          const mine = cursor++;
          const [s, e] = jobs[mine];
          await refresh();
          const buf = await fetchRange(cookie, url, s, e);
          fs.writeSync(fd, buf, 0, buf.length, s);
          done += buf.length;
          process.stdout.write(`\r  ${item.name}  ${fmtSize(done)} / ${fmtSize(size)}   `);
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONFIG.concurrency, jobs.length) }, worker));
    }
  } finally {
    fs.closeSync(fd);
  }
  process.stdout.write('\n');
  if (size === 0 || fs.statSync(part).size === size) {
    fs.renameSync(part, dest);
    markDone(item, dest, size);
  } else {
    throw new Error(`${item.name}: 大小不符，保留 ${part}`);
  }
}

// 选中的每一项：文件直接下；文件夹递归，并在 --out 下按文件夹名建目录。
async function collect(cookie, item, destDir) {
  if (!item.dir) return [{ ...item, destDir }];
  const here = path.join(destDir, safeName(item.name));
  const children = await listAll(cookie, item.fid);
  const files = [];
  for (const child of children) files.push(...await collect(cookie, child, here));
  return files;
}

async function downloadSelection(cookie, selected) {
  const targets = [];
  for (const it of selected) {
    process.stdout.write(`收集 ${it.dir ? '夹' : '文'} ${it.name}\n`);
    targets.push(...await collect(cookie, it, CONFIG.out));
  }
  if (targets.length === 0) {
    console.log('没有可下载的文件（选中的可能是空文件夹）。');
    return;
  }
  loadState();
  const pending = targets.filter((t) => {
    const dest = path.join(t.destDir, safeName(t.name));
    return !(t.size > 0 && alreadyDone(t, dest, t.size));
  });
  const skipped = targets.length - pending.length;
  console.log(`共 ${targets.length} 个文件 → ${CONFIG.out}` +
    (skipped ? `，跳过已完成 ${skipped} 个` : '') +
    (pending.length > 5 ? `，同时下 ${CONFIG.concurrency} 个` : ''));
  if (pending.length === 0) {
    console.log('全部已完成。');
    return;
  }

  // 不到 5 个就顺序下。超过 5 个才开 worker 池，谁先下完谁领下一个，上限 5。
  const limit = pending.length > 5 ? Math.min(CONFIG.concurrency, 5, pending.length) : 1;
  let ok = skipped;
  let fail = 0;
  let cursor = 0;
  const worker = async () => {
    while (cursor < pending.length) {
      const t = pending[cursor++];
      const n = cursor;
      try {
        console.log(`[${n}/${pending.length}] ${t.name}`);
        await downloadFile(cookie, t, t.destDir);
        ok += 1;
      } catch (e) {
        fail += 1;
        console.error(`[${n}/${pending.length}] 失败 ${t.name}: ${e.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  console.log(`\n完成 ${ok}/${targets.length}` + (fail ? `，失败 ${fail} 个。重跑会跳过已完成的，未下完的从 .part 续传` : ''));
}

// ---------------------------------------------------------------------------
// 交互浏览
// ---------------------------------------------------------------------------
let rl = null;
function ask(prompt) {
  if (!rl) rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(prompt, resolve));
}

function printList(view, selected) {
  const where = view.search
    ? `搜索「${view.search}」`
    : view.stack.map((s) => s.name).join(' / ');
  const pages = Math.max(1, Math.ceil(view.total / PAGE));
  console.log(`\n== ${where} ==  第 ${view.page}/${pages} 页，共 ${view.total} 项，已选 ${selected.size}`);
  view.list.forEach((it, i) => {
    const mark = selected.has(it.fid) ? '*' : ' ';
    const kind = it.dir ? '夹' : '文';
    console.log(`${mark}${String(i + 1).padStart(3)}  ${kind}  ${fmtSize(it.size).padStart(8)}  ${it.name}`);
  });
  console.log('  序号进入文件夹   1,3,5 或 1-3 多选（再输一次取消）   a 全选   d 下载   n/p 翻页   /关键词 搜索   u 上级   c 清空   q 退出');
}

function parseIndexes(raw, n) {
  const out = [];
  for (const part of raw.split(/[,，\s]+/)) {
    if (!part) continue;
    const range = part.split('-').map((s) => parseInt(s, 10));
    if (range.some((x) => !Number.isFinite(x))) return null;
    const [a, b] = range.length === 2 ? range : [range[0], range[0]];
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) {
      if (i < 1 || i > n) return null;
      out.push(i - 1);
    }
  }
  return out;
}

async function browse(cookie) {
  // stack[0] 是根。每一层记住自己的页码，返回上级时还停在原来那一页。
  const stack = [{ fid: CONFIG.startFid || '0', name: CONFIG.startFid && CONFIG.startFid !== '0' ? CONFIG.startFid : '全部文件', page: 1 }];
  const selected = new Map();
  let search = null; // { keyword, page } ，非空时列表来自 file/search 而不是当前目录

  for (;;) {
    const here = stack[stack.length - 1];
    let view;
    try {
      const page = search ? search.page : here.page;
      const got = search
        ? await searchPage(cookie, search.keyword, page)
        : await listPage(cookie, here.fid, page);
      view = { ...got, page, search: search && search.keyword, stack };
    } catch (e) {
      console.error(`列目录失败: ${e.message}`);
      if (stack.length === 1 && !search) return;
      if (search) search = null; else stack.pop();
      continue;
    }
    printList(view, selected);
    const raw = (await ask('> ')).trim();
    if (!raw) continue;
    if (raw === 'q') return;
    if (raw === 'c') { selected.clear(); continue; }
    if (raw === 'u' || raw === '..') {
      if (search) search = null;
      else if (stack.length > 1) stack.pop();
      continue;
    }
    if (raw === 'n' || raw === 'p') {
      const pages = Math.max(1, Math.ceil(view.total / PAGE));
      const cur = search ? search : here;
      cur.page = raw === 'n' ? Math.min(pages, cur.page + 1) : Math.max(1, cur.page - 1);
      continue;
    }
    if (raw.startsWith('/')) {
      const keyword = raw.slice(1).trim();
      if (keyword) search = { keyword, page: 1 };
      else search = null;
      continue;
    }
    if (raw === 'a') {
      for (const it of view.list) selected.set(it.fid, it);
      continue;
    }
    if (raw === 'd') {
      if (selected.size === 0) { console.log('还没选。序号或 a 先选中，再 d。'); continue; }
      await downloadSelection(cookie, [...selected.values()]);
      continue;
    }
    const indexes = parseIndexes(raw, view.list.length);
    if (!indexes) { console.log('看不懂。单个序号进入文件夹；1,3,5 或 1-3、1-3,5 多选。'); continue; }
    // 只有光输入一个序号才进入文件夹。1-3 这种范围哪怕展开后只有一项，也是在选择。
    const picking = /[-,，\s]/.test(raw);
    if (!picking && indexes.length === 1 && view.list[indexes[0]].dir && !search) {
      const it = view.list[indexes[0]];
      stack.push({ fid: it.fid, name: it.name, page: 1 });
      continue;
    }
    for (const i of indexes) {
      const it = view.list[i];
      if (selected.has(it.fid)) selected.delete(it.fid);
      else selected.set(it.fid, it);
    }
  }
}

async function direct(cookie) {
  const selected = [];
  for (const fid of fids) {
    const { list } = await listPage(cookie, fid, 1);
    if (list.length > 0) {
      selected.push({ fid, name: fid, dir: true, size: 0 });
    } else {
      const links = await getDownloadLinks(cookie, [fid]);
      const meta = links[0];
      if (!meta) throw new Error(`${fid}: 既不是目录也换不到直链`);
      selected.push({ fid: meta.fid, name: meta.file_name, dir: false, size: meta.size || 0 });
    }
  }
  await downloadSelection(cookie, selected);
}

async function main() {
  const cookie = loadCookies(CONFIG.cookiesFile, { refresh: CONFIG.refreshCookies });
  const member = await api(cookie, '/1/clouddrive/member');
  const m = member.data || {};
  console.log(`登录: ${m.nick_name || 'ok'} | 会员: ${m.member_type || ''}`);

  if (fids.length > 0) {
    await direct(cookie);
    return;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    const { list, total } = await listPage(cookie, CONFIG.startFid || '0', 1);
    console.log(`目录 ${CONFIG.startFid || '0'} 共 ${total} 项（第 1 页）:\n`);
    list.forEach((it) => console.log(`  ${it.dir ? '夹' : '文'}  ${it.fid}  ${fmtSize(it.size).padStart(8)}  ${it.name}`));
    console.log('\n交互浏览需要终端。下载: node quark-download.js <fid>');
    return;
  }
  await browse(cookie);
  if (rl) rl.close();
}

main().then(() => {
  // Windows 上还有未关闭的网络句柄时，process.exit 会触发 libuv 断言。
  if (rl) rl.close();
  setTimeout(() => process.exit(0), 50);
}).catch((e) => {
  console.error('\n[失败] ' + e.message);
  if (rl) rl.close();
  setTimeout(() => process.exit(1), 50);
});
