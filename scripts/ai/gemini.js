#!/usr/bin/env node
/**
 * Gemini 网页版 · 会话读取 / 复制回答 / 发问
 *
 * 两个抓包（gemini.google.com.har 是开新会话页那一次，2gemini.google.com.har 是
 * 打开一个已有会话页那一次）里出现的三类端点：
 *
 *   读会话  POST /u/<n>/_/BardChatUi/data/batchexecute?rpcids=hNvQHb&...
 *           f.req=[[["hNvQHb","[\"c_xxxx\",10,null,1,[0],[4],null,1]",null,"generic"]]]
 *           → 轮次数组（最新在前），助手正文在 [轮次][3][0] 里 [3][3] 选中的那一支
 *   读配置  POST 同端点，rpcids=o30O0e(账号资料) / K4WWud(地区) / cYRIkd(Gem 目录)
 *                                   / Te6DCf(推荐提示词) / ESY5D(功能开关) …
 *   发消息  POST geminiweb-pa.clients6.google.com/v1/processSession（WebChannel 长连接）
 *           bind → 初始化帧 → 提问帧 → 收尾帧，服务端推流走同连接的长轮询 GET
 *
 * 协议细节（响应框架、请求头指纹、每一帧的字节结构）见 docs/gemini-web接口文档.md。
 *
 * 用法：
 *   node gemini.js                             # 交互：给会话，逐个回答挑着复制
 *   node gemini.js list <会话>                 # 列出会话轮次
 *   node gemini.js read <会话> [--json]        # 打印全部轮次（含助手正文）
 *   node gemini.js copy <会话> [-n N]          # 把第 N 条回答复制到剪贴板（默认最新）
 *   node gemini.js config                      # 账号 / 地区 / Gem 目录 / 推荐提示词
 *   node gemini.js raw <rpcid> "<载荷 JSON>"   # 直接打任意一个 RPC
 *   node gemini.js ask "<提问>" [--conv <会话>] [--wait N]   # 发消息（实验性）
 *
 *   <会话> 可以是 c_xxxxxxxxxxxxxxxx / xxxxxxxxxxxxxxxx / 完整会话页 URL（自动截取）。
 *   copy 默认写剪贴板；--print 只打印不写；--out <文件> 存文件。
 *
 *   cookie 默认用脚本目录的 .gemini-cookie，和别的脚本一样：没有就读一次剪贴板。
 *   过期或换号：--refresh-cookies。指定别的文件：--cookies <路径>，- / none 表示不缓存。
 *   at 令牌默认从会话页里自动取，取不到时用 --at <令牌> 或环境变量 GEMINI_AT。
 *
 *   代理：Node 的 fetch 不读 HTTPS_PROXY，所以本脚本自己实现传输。开了代理的机器上
 *   会自动读 HTTPS_PROXY / HTTP_PROXY / ALL_PROXY（可用 --proxy <url> 覆盖，
 *   NO_PROXY 依旧生效）。URL 里的 /u/<n>/ 就是账号序号，会跟着走。
 */
'use strict';

const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const readline = require('readline');
const tls = require('tls');
const zlib = require('zlib');

const ROOT = 'https://gemini.google.com';
const CHANNEL = 'https://geminiweb-pa.clients6.google.com/v1/processSession';

const args = process.argv.slice(2);
const hasFlag = (name) => args.includes(name);
function flagValue(name, fallback) {
  const i = args.indexOf(name);
  if (i === -1 || i + 1 >= args.length) return fallback;
  return args[i + 1];
}

const VALUE_OPTS = new Set(['--cookies', '--at', '--conv', '-n', '--out', '--account', '--limit', '--wait', '--proxy']);
const consumed = new Set();
args.forEach((a, i) => { if (VALUE_OPTS.has(a)) { consumed.add(i); consumed.add(i + 1); } });
const positional = args.filter((a, i) => !consumed.has(i) && !a.startsWith('-'));

const COOKIE_FILE = path.join(__dirname, '.gemini-cookie');
// __Secure-1PSID 是登录态主 cookie（HttpOnly，document.cookie 拿不到）。
const COOKIE_MARK = /(?:^|;\s*)__Secure-1PSID=/;
const COOKIE_HELP = [
  'cookie 不完整，缺 __Secure-1PSID（HttpOnly，Console 的 copy(document.cookie) 拿不到）。',
  '在已登录的 gemini.google.com 按 F12 → Network → 刷新 → 点任意一条 batchexecute 请求',
  '→ 右键 Copy as cURL，整段粘贴后再跑。脚本只取出其中的 cookie。',
].join('\n');
const AT_HELP = [
  '拿不到 at 令牌。它不是 cookie，是每次页面加载下发的一次性令牌（格式 <27 位>:<毫秒>）。',
  '办法一：联网跑，脚本会自动从会话页里取；',
  '办法二：F12 → Network → 任一条 batchexecute 请求 → Payload → 复制 at 的值，用 --at 传进来。',
].join('\n');

// 账号序号（URL 里的 /u/<n>/）：--account 显式给的最优先，其次从贴进来的 URL 里认，最后默认 2。
const explicitAccount = (flagValue('--account', process.env.GEMINI_ACCOUNT || '') + '').replace(/[^0-9]/g, '');
const accountFromUrl = (args.join(' ').match(/\/u\/(\d+)\//) || [])[1] || '';

const CONFIG = {
  cookiesFile: (() => {
    const v = flagValue('--cookies', process.env.GEMINI_COOKIES || '');
    if (v.trim() === '') return COOKIE_FILE;
    if (/^(-|none|null|no)$/i.test(v.trim())) return null;
    return v;
  })(),
  refreshCookies: hasFlag('--refresh-cookies'),
  at: flagValue('--at', process.env.GEMINI_AT || '').trim(),
  account: explicitAccount || accountFromUrl || '2',
  hl: flagValue('--hl', process.env.GEMINI_HL || 'en'),
  bl: flagValue('--bl', process.env.GEMINI_BL || 'boq_gemini-web-uiserver_20261002.02_p0'),
  limit: Math.max(1, parseInt(flagValue('--limit', '10'), 10) || 10),
  index: Math.max(1, parseInt(flagValue('-n', '1'), 10) || 1),
  wait: Math.max(0, parseInt(flagValue('--wait', '0'), 10) || 0),
  out: flagValue('--out', ''),
  verbose: hasFlag('--verbose'),
  print: hasFlag('--print'),
  asJson: hasFlag('--json'),
};

const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36';
// 抓包里稳定不变的指纹头，照抄。
const CLIENT_DATA = 'CKmdygEIk6HLAQiFoM0BCNfolDAI0OyUMA==';
const BROWSER_VALIDATION = '1np4czHTgmmEnZuHzsr7dj6pNow=';
const SEC_CH = {
  'sec-ch-ua': '"Not=A?Brand";v="99", "Google Chrome";v="151", "Chromium";v="151"',
  'sec-ch-ua-arch': '"x86"',
  'sec-ch-ua-bitness': '"64"',
  'sec-ch-ua-form-factors': '"Desktop"',
  'sec-ch-ua-full-version': '"151.0.7922.174"',
  'sec-ch-ua-full-version-list': '"Not=A?Brand";v="99.0.0.0", "Google Chrome";v="151.0.7922.174", "Chromium";v="151.0.7922.174"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-model': '""',
  'sec-ch-ua-platform': '"Windows"',
  'sec-ch-ua-platform-version': '"15.0.0"',
  'sec-ch-ua-wow64': '?0',
};
// 提问帧里带的客户端/语言槽位，抓包里固定是这一对。
const CLIENT_ID = '56fdd199312815e2';

let reqid = 2000000;
const nextReqid = () => (reqid += 100000);
const fSid = String(crypto.randomBytes(8).readBigInt64BE());
const randomGuid = () => crypto.randomUUID().toUpperCase();

// ── 网络传输 ──────────────────────────────────────────────────────────────
// Node 的全局 fetch 不读代理环境变量（24.3 也没有 --use-env-proxy 开关），开着
// 代理的机器上会直连 google 然后抛一个光秃秃的 "fetch failed"。所以这里自己走
// node:https：有代理就先对代理发 CONNECT 建隧道，再在同一 socket 上做 TLS。
const PROXY = flagValue('--proxy',
  process.env.GEMINI_PROXY || process.env.HTTPS_PROXY || process.env.https_proxy
  || process.env.HTTP_PROXY || process.env.http_proxy || process.env.ALL_PROXY || process.env.all_proxy || '').trim();

function noProxyHost(host) {
  const list = String(process.env.NO_PROXY || process.env.no_proxy || '').split(',').map((s) => s.trim()).filter(Boolean);
  return list.some((p) => { const t = p.replace(/^\./, ''); return host === t || host.endsWith('.' + t); });
}

function proxyFor(host) {
  if (!PROXY || noProxyHost(host)) return null;
  const u = new URL(PROXY);
  if (u.protocol !== 'http:') throw new Error(`目前只支持 http:// 代理，拿到的是 ${PROXY}`);
  return u;
}

// google 一次响应能带回一大堆 Set-Cookie，超过 Node 默认的 16KB 会抛
// HPE_HEADER_OVERFLOW，所以把响应头上限抬高。
const MAX_HEADER = 256 * 1024;

// 建一条到目标端口的 TLS 连接；有代理则先 CONNECT 隧道。
function openTls(host, port, proxy) {
  return new Promise((resolve, reject) => {
    if (!proxy) {
      const sock = tls.connect({ host, port, servername: host }, () => resolve(sock));
      sock.once('error', reject);
      return;
    }
    const preq = http.request({
      host: proxy.hostname, port: proxy.port || 80, method: 'CONNECT',
      path: `${host}:${port}`, headers: { host: `${host}:${port}` }, agent: false, maxHeaderSize: MAX_HEADER,
    });
    preq.once('connect', (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); reject(new Error(`代理 CONNECT 返回 HTTP ${res.statusCode}`)); return; }
      const sock = tls.connect({ socket, servername: host }, () => resolve(sock));
      sock.once('error', reject);
    });
    preq.once('error', reject);
    preq.end();
  });
}

// 把一条已建好的 TLS socket 交给 http.request 用。注意不能写成 agent:false 加
// options.createConnection —— 新版 Node 上那个组合会 socket hang up，得用一个
// 一次性 Agent 覆写 createConnection。响应完 keepAlive:false 会把 socket 关掉。
function socketAgent(sock) {
  const a = new http.Agent({ keepAlive: false, maxSockets: 1 });
  a.createConnection = () => sock;
  return a;
}

async function httpRequest(urlStr, opts = {}, depth = 0) {
  const { method = 'GET', headers = {}, body = null, signal = null } = opts;
  const u = new URL(urlStr);
  const port = u.port || 443;
  const host = u.port ? `${u.hostname}:${u.port}` : u.hostname;
  const sock = await openTls(u.hostname, port, proxyFor(u.hostname));
  const sendHeaders = { ...headers, host };
  // 不显式给长度的话 Node 会改用 chunked，和浏览器不一致；按字节数写死。
  if (body != null && !Object.keys(sendHeaders).some((k) => k.toLowerCase() === 'content-length')) {
    sendHeaders['content-length'] = String(Buffer.isBuffer(body) ? body.length : Buffer.byteLength(body));
  }
  const res = await new Promise((resolve, reject) => {
    const req = http.request({
      host: u.hostname, port, method, path: u.pathname + u.search,
      headers: sendHeaders, agent: socketAgent(sock), maxHeaderSize: MAX_HEADER,
    }, (r) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => {
        let buf = Buffer.concat(chunks);
        const enc = String(r.headers['content-encoding'] || '').toLowerCase();
        try {
          if (enc.includes('gzip')) buf = zlib.gunzipSync(buf);
          else if (enc.includes('br')) buf = zlib.brotliDecompressSync(buf);
          else if (enc.includes('deflate')) buf = zlib.inflateSync(buf);
        } catch { /* 解压失败就用原始字节 */ }
        resolve({ status: r.statusCode, headers: r.headers, text: buf.toString('utf8') });
      });
      r.on('error', reject);
    });
    req.on('error', reject);
    if (signal) signal.addEventListener('abort', () => {
      const err = new Error('aborted'); err.name = 'AbortError'; req.destroy(err);
    }, { once: true });
    if (body != null) req.write(body);
    req.end();
  });
  // 只对 GET/HEAD 跟一层重定向（fetch 默认跟，这里补上，主要给登录跳转兜底）。
  const loc = res.headers.location;
  if (depth < 5 && loc && [301, 302, 303, 307, 308].includes(res.status) && (method === 'GET' || method === 'HEAD')) {
    return httpRequest(new URL(loc, urlStr).href, { ...opts, method: 'GET', body: null }, depth + 1);
  }
  return res;
}

function browserHeaders(cookie, { site = 'same-origin', dest = 'empty' } = {}) {
  const now = Date.now();
  return {
    accept: '*/*',
    'accept-language': 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
    origin: ROOT,
    referer: ROOT + '/',
    'user-agent': CHROME_UA,
    'sec-fetch-dest': dest,
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': site,
    'x-browser-channel': 'stable',
    'x-browser-copyright': 'Copyright 2026 Google LLC. All Rights Reserved.',
    'x-browser-validation': BROWSER_VALIDATION,
    'x-browser-year': '2026',
    'x-client-data': CLIENT_DATA,
    'x-goog-ext-525001261-jspb':
      `[1,null,null,null,null,null,null,null,[4,5,6,8,16],null,null,null,null,null,1,1,"${randomGuid()}",null,null,` +
      `[[null,99999],[${Math.floor(now / 1000)},${(now % 1000) * 1000000}]]]`,
    'x-goog-ext-73010989-jspb': '[0]',
    'x-same-domain': '1',
    cookie,
    ...SEC_CH,
  };
}

// ── cookie ────────────────────────────────────────────────────────────────

function readClipboard() {
  const buf = execFileSync('powershell', ['-NoProfile', '-Command',
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Clipboard -Raw'], { encoding: 'buffer' });
  return buf.toString('utf8').replace(/^\uFEFF/, '').trim();
}

// 剪贴板里可能是三种东西：cookie 串 / Chrome「Copy as cURL」整段 / 导出的 JSON。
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
    const header = /^(-H|--header)=([\s\S]+)$/.test(t) ? t.replace(/^(-H|--header)=/, '')
      : (/^(-H|--header)$/.test(t) ? tokens[i + 1] : null);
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
    if (quote === "'") { if (c === "'") quote = ''; else cur += c; continue; }
    if (quote === '"') { if (c === '"') quote = ''; else cur += c; continue; }
    if (c === '\\' && /\s/.test(s[i + 1] || '')) { i += 1; continue; }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (/\s/.test(c)) { if (cur) { out.push(cur); cur = ''; } continue; }
    cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

function cookieValue(header, name) {
  const re = new RegExp('(?:^|;\\s*)' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '=([^;]*)');
  const m = String(header || '').match(re);
  return m ? m[1] : '';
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
  return text;
}

// 长连接那一侧不走 cookie 鉴权头，而是把 SAPISIDHASH 塞在查询串的 $httpHeaders 里。
// 抓包里三个哈希值相同，所以三份都用同一个 SAPISID 算。
function sapisidHash(cookie) {
  const sid = cookieValue(cookie, 'SAPISID') || cookieValue(cookie, '__Secure-1PAPISID')
    || cookieValue(cookie, '__Secure-3PAPISID') || cookieValue(cookie, '__Secure-1PSID');
  if (!sid) throw new Error('cookie 里没有 SAPISID / __Secure-1PSID。\n' + COOKIE_HELP);
  const ts = Math.floor(Date.now() / 1000);
  const h = `${ts}_${crypto.createHash('sha1').update(`${ts} ${sid} ${ROOT}`).digest('hex')}`;
  return `SAPISIDHASH ${h} SAPISID1PHASH ${h} SAPISID3PHASH ${h}`;
}

// ── at 令牌 ───────────────────────────────────────────────────────────────

let AT = '';

async function atToken(cookie) {
  if (AT) return AT;
  if (CONFIG.at) { AT = CONFIG.at; return AT; }
  const url = `${ROOT}/u/${CONFIG.account}/app`;
  if (CONFIG.verbose) console.log(`GET ${url}（取 at 令牌）`);
  const res = await httpRequest(url, {
    headers: {
      ...browserHeaders(cookie, { site: 'none', dest: 'document' }),
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'sec-fetch-mode': 'navigate',
      'upgrade-insecure-requests': '1',
    },
  });
  const html = res.text;
  const patterns = [
    /"SNlM0e"\s*:\s*"([^"]+)"/,
    /\["SNlM0e","([^"]+)"\]/,
    /"at"\s*:\s*"([A-Za-z0-9_-]{15,60}:\d{10,16})"/,
    /"([A-Za-z0-9_-]{20,40}:\d{13})"/,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m) { AT = m[1]; return AT; }
  }
  if (/accounts\.google\.com\/ServiceLogin|id="identifierNext"/.test(html)) {
    if (CONFIG.cookiesFile && fs.existsSync(CONFIG.cookiesFile)) fs.rmSync(CONFIG.cookiesFile);
    throw new Error(`页面被踢到登录页（HTTP ${res.status}），缓存已清。\n` + COOKIE_HELP);
  }
  throw new Error(`HTTP ${res.status}，页面里没有 at 令牌。\n` + AT_HELP);
}

// ── batchexecute ──────────────────────────────────────────────────────────

function sourcePath(conv) {
  const base = `/u/${CONFIG.account}/app`;
  if (!conv) return base;
  return `${base}/${conv.replace(/^c_/, '')}`;
}

async function rpc(cookie, rpcid, payload, { conv = '', at = null } = {}) {
  const token = at || await atToken(cookie);
  const inner = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const query = new URLSearchParams({
    rpcids: rpcid,
    'source-path': sourcePath(conv),
    bl: CONFIG.bl,
    'f.sid': fSid,
    hl: CONFIG.hl,
    pageId: 'none',
    _reqid: String(nextReqid()),
    rt: 'c',
  });
  const url = `${ROOT}/u/${CONFIG.account}/_/BardChatUi/data/batchexecute?${query}`;
  const body = new URLSearchParams({
    'f.req': JSON.stringify([[[rpcid, inner, null, 'generic']]]),
    at: token,
  }).toString();
  if (CONFIG.verbose) console.log(`POST batchexecute rpcids=${rpcid} ${sourcePath(conv)}`);
  const res = await httpRequest(url, {
    method: 'POST',
    headers: { ...browserHeaders(cookie), 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body,
  });
  const text = res.text;
  if (CONFIG.verbose) console.log(`  ← HTTP ${res.status} ${text.length} 字节`);
  const frames = parseBatchexecute(text);
  const hit = frames.find((f) => f.rpcid === rpcid);
  if (!hit) {
    const snippet = text.replace(/\s+/g, ' ').slice(0, 200);
    if (/accounts\.google\.com|<html/i.test(text) || res.status === 401 || res.status === 403) {
      if (CONFIG.cookiesFile && fs.existsSync(CONFIG.cookiesFile)) fs.rmSync(CONFIG.cookiesFile);
      throw new Error(`登录态被拒（HTTP ${res.status}）。缓存已清。\n` + COOKIE_HELP);
    }
    throw new Error(`HTTP ${res.status}，响应里没有 ${rpcid} 的数据帧：${snippet}`);
  }
  if (hit.error) throw new Error(`${rpcid} 返回错误码 ${JSON.stringify(hit.error)}`);
  if (hit.raw == null) return null;
  // 帧结构 ["wrb.fr","<rpcid>","<载荷 JSON 字符串>",null,null,<错误码>,…]，真数据要再 JSON.parse 一次。
  try { return JSON.parse(hit.raw); } catch { return hit.raw; }
}

// 响应体是 )]}' 前缀 + 若干「长度行 + JSON 行」，逐行挑 JSON 数组，再取 wrb.fr 帧。
function parseBatchexecute(text) {
  const frames = [];
  const clean = String(text).replace(/^\)\]\}'\s*/, '');
  for (const line of clean.split('\n')) {
    const s = line.trim();
    if (s[0] !== '[') continue;
    let arr;
    try { arr = JSON.parse(s); } catch { continue; }
    if (!Array.isArray(arr)) continue;
    for (const fr of arr) {
      if (Array.isArray(fr) && fr[0] === 'wrb.fr') frames.push({ rpcid: fr[1], raw: fr[2], error: fr[5] });
    }
  }
  return frames;
}

// ── 会话轮次 ──────────────────────────────────────────────────────────────

function normalizeConversation(input) {
  const s = String(input || '').trim().replace(/^['"]|['"]$/g, '');
  if (!s) return '';
  const fromUrl = s.match(/\/app\/([0-9a-z]+)/i);
  if (fromUrl) return 'c_' + fromUrl[1];
  const bare = s.match(/^(?:c_)?([0-9a-f]{8,})$/i);
  if (bare) return 'c_' + bare[1];
  return s.startsWith('c_') ? s : 'c_' + s;
}

// 选中那一支回答的正文：候选里 [0] 等于 [3][3] 的那个；空正文的分支要跳过。
function pickResponse(turn) {
  const meta = turn && turn[3];
  const cands = (meta && meta[0]) || [];
  const selected = meta && meta[3];
  const body = (c) => (c && c[1] && typeof c[1][0] === 'string' ? c[1][0] : '');
  const hit = cands.find((c) => c && c[0] === selected && body(c))
    || cands.find((c) => body(c))
    || cands.find((c) => c && c[0] === selected);
  return hit ? body(hit) : '';
}

function extractTurns(payload) {
  const raw = (payload && payload[0]) || [];
  if (!Array.isArray(raw)) return [];
  const turns = raw.map((t) => {
    const meta = (t && t[3]) || [];
    const ts = t && t[4];
    return {
      prompt: (t && t[2] && t[2][0] && t[2][0][0]) || '',
      response: pickResponse(t),
      model: meta[21] || '',
      modelId: meta[31] || '',
      region: meta[8] || '',
      conversationId: (t && t[0] && t[0][0]) || '',
      responseId: (t && t[0] && t[0][1]) || '',
      branchId: meta[3] || '',
      branches: ((meta[0]) || []).map((c) => c && c[0]).filter(Boolean),
      time: Array.isArray(ts) ? ts[0] * 1000 + Math.round((ts[1] || 0) / 1e6) : null,
    };
  });
  // 抓包里是倒序（最新在前），按时间再排一次更稳。
  return turns.sort((a, b) => (b.time || 0) - (a.time || 0));
}

async function readTurns(cookie, conv) {
  const payload = await rpc(cookie, 'hNvQHb', [conv, CONFIG.limit, null, 1, [0], [4], null, 1], { conv });
  return extractTurns(payload);
}

// ── 剪贴板 ────────────────────────────────────────────────────────────────

function copyToClipboard(text) {
  if (process.platform !== 'win32') throw new Error(`当前平台 ${process.platform} 不支持写剪贴板，用 --print 或 --out。`);
  // 正文可能上万字，直接塞命令行会撑爆；落临时文件再让 PowerShell 自己读。
  const tmp = path.join(require('os').tmpdir(), `gemini-clip-${process.pid}-${Date.now()}.txt`);
  fs.writeFileSync(tmp, text, 'utf8');
  try {
    execFileSync('powershell', ['-NoProfile', '-Command',
      `Set-Clipboard -Value ([IO.File]::ReadAllText('${tmp.replace(/'/g, "''")}', [Text.Encoding]::UTF8))`]);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// ── 发消息（WebChannel，实验性）────────────────────────────────────────────

function encVarint(n) {
  let v = BigInt(n);
  const out = [];
  do { let b = Number(v & 0x7fn); v >>= 7n; if (v) b |= 0x80; out.push(b); } while (v);
  return Buffer.from(out);
}
const encTag = (field, wt) => encVarint(field * 8 + wt);
const encInt = (field, n) => Buffer.concat([encTag(field, 0), encVarint(n)]);
function encBytes(field, buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf, 'utf8');
  return Buffer.concat([encTag(field, 2), encVarint(b.length), b]);
}
const encMsg = (field, buf) => encBytes(field, buf);
const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
const rand32 = () => Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 6);

function channelUrl(params) {
  // 抓包里参数之间的空格是 %20 而不是 +，照抄能少踩坑。
  return `${CHANNEL}?${new URLSearchParams(params)}`.replace(/\+/g, '%20');
}

async function channelSend(cookie, text, { wait = 0 } = {}) {
  const headers = browserHeaders(cookie, { site: 'same-site' });
  headers['content-type'] = 'application/x-www-form-urlencoded';
  const auth = sapisidHash(cookie);
  let rid = 100000 + Math.floor(Math.random() * 899999);

  // 1) bind：X-HTTP-Session-Id 占位写死 gsessionid，真正的值从响应头 x-http-session-id 拿。
  const bindRes = await httpRequest(channelUrl({
    VER: '8', RID: String(rid), CVER: '22', 'X-HTTP-Session-Id': 'gsessionid',
    $httpHeaders: `Authorization:${auth}`,
  }), { method: 'POST', headers, body: 'count=0' });
  const bindBody = bindRes.text;
  const gsessionid = bindRes.headers['x-http-session-id'] || '';
  const sid = (bindBody.match(/\["c","([^"]+)"/) || [])[1];
  if (CONFIG.verbose) console.log(`bind ← HTTP ${bindRes.status} gsessionid=${gsessionid || '(缺)'} ${bindBody.trim().slice(0, 120)}`);
  if (!sid) throw new Error(`长连接握手失败（HTTP ${bindRes.status}）：${bindBody.slice(0, 160)}`);

  const postFrame = async (ofs, payload, aid) => {
    const url = channelUrl({
      VER: '8', gsessionid, SID: sid, RID: String(++rid), AID: String(aid || 0), zx: rand32(), t: '1',
    });
    const body = `count=1&ofs=${ofs}&req0___data__=${b64url(payload)}`;
    const res = await httpRequest(url, { method: 'POST', headers, body });
    const t = res.text;
    if (CONFIG.verbose) console.log(`  ofs=${ofs} (${payload.length}B) ← HTTP ${res.status} ${t.trim()}`);
    return { aid: Number((t.match(/\d+\s*\n?\[?\d+,\s*(\d+)/) || [])[1] || 0), text: t };
  };

  // 2) 初始化帧：客户端槽位 + 语言 + 会话内 UUID。
  const init = encMsg(2, Buffer.concat([
    encMsg(1, Buffer.concat([encInt(1, 1), encBytes(2, CLIENT_ID), encBytes(3, CONFIG.hl), encBytes(4, randomGuid())])),
    encInt(2, 0),
  ]));
  const a = await postFrame(0, init, 0);

  // 3) 提问帧：12 <len> 08 01 4A <len> 0A <len> <文本 UTF-8>，纯文本和粘贴长文同构。
  const askFrame = encMsg(2, Buffer.concat([encInt(1, 1), encMsg(9, encBytes(1, text))]));
  const b = await postFrame(1, askFrame, a.aid);

  // 4) 收尾帧：22 02 08 01。
  const tail = encMsg(4, encInt(1, 1));
  const c = await postFrame(2, tail, b.aid);

  const out = { gsessionid, sid, acks: [a.text.trim(), b.text.trim(), c.text.trim()] };
  if (wait > 0) out.replies = await channelPoll(gsessionid, sid, headers, wait);
  return out;
}

async function channelPoll(gsessionid, sid, headers, seconds) {
  const url = channelUrl({
    VER: '8', RID: 'rpc', SID: sid, gsessionid, AID: '0', CI: '0', TYPE: 'xmlhttp', zx: rand32(), t: '1',
  });
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), seconds * 1000);
  try {
    const res = await httpRequest(url, { headers, signal: ctl.signal });
    return [res.text];
  } catch (e) {
    return [e.name === 'AbortError' ? `（等了 ${seconds}s 没有再收到数据）` : `（${e.message}）`];
  } finally {
    clearTimeout(timer);
  }
}

// ── 展示 ──────────────────────────────────────────────────────────────────

function fmtTime(ms) {
  if (!ms) return '         ';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const head = (s, n) => {
  const one = String(s || '').replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n) + '…' : one;
};

function printList(turns, conv) {
  console.log(`${conv}  共 ${turns.length} 轮（1 = 最新）\n`);
  if (turns.length === 0) return;
  turns.forEach((t, i) => {
    console.log(`  [${String(i + 1).padStart(2)}] ${fmtTime(t.time)}  ${t.model || '?'}  ${t.response.length} 字`);
    console.log(`       问: ${head(t.prompt, 60)}`);
  });
  console.log(`\n复制第 N 条回答: node gemini.js copy ${conv} -n N`);
}

function printTurns(turns) {
  turns.forEach((t, i) => {
    console.log(`\n${'─'.repeat(70)}`);
    console.log(`[${i + 1}] ${fmtTime(t.time)}  ${t.model}${t.region ? ' / ' + t.region : ''}  ${t.responseId}`);
    console.log(`分支 ${t.branchId}（候选 ${t.branches.join(', ')}）`);
    console.log(`\n问：\n${t.prompt}\n\n答：\n${t.response}`);
  });
  console.log('');
}

// ── 命令 ──────────────────────────────────────────────────────────────────

async function cmdConfig(cookie) {
  const [profile, geo, gems, prompts] = await Promise.all([
    rpc(cookie, 'o30O0e', [['me'], [[['person.photo', 'person.name', 'person.email']], null, [1, 7]]]),
    rpc(cookie, 'K4WWud', [[0], [CONFIG.hl]]),
    rpc(cookie, 'cYRIkd', [CONFIG.hl]),
    rpc(cookie, 'Te6DCf', [[CONFIG.hl], [1, 2]]),
  ]);
  console.log('账号资料 (o30O0e):');
  console.log('  ' + head(JSON.stringify(profile), 400));
  console.log('\n地区 (K4WWud):');
  console.log('  ' + head(JSON.stringify(geo), 300));
  console.log(`\nGem 目录 (cYRIkd): ${Array.isArray(gems) ? gems.length : '?'} 个顶层项`);
  console.log('  ' + head(JSON.stringify(gems), 500));
  console.log('\n推荐提示词 (Te6DCf):');
  console.log('  ' + head(JSON.stringify(prompts), 500));
  if (CONFIG.asJson) console.log('\n' + JSON.stringify({ profile, geo, gems, prompts }, null, 2));
}

async function cmdAsk(cookie, prompt, conv) {
  console.log('发消息走 WebChannel（实验性）。抓包里只截到了发送侧，服务端推流的长轮询响应体是空的，');
  console.log('所以本次只保证把帧按抓包字节发出去，并把长连接上的原始回包打出来。\n');
  const r = await channelSend(cookie, prompt, { wait: CONFIG.wait });
  console.log(`\n发完了。gsessionid=${r.gsessionid}  SID=${r.sid}`);
  r.acks.forEach((t, i) => console.log(`  帧${i} ← ${t}`));
  if (r.replies) {
    console.log('\n长连接回包（原始）：');
    r.replies.forEach((t) => console.log('  ' + t.replace(/\n/g, '\n  ')));
  } else {
    console.log('\n没等回包。加 --wait 30 会挂 30 秒读长连接，把原始帧打出来。');
    if (conv) console.log(`会话有 id 的话，稍后可直接 node gemini.js read ${conv} 看有没有落进去。`);
  }
}

async function cmdCopy(cookie, conv) {
  const turns = await readTurns(cookie, conv);
  const t = turns[CONFIG.index - 1];
  if (!t) throw new Error(`${conv} 只有 ${turns.length} 轮，取不到第 ${CONFIG.index} 条回答。`);
  if (!t.response) throw new Error(`第 ${CONFIG.index} 条回答是空的。`);
  if (CONFIG.print) {
    process.stdout.write(t.response.replace(/\n?$/, '\n'));
    return;
  }
  if (CONFIG.out) {
    fs.writeFileSync(CONFIG.out, t.response, 'utf8');
    console.log(`已写入 ${CONFIG.out}（${t.response.length} 字）`);
    return;
  }
  copyToClipboard(t.response);
  console.log(`已复制第 ${CONFIG.index} 条回答到剪贴板（${t.response.length} 字，${fmtTime(t.time)}，${t.model}）`);
  console.log(`  问: ${head(t.prompt, 60)}`);
  console.log('  答: ' + head(t.response, 120));
}

async function cmdRaw(cookie, rpcid, payloadJson, conv) {
  let payload;
  try { payload = JSON.parse(payloadJson || '[]'); } catch { payload = payloadJson; }
  const out = await rpc(cookie, rpcid, payload, { conv });
  console.log(JSON.stringify(out, null, 2));
}

async function browse(cookie, conv) {
  const turns = await readTurns(cookie, conv);
  printList(turns, conv);
  if (!process.stdin.isTTY || !process.stdout.isTTY) return;
  const brl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q) => new Promise((r) => brl.question(q, r));
  try {
    for (;;) {
      const raw = (await ask('序号=复制该回答  r=重读  q=退出 > ')).trim();
      if (!raw) continue;
      if (raw === 'q') break;
      if (raw === 'r') { const t = await readTurns(cookie, conv); printList(t, conv); continue; }
      const n = parseInt(raw, 10);
      if (!Number.isFinite(n) || n < 1 || n > turns.length) { console.log('看不懂。给个序号，或 r / q。'); continue; }
      const t = turns[n - 1];
      if (!t.response) { console.log('这条回答是空的。'); continue; }
      copyToClipboard(t.response);
      console.log(`已复制第 ${n} 条回答到剪贴板（${t.response.length} 字）`);
      console.log('── ' + t.response.slice(0, 200).replace(/\n/g, '\n') + (t.response.length > 200 ? '\n…' : ''));
    }
  } finally {
    brl.close();
  }
}

let rl = null;

async function main() {
  const cmd = positional[0];
  if (CONFIG.verbose && PROXY) console.log(`走代理 ${PROXY}`);
  const cookie = loadCookies(CONFIG.cookiesFile, { refresh: CONFIG.refreshCookies });

  if (cmd === 'raw') {
    if (!positional[1]) throw new Error('用法: node gemini.js raw <rpcid> "<载荷 JSON>" [--conv <会话>]');
    await cmdRaw(cookie, positional[1], positional[2], flagValue('--conv', ''));
    return;
  }
  if (cmd === 'config') { await cmdConfig(cookie); return; }
  if (cmd === 'ask') {
    const prompt = positional[1];
    if (!prompt) throw new Error('用法: node gemini.js ask "<提问>" [--conv <会话>] [--wait N]');
    await cmdAsk(cookie, prompt, normalizeConversation(flagValue('--conv', '')));
    return;
  }

  const conv = normalizeConversation(positional[1] || flagValue('--conv', '') || cmd);
  if (cmd === 'copy' || cmd === 'read' || cmd === 'list' || cmd === 'conversation') {
    if (!conv) throw new Error('用法: node gemini.js <list|read|copy> <会话>');
    if (cmd === 'copy') { await cmdCopy(cookie, conv); return; }
    const turns = await readTurns(cookie, conv);
    if (cmd === 'list') { if (CONFIG.asJson) console.log(JSON.stringify(turns, null, 2)); else printList(turns, conv); return; }
    printTurns(turns);
    return;
  }

  // 没给命令：有会话当 read，没有就交互问一个。
  if (conv) { printTurns(await readTurns(cookie, conv)); return; }
  if (!process.stdin.isTTY) {
    console.log('用法: node gemini.js <list|read|copy> <会话>');
    console.log('      node gemini.js copy https://gemini.google.com/u/<n>/app/<会话ID>');
    return;
  }
  rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ans = (await new Promise((r) => rl.question('会话 id 或会话页 URL > ', r))).trim();
  rl.close();
  rl = null;
  const picked = normalizeConversation(ans);
  if (!picked) throw new Error('没给会话，退出。');
  await browse(cookie, picked);
}

// 把 error 及其 cause 链拼成一行——底层网络错误（ECONNRESET / 证书 / DNS）都在 cause 里，
// 只打 e.message 会得到光秃秃一句「fetch failed」。
function errorText(e) {
  const parts = [];
  const seen = new Set();
  for (let cur = e; cur && !seen.has(cur); cur = cur.cause) {
    seen.add(cur);
    parts.push((cur.code ? cur.code + ': ' : '') + (cur.message || String(cur)));
  }
  return parts.join(' ← ') || String(e);
}

main().then(() => {
  // Windows 上还有未关闭的网络句柄时，process.exit 会触发 libuv 断言。
  if (rl) rl.close();
  setTimeout(() => process.exit(0), 50);
}).catch((e) => {
  console.error('\n[失败] ' + errorText(e));
  // 直连 google 超时/被重置，八成是没走代理。
  if (!PROXY && /ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|socket hang up|socket disconnected|TLS/i.test(errorText(e))) {
    console.error('提示：连不上。若本机靠代理上网，设 HTTPS_PROXY 或用 --proxy <url>（Gemini 需要能出去的线路）。');
  }
  if (rl) rl.close();
  setTimeout(() => process.exit(1), 50);
});
