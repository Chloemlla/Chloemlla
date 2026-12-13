#!/usr/bin/env node
/**
 * 夸克网盘分享 · 分批转存
 *
 * VIP 批量转存有数量上限，本脚本把「某个分享目录的直接子项」
 * （文件或文件夹都算 1 个）按每批 BATCH 个依次转存，每批等任务完成
 * 后再隔 BATCH_GAP_MS 发下一批，直到全部完成。
 *
 * 请求头与抓包（Windows 桌面版 Chrome 151）逐项对齐：
 *   sec-ch-ua* / sec-fetch-* / accept-language / cache-control / pragma / priority
 *   content-type 按端点区分：v2/detail 用 application/json;charset=UTF-8，save 用 application/json
 *   查询串带 _t_group。:authority/:method/:path/:scheme 是 HTTP/2 伪头，fetch 自己生成；
 *   accept-encoding、content-length 由运行时按实际请求体生成，都不写死。
 *
 * 用法：
 *   node quark-save.js <分享链接> <提取码>        # 链接里的 #/list/share/<fid> 自动拆成要转存的目录
 *   node quark-save.js                            # 交互输入分享链接 / 提取码
 *   node quark-save.js --dry-run                  # 只列出分批，不转存
 *   node quark-save.js --dest                     # 只查询默认保存目录
 *   node quark-save.js --batch 5 --gap 4000       # 每批个数 / 批间隔(毫秒)
 *   node quark-save.js --download                 # 转存完交给 quark-download.js 继续挑文件下
 *   node quark-save.js --ask                      # 把配置逐项问一遍（回车接受默认值）
 *   断点续传：完成的 fid 写状态文件，重跑自动跳过
 *
 *   cookie 默认缓存在脚本目录的 .quark-cookie，和 quark-download.js 共用。
 *   __puus 是 HttpOnly，Console 的 copy(document.cookie) 拿不到，缺它会 31001。
 *   第一次：F12 → Network → 刷新 → 点一条 drive-pc.quark.cn 请求 → 右键 Copy as cURL，整段粘贴后直接跑。
 *   脚本只从 -b / Cookie 头里取出 cookie。之后直接跑即可。过期或换号时加 --refresh-cookies 再复制一次。
 *   想用别的文件就传 --cookies <路径>。
 *
 * 配置项（每项都支持 CLI 参数 / 环境变量 / 交互提问三条通道，优先级同左）：
 *   --cookies        QUARK_COOKIES     cookies 文件（默认 .quark-cookie；- 表示只读剪贴板不缓存）
 *   --pwd            QUARK_PWD         分享链接或 pwd_id
 *   --passcode       QUARK_PASSCODE    提取码（没有就留空）
 *   --target         QUARK_TARGET      要转存的分享目录 fid（0 = 分享根目录，链接里带则自动拆）
 *   --to             QUARK_TO          存到自己网盘的目录 fid（0 = 网盘根目录）
 *   --batch          QUARK_BATCH       每批个数(1-20)
 *   --gap            QUARK_GAP         批与批之间的间隔毫秒
 *   --state          QUARK_STATE       断点续传状态文件
 *   --share-dn       QUARK_SHARE_DN    x-clouddrive-share-dn（抓包里的，可留空）
 *   --dry-run        QUARK_DRY_RUN=1   只列出分批不转存（--no-dry-run 关掉）
 *   --verbose        VERBOSE=1         打印每次请求（--quiet 关掉）
 *
 *   交互终端下，哪项没显式给、且默认值在本机不可用（cookies 文件不存在），就逐项问你一次；
 *   非交互终端（管道、定时任务）下改成报错并说明该传什么。
 *   要显式关掉提问：--no-ask，或 QUARK_ASK=0 / QUARK_NONINTERACTIVE=1。
 */
'use strict';

const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

// ---------------------------------------------------------------------------
// 配置：CLI 参数 > 环境变量 > 默认值；交互终端下缺哪项就逐项问哪项
// ---------------------------------------------------------------------------
const args = process.argv.slice(2);

// 声明式配置表：一处定义，CLI 解析、环境变量、交互提问、校验全都跟着走。
// kind 只用来判断"这个值在这台机器上能不能用"（file 查存在），
// 不填 kind 的（批大小/间隔/开关）默认值永远可用，所以交互模式下不会被问。
const SETTINGS = [
  { key: 'cookiesFile', type: 'string', env: 'QUARK_COOKIES', flags: ['--cookies'], optional: true,
    label: 'cookies 文件', hint: '默认脚本目录的 .quark-cookie；没有就读一次剪贴板并缓存。填 - 则每次只读剪贴板。必须含 __puus',
    def: '' },
  { key: 'pwd', type: 'string', env: 'QUARK_PWD', flags: ['--pwd'], optional: true,
    label: '分享链接或 pwd_id', hint: 'https://pan.quark.cn/s/<pwd_id>#/list/share/<fid>，fid 会自动拆出来',
    def: '' },
  { key: 'passcode', type: 'string', env: 'QUARK_PASSCODE', flags: ['--passcode'], optional: true,
    label: '提取码', hint: '没有就直接回车', def: '' },
  { key: 'target', type: 'string', env: 'QUARK_TARGET', flags: ['--target'], optional: true,
    label: '要转存的分享目录 fid', hint: '留空则用链接里 #/list/share/ 后面那段，都没有就是分享根目录',
    def: '' },
  { key: 'to', type: 'string', env: 'QUARK_TO', flags: ['--to'],
    label: '存到自己网盘的目录 fid', hint: '0 = 网盘根目录；--dest 可查当前默认保存目录',
    def: '0' },
  { key: 'batch', type: 'int', env: 'QUARK_BATCH', flags: ['--batch'], min: 1, max: 20,
    label: '每批个数', hint: '1-20，文件夹和文件都算 1 个', def: 5 },
  { key: 'gap', type: 'int', env: 'QUARK_GAP', flags: ['--gap'], min: 0, max: 600000,
    label: '批间隔(毫秒)', hint: '每批完成后再等这么久才发下一批', def: 4000 },
  { key: 'stateFile', type: 'string', env: 'QUARK_STATE', flags: ['--state'],
    label: '断点续传状态文件', hint: '记录已转存的 fid，重跑自动跳过',
    defFn: (c) => path.join(__dirname, `.quark-save-${c.pwd || 'default'}.json`) },
  { key: 'shareDn', type: 'string', env: 'QUARK_SHARE_DN', flags: ['--share-dn'], optional: true,
    label: 'x-clouddrive-share-dn', hint: '抓包里的设备号，留空则不发送该头',
    def: '263c328b-b960-45db-84f2-6f4631f6be05' },
  { key: 'dryRun', type: 'bool', env: 'QUARK_DRY_RUN', flags: ['--dry-run'], offFlag: '--no-dry-run',
    label: '只预览不转存', hint: 'y/n', def: false },
  { key: 'download', type: 'bool', env: 'QUARK_DOWNLOAD', flags: ['--download'], offFlag: '--no-download',
    label: '转存后交给下载脚本选文件', hint: 'y/n，进 quark-download.js 浏览 --to 那个目录', def: false },
  { key: 'verbose', type: 'bool', env: 'VERBOSE', flags: ['--verbose'], offFlag: '--quiet',
    label: '打印每次请求', hint: 'y/n', def: false },
];

// 取值型选项要把它和它的值从「位置参数」里排除掉（否则 --batch 5 会把 5 当分享链接）；
// 布尔 flag 不吃下一格，所以不参与
const VALUE_OPTS = new Set(SETTINGS.filter((s) => s.type !== 'bool').flatMap((s) => s.flags));
const consumed = new Set();
args.forEach((a, i) => { if (VALUE_OPTS.has(a)) { consumed.add(i); consumed.add(i + 1); } });
const positionals = args.filter((a, i) => !consumed.has(i) && !a.startsWith('-'));

const hasFlag = (name) => args.includes(name);
const BOOL_TRUE = new Set(['1', 'true', 'yes', 'on', 'y']);
const BOOL_FALSE = new Set(['0', 'false', 'no', 'off', 'n']);

// 允许显式关掉（空串 / - / none 都算"不用"）
const isNoValue = (v) => v === undefined || v === null || /^(|-|none|null|no)$/i.test(String(v).trim());

function toBool(v, fallback) {
  const s = String(v).trim().toLowerCase();
  if (BOOL_TRUE.has(s)) return true;
  if (BOOL_FALSE.has(s)) return false;
  return fallback;
}

// stateFile 的默认值依赖别项，用 defFn 延迟算
function defaultOf(s, cfg) {
  return s.defFn ? s.defFn(cfg) : s.def;
}

// 用户显式给过的值（CLI > 环境变量）；undefined = 没给。布尔值可能是 false，判空要用 !== undefined
function requestedValue(s) {
  for (const f of s.flags) {
    const i = args.indexOf(f);
    if (i !== -1) return s.type === 'bool' ? true : args[i + 1];
  }
  if (s.offFlag && args.includes(s.offFlag)) return false;
  const e = s.env ? process.env[s.env] : undefined;
  if (e === undefined || e === '') return undefined;
  return s.type === 'bool' ? toBool(e, undefined) : e;
}

function coerce(s, v) {
  if (s.type === 'bool') return !!v;
  if (s.type === 'int') {
    const n = parseInt(v, 10);
    if (!isFinite(n)) return s.def;
    return Math.max(s.min, Math.min(s.max, n));
  }
  return String(v);
}

// 交互模式下要问的项：用户没显式给，且默认值在这台机器上不可用
function needsAsk(s) {
  if (s.when && !s.when(CONFIG)) return false;
  if (s.optional) return false; // 选填项等真用到再问，别一上来就拦人
  if (requestedValue(s) !== undefined) return false;
  const v = defaultOf(s, CONFIG);
  if (isNoValue(v)) return false; // 显式留空/填 - 是「就是不用它」，不是「不可用」
  if (s.kind === 'file') return !fs.existsSync(v);
  return false; // 标量都有合理默认值，不打扰
}

function validate(s, v) {
  if (s.type === 'int') {
    const n = parseInt(v, 10);
    if (!isFinite(n)) return '请输入数字';
    if (n < s.min || n > s.max) return `请填 ${s.min}-${s.max} 之间的数`;
    return null;
  }
  if (isNoValue(v)) return null;
  if (s.kind === 'file' && !fs.existsSync(v)) return `文件不存在: ${v}`;
  return null;
}

const CONFIG = {
  destMode: args.includes('--dest'),
};

// 提问必须能硬关掉：定时任务/CI 里 stdin 不是终端，但 stdout 可能被重定向，
// readline 一旦等 stdin 就挂死，所以留一个显式开关兜底
const ASK_DISABLED = hasFlag('--no-ask') || process.env.QUARK_ASK === '0' || process.env.QUARK_NONINTERACTIVE === '1';
const canAsk = () => !ASK_DISABLED && process.stdin.isTTY && process.stdout.isTTY;

// 提问与「输入分享链接」共用同一个 readline，而且统一走下面这条取行队列。
// 不用 rl.question：它只挂一次性监听，粘贴/管道一次性涌进来的行会在监听挂上之前被丢掉，
// 而 stdin 一结束进程就直接静默退出；先把行收进队列就不会丢。
let sharedRl = null;
const lineQueue = [];
const lineWaiters = [];
let inputClosed = false;

function getRl() {
  if (!sharedRl) {
    sharedRl = readline.createInterface({ input: process.stdin, output: process.stdout });
    sharedRl.on('line', (line) => {
      const w = lineWaiters.shift();
      if (w) w(line); else lineQueue.push(line);
    });
    sharedRl.on('close', () => {
      inputClosed = true;
      while (lineWaiters.length) lineWaiters.shift()(null);
    });
  }
  return sharedRl;
}

// 取一行；输入已结束返回 null
function nextLine() {
  if (lineQueue.length > 0) return Promise.resolve(lineQueue.shift());
  if (inputClosed) return Promise.resolve(null);
  getRl();
  return new Promise((resolve) => lineWaiters.push(resolve));
}

function closeRl() {
  if (sharedRl) { sharedRl.close(); sharedRl = null; }
}

// 问一项。回车=接受默认值；选填项若默认值不可用，回车=不设（null）
function askOne(s) {
  return new Promise((resolve) => {
    const step = () => {
      const def = defaultOf(s, CONFIG);
      const usable = !validate(s, def);
      const shown = s.type === 'bool' ? (def ? 'Y/n' : 'y/N')
        : (usable ? String(def) : (s.optional ? '-' : String(def)));
      process.stdout.write(`  ${s.label} [${shown}]` + (s.hint ? `\n    ${s.hint}` : '') + '\n  > ');
      nextLine().then((line) => {
        if (line === null) {
          // 输入被截断（管道/粘贴提前结束）：别再空转，用默认值收场
          process.stdout.write('\n');
          return resolve(s.optional && !usable ? null : coerce(s, def));
        }
        const raw = line.trim();
        if (s.type === 'bool') {
          if (raw === '') return resolve(!!def);
          const b = toBool(raw, undefined);
          if (b === undefined) { console.log('    请输入 y 或 n'); return step(); }
          return resolve(b);
        }
        if (raw === '') return resolve(s.optional && !usable ? null : coerce(s, raw === '' ? def : raw));
        const err = validate(s, raw);
        if (err) { console.log(`    ${err}`); return step(); }
        resolve(coerce(s, raw));
      });
    };
    step();
  });
}

// 解析全部配置（SETTINGS 的顺序即默认值的依赖顺序），缺项按情况提问或报错
async function setupConfig() {
  for (const s of SETTINGS) {
    const v = requestedValue(s);
    CONFIG[s.key] = coerce(s, v !== undefined ? v : defaultOf(s, CONFIG));
  }

  const askAll = hasFlag('--ask');
  const todo = SETTINGS.filter((s) => askAll || needsAsk(s));

  if (todo.length > 0) {
    if (!canAsk()) {
      // 显式要了 --ask 却问不了：这是配置错误，直接停下
      if (askAll) {
        console.error(ASK_DISABLED
          ? '--ask 需要交互终端，但提问已被 --no-ask / QUARK_ASK=0 / QUARK_NONINTERACTIVE=1 关掉。'
          : '--ask 需要交互终端（stdin/stdout 都要是终端），当前是管道或重定向。');
        process.exit(1);
      }
      // 没要 --ask 又没法问：必需的项报错说清该传什么，其余只提示一句
      const why = ASK_DISABLED
        ? '提问已被 --no-ask / QUARK_ASK=0 / QUARK_NONINTERACTIVE=1 关掉'
        : '当前不是交互终端（无法逐项询问）';
      const blocked = todo.filter((s) => s.kind === 'file');
      if (blocked.length > 0) {
        console.error(`以下配置在这台机器上不可用，且${why}：`);
        for (const s of blocked) {
          console.error(`  ${s.label}: ${defaultOf(s, CONFIG)}`);
          console.error(`    用 ${s.flags[0]} <值> 或环境变量 ${s.env} 指定`);
        }
        process.exit(1);
      }
      for (const s of todo) console.error(`提示: ${s.label} 当前值可能不可用（${defaultOf(s, CONFIG)}），可用 ${s.env} 覆盖`);
    } else {
      getRl(); // 先把 readline 建起来，提问和后面的分享链接输入共用它
      console.log(askAll
        ? '\n== 逐项配置（直接回车接受方括号里的值）=='
        : `\n== 有 ${todo.length} 项配置缺失或在本机不可用，逐项确认（直接回车接受方括号里的值）==`);
      for (const s of todo) {
        if (s.when && !s.when(CONFIG)) continue;
        CONFIG[s.key] = await askOne(s);
      }
      console.log('');
    }
  }

  // 位置参数是「分享链接 提取码」的快捷入口，优先级低于显式的 --pwd / --passcode
  const pwdGiven = requestedValue(SETTINGS.find((s) => s.key === 'pwd')) !== undefined;
  const passGiven = requestedValue(SETTINGS.find((s) => s.key === 'passcode')) !== undefined;
  if (positionals.length > 0 && !pwdGiven) CONFIG.pwd = positionals[0];
  if (positionals.length > 1 && !passGiven) CONFIG.passcode = positionals[1];

  // 链接里的 #/list/share/<fid> 自动拆成要转存的目录；显式 --target 优先
  const parsed = parseShare(CONFIG.pwd);
  CONFIG.pwd = parsed.pwd;
  const targetGiven = requestedValue(SETTINGS.find((s) => s.key === 'target')) !== undefined;
  if (!targetGiven && parsed.target) CONFIG.target = parsed.target;
  if (isNoValue(CONFIG.target)) CONFIG.target = '0';

  CONFIG.passcode = isNoValue(CONFIG.passcode) ? '' : String(CONFIG.passcode).trim();
  CONFIG.shareDn = isNoValue(CONFIG.shareDn) ? '' : String(CONFIG.shareDn).trim();
  // 空 = 用默认缓存。只有显式写 - / none 才表示「不要缓存，每次读剪贴板」。
  CONFIG.refreshCookies = hasFlag('--refresh-cookies');
  CONFIG.cookiesFile = String(CONFIG.cookiesFile).trim() === ''
    ? path.join(__dirname, '.quark-cookie')
    : (isNoValue(CONFIG.cookiesFile) ? null : CONFIG.cookiesFile);
}

// 带标签日志：给每路输出加前缀，避免串行错乱
function log(tag, ...out) {
  console.log(...(tag ? [tag, ...out] : out));
}

// ---------------------------------------------------------------------------
// cookies：浏览器导出的 JSON 或 name=value 文本，统一收成请求头用的 cookie 串，
// 并从里面取出 ctoken / __st_drive（夸克把这两个同时放在自定义头里）
// ---------------------------------------------------------------------------
const COOKIE_MARK = /(?:^|;\s*)__puus=/;
const COOKIE_HELP = [
  'cookie 不完整，缺 __puus（HttpOnly，Console 的 copy(document.cookie) 拿不到）。',
  '在已登录的 pan.quark.cn 按 F12 → Network → 刷新 → 点任意一条 drive-pc.quark.cn 请求',
  '→ 右键 Copy as cURL，整段粘贴后再跑。脚本只取出其中的 cookie。',
].join('\n');

function loadCookies(file, { refresh = false } = {}) {
  // 缓存命中就直接用。没有缓存、或 --refresh-cookies，才读一次剪贴板并写回。
  const cached = file && !refresh && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const fromClipboard = !cached.trim();
  const raw = (fromClipboard ? readClipboard() : cached).replace(/^﻿/, '').trim();
  const text = extractCookie(raw);
  if (!COOKIE_MARK.test(text)) {
    if (file && fs.existsSync(file) && !COOKIE_MARK.test(cached)) fs.rmSync(file);
    throw new Error(fromClipboard ? COOKIE_HELP : `缓存的 cookie 不完整，已删除 ${file}。\n` + COOKIE_HELP);
  }
  if (fromClipboard && file) {
    fs.writeFileSync(file, text + '\n', { encoding: 'utf8', mode: 0o600 });
    console.log(`cookie 已缓存到 ${file}，下次不用再复制。换号或过期时加 --refresh-cookies`);
  }
  const head = text.trimStart()[0];
  let pairs = [];
  if (head === '[' || head === '{') {
    const parsed = JSON.parse(text);
    const list = Array.isArray(parsed) ? parsed : parsed.cookies;
    if (!Array.isArray(list)) throw new Error('JSON 里找不到 cookies 数组');
    pairs = list
      .filter((c) => c && c.name && c.value !== undefined && /quark\.cn$/i.test(String(c.domain || '')))
      .map((c) => [String(c.name), String(c.value)]);
    if (pairs.length === 0) throw new Error('JSON 里没有 quark.cn 的 cookie');
  } else {
    pairs = text.split(/;\s*/).map((p) => {
      const i = p.indexOf('=');
      return i === -1 ? null : [p.slice(0, i).trim(), p.slice(i + 1).trim()];
    }).filter(Boolean);
  }
  const map = new Map(pairs);
  return {
    header: pairs.map(([k, v]) => `${k}=${v}`).join('; '),
    ctoken: map.get('ctoken') || '',
    st: map.get('__st_drive') || '',
  };
}

// 分享链接拆成 pwd_id 和要转存的目录 fid。
// https://pan.quark.cn/s/<pwd>#/list/share/<fid> → { pwd, target: fid }；没有 hash 时 target 为空。
function parseShare(raw) {
  const s = String(raw || '').trim();
  const pwd = (s.match(/pan\.quark\.cn\/s\/([0-9a-fA-F]+)/) || [])[1] || s;
  const target = (s.match(/#\/list\/share\/([0-9a-fA-F]+)/) || [])[1] || '';
  return { pwd, target };
}

// Console 里 copy(document.cookie) 之后，剪贴板就是 cookie 串
function readClipboard() {
  const buf = execFileSync('powershell', ['-NoProfile', '-Command',
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Clipboard -Raw'], { encoding: 'buffer' });
  return buf.toString('utf8').replace(/^\uFEFF/, '').trim();
}

// 剪贴板可能是 cookie 串、Copy as cURL 整段，或 cookies JSON。
// curl 只取 -b / --cookie，其次取 -H 'cookie: ...'。JSON 原样返回，交给下面按 JSON 解析。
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

// ---------------------------------------------------------------------------
// 请求头：与 HAR 中登录后的请求逐项对齐（Windows 桌面版 Chrome 151）
// ---------------------------------------------------------------------------
const T_GROUP =
  '0:_s_vp:1;9:_s_wx_channel_preview_back:3;13:_s_save_complete_auto_back:0;14:_s_share_save_terminal_tab:1';

function browserHeaders(cookie) {
  const h = {
    accept: 'application/json, text/plain, */*',
    'accept-language': 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
    'cache-control': 'no-cache',
    pragma: 'no-cache',
    priority: 'u=1, i',
    origin: 'https://pan.quark.cn',
    referer: `https://pan.quark.cn/s/${CONFIG.pwd}`,
    'sec-ch-ua': '"Not=A?Brand";v="99", "Google Chrome";v="151", "Chromium";v="151"',
    'sec-ch-ua-arch': '"x86"',
    'sec-ch-ua-bitness': '"64"',
    'sec-ch-ua-full-version': '"151.0.7922.174"',
    'sec-ch-ua-full-version-list':
      '"Not=A?Brand";v="99.0.0.0", "Google Chrome";v="151.0.7922.174", "Chromium";v="151.0.7922.174"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-model': '""',
    'sec-ch-ua-platform': '"Windows"',
    'sec-ch-ua-platform-version': '"15.0.0"',
    'sec-ch-ua-wow64': '?0',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
    'user-agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36',
    cookie: cookie.header,
  };
  if (CONFIG.shareDn) h['x-clouddrive-share-dn'] = CONFIG.shareDn;
  if (cookie.st) h['x-clouddrive-st'] = cookie.st;
  if (cookie.ctoken) h['x-csrf-token'] = cookie.ctoken;
  return h;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(cookie, reqPath, { method = 'GET', query = {}, body = null, contentType = null } = {}) {
  const qs = new URLSearchParams({ pr: 'ucpro', fr: 'h5', _t_group: T_GROUP, ...query });
  const reqHeaders = browserHeaders(cookie);
  if (body) reqHeaders['content-type'] = contentType || 'application/json';
  const url = `https://pan.quark.cn${reqPath}?${qs}`;
  if (CONFIG.verbose) log(null, `${method} ${url}`);
  const res = await fetch(url, {
    method,
    headers: reqHeaders,
    body: body ? JSON.stringify(body) : null,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new Error(`HTTP ${res.status} 非 JSON: ${text.slice(0, 200)}`);
  }
  if (/share missing/i.test(json.message || '')) {
    throw new Error(`文件来源缺失（${json.code} ${json.message}）。不是 cookie 失效`);
  }
  if (res.status === 401 && /require login|未登录/i.test(json.message || '')) {
    if (CONFIG.cookiesFile && fs.existsSync(CONFIG.cookiesFile)) fs.rmSync(CONFIG.cookiesFile);
    throw new Error(`登录失效（HTTP ${res.status} code=${json.code} ${json.message || ''}）。\n` + COOKIE_HELP);
  }
  if (!res.ok || json.code !== 0) {
    throw new Error(`HTTP ${res.status} code=${json.code} ${json.message || ''} ${reqPath} ${text.slice(0, 300)}`);
  }
  return json;
}

async function getStoken(cookie) {
  const json = await api(cookie, '/1/clouddrive/share/sharepage/v2/detail', {
    method: 'POST',
    query: { format: 'png' },
    contentType: 'application/json;charset=UTF-8',
    body: {
      pwd_id: CONFIG.pwd,
      passcode: CONFIG.passcode,
      pdir_fid: '0',
      force: 0,
      page: 1,
      size: 50,
      fetch_banner: 0,
      fetch_share: 1,
      fetch_total: 1,
      fetch_sub_file_cnt: 1,
      sort: 'file_type:asc,file_name:asc',
      support_visit_limit_private_share: true,
    },
  });
  const stoken = json.data && json.data.token_info && json.data.token_info.stoken;
  if (!stoken) throw new Error('没拿到 stoken，检查分享链接 / 提取码');
  return { stoken, title: (json.data.token_info && json.data.token_info.title) || '' };
}

// 列出某个分享目录的直接子项，自动翻页
async function listChildren(cookie, stoken, pdirFid) {
  const items = [];
  let page = 1;
  let total = Infinity;
  while (items.length < total) {
    const json = await api(cookie, '/1/clouddrive/share/sharepage/detail', {
      query: {
        pwd_id: CONFIG.pwd,
        stoken,
        pdir_fid: pdirFid,
        force: '0',
        _page: String(page),
        _size: '50',
        _fetch_banner: '0',
        _fetch_share: '0',
        _fetch_total: '1',
        fetch_sub_file_cnt: '1',
        _sort: 'file_type:asc,file_name:asc',
        ver: '2',
        support_visit_limit_private_share: 'true',
      },
    });
    const list = (json.data && json.data.list) || [];
    total = (json.metadata && json.metadata._total) || items.length + list.length;
    for (const it of list) {
      items.push({
        fid: it.fid,
        token: it.share_fid_token,
        name: it.file_name,
        dir: !!it.dir,
        include: it.include_items || 0,
      });
    }
    if (list.length === 0) break;
    page += 1;
    await sleep(200);
  }
  return items;
}

// 轮询转存任务直到结束。status: 0/1 进行中，2 成功
async function pollTask(cookie, taskId) {
  for (let retry = 0; retry < 90; retry++) {
    const json = await api(cookie, '/1/clouddrive/task', {
      query: { task_id: taskId, retry_index: String(retry) },
    });
    const data = json.data || {};
    const gap = (json.metadata && json.metadata.tq_gap) || 500;
    if (data.status === 2) return { ok: true, sum: data.save_as && data.save_as.save_as_sum_num };
    if (data.status !== 0 && data.status !== 1) {
      return { ok: false, status: data.status, raw: JSON.stringify(data).slice(0, 400) };
    }
    await sleep(gap);
  }
  return { ok: false, status: 'timeout' };
}

async function saveBatch(cookie, stoken, batch) {
  const json = await api(cookie, '/1/clouddrive/share/sharepage/save', {
    method: 'POST',
    contentType: 'application/json',
    body: {
      pwd_id: CONFIG.pwd,
      stoken,
      fid_list: batch.map((b) => b.fid),
      fid_token_list: batch.map((b) => b.token),
      to_pdir_fid: CONFIG.to,
      scene: 'link',
    },
  });
  const taskId = json.data && json.data.task_id;
  if (!taskId) throw new Error('save 没返回 task_id');
  return pollTask(cookie, taskId);
}

// ---------------------------------------------------------------------------
// 断点续传：完成的 fid 存 JSON，重跑直接跳过
// ---------------------------------------------------------------------------
function loadState() {
  try {
    const obj = JSON.parse(fs.readFileSync(CONFIG.stateFile, 'utf8'));
    if (obj && Array.isArray(obj.done)) return new Set(obj.done);
  } catch (e) { /* 无状态文件 */ }
  return new Set();
}

function saveState(done) {
  try {
    fs.mkdirSync(path.dirname(CONFIG.stateFile), { recursive: true });
    fs.writeFileSync(CONFIG.stateFile, JSON.stringify({ version: 1, done: [...done] }, null, 2), 'utf8');
  } catch (e) {
    console.error(`状态文件写入失败: ${e.message}`);
  }
}

// 命令行没给全时才问：分享链接（顺带拆出目录 fid）和提取码
async function resolveShare() {
  if (!CONFIG.pwd) {
    if (!canAsk()) {
      console.error('没有给分享链接。用法: node quark-save.js <分享链接> <提取码>');
      process.exit(1);
    }
    getRl();
    process.stdout.write('分享链接 > ');
    const parsed = parseShare((await nextLine()) || '');
    CONFIG.pwd = parsed.pwd;
    if (parsed.target && CONFIG.target === '0') CONFIG.target = parsed.target;
    if (!CONFIG.pwd) {
      console.error('没有输入分享链接。');
      process.exit(1);
    }
  }
  if (!CONFIG.passcode && requestedValue(SETTINGS.find((s) => s.key === 'passcode')) === undefined && positionals.length < 2) {
    if (!canAsk()) return; // 非交互就按无提取码的公开分享处理
    getRl();
    process.stdout.write('提取码（没有直接回车）> ');
    const line = await nextLine();
    CONFIG.passcode = isNoValue(line) ? '' : String(line).trim();
  }
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
async function main() {
  await setupConfig();
  const cookie = loadCookies(CONFIG.cookiesFile, { refresh: CONFIG.refreshCookies });

  console.log('== 夸克网盘分批转存 ==');

  const member = await api(cookie, '/1/clouddrive/member');
  const m = member.data || {};
  console.log(`登录: ${m.nick_name || m.member_type || 'ok'} | 会员: ${m.member_type || ''}`);

  if (CONFIG.destMode) {
    const d = await api(cookie, '/1/clouddrive/share/sharepage/dir', { query: { aver: '1' } });
    const dir = (d.data && d.data.dir) || {};
    console.log(`默认保存目录: ${dir.file_name || '(根目录)'}  fid=${dir.fid || '0'}`);
    console.log('把它填进 --to 即可存到该目录。');
    closeRl();
    return;
  }

  await resolveShare();
  const { stoken, title } = await getStoken(cookie);
  console.log(`分享: ${title || CONFIG.pwd} | 目录: ${CONFIG.target} | 每批: ${CONFIG.batch} | 间隔: ${CONFIG.gap}ms`);
  if (CONFIG.dryRun) console.log('提示: --dry-run 模式，只列出分批不转存。');

  const all = await listChildren(cookie, stoken, CONFIG.target);
  const dirs = all.filter((x) => x.dir).length;
  console.log(`共 ${all.length} 个子项（文件夹 ${dirs}，文件 ${all.length - dirs}）`);

  const done = loadState();
  const pending = all.filter((it) => !done.has(it.fid));
  const skipped = all.length - pending.length;
  if (skipped) console.log(`跳过已完成 ${skipped} 项（状态: ${CONFIG.stateFile}）`);

  const batches = [];
  for (let i = 0; i < pending.length; i += CONFIG.batch) batches.push(pending.slice(i, i + CONFIG.batch));
  if (batches.length === 0) {
    console.log('全部已完成，无需转存。');
    closeRl();
    return;
  }
  console.log(`\n待转存 ${pending.length} 项，分 ${batches.length} 批:\n` +
    batches.map((b, i) => `  ${i + 1}. ` + b.map((x) => `${x.dir ? '[夹]' : '[文]'}${x.name}`).join('、')).join('\n') + '\n');

  if (CONFIG.dryRun) {
    console.log('DRY_RUN：未转存。确认无误后去掉 --dry-run 再跑。');
    closeRl();
    return;
  }

  const results = [];
  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i];
    const tag = `[${i + 1}/${batches.length}]`;
    const label = batch.map((b) => b.name).join('、');
    let result = null;
    for (let attempt = 1; attempt <= 3 && !(result && result.ok); attempt++) {
      try {
        const r = await saveBatch(cookie, stoken, batch);
        if (r.ok) {
          batch.forEach((b) => done.add(b.fid));
          saveState(done);
          result = { ok: true, sum: r.sum, names: label };
          log(tag, `成功${r.sum != null ? `（含 ${r.sum} 个文件）` : ''} ${label}`);
        } else {
          result = { ok: false, names: label, error: `任务状态 ${r.status}` };
          log(tag, `状态异常（第 ${attempt} 次）: ${r.status} ${r.raw || ''}`);
        }
      } catch (e) {
        result = { ok: false, names: label, error: e.message };
        log(tag, `失败（第 ${attempt} 次）: ${e.message}`);
      }
      if (!(result && result.ok) && attempt < 3) await sleep(CONFIG.gap * attempt);
    }
    results.push(result);
    if (!result.ok) {
      console.error(`\n${tag} 连续失败，停止。已完成的已写入 ${CONFIG.stateFile}，重跑会自动跳过。`);
      break;
    }
    if (i < batches.length - 1) await sleep(CONFIG.gap);
  }

  const ok = results.filter((r) => r && r.ok).length;
  const fail = results.filter((r) => r && !r.ok).length;
  console.log('\n\n================ 批量完成 ================');
  console.log(`成功 ${ok} 批，失败 ${fail} 批`);
  // 转存落在 --to 指定的目录里。下载脚本读同一份缓存，不把 cookie 内容传到命令行上。
  if (CONFIG.download && ok > 0 && !CONFIG.dryRun) {
    const dl = path.join(__dirname, 'quark-download.js');
    const dlArgs = [dl, '--dir', CONFIG.to];
    if (CONFIG.cookiesFile) dlArgs.push('--cookies', CONFIG.cookiesFile);
    console.log(`\n交给下载脚本，从目录 ${CONFIG.to} 开始选文件。`);
    closeRl();
    const child = spawn(process.execPath, dlArgs, { stdio: 'inherit' });
    child.on('exit', (code) => process.exit(code || 0));
    return;
  }
  for (const r of results) {
    if (r && r.ok) console.log(`  ✔ ${r.names}${r.sum != null ? `（${r.sum} 个文件）` : ''}`);
    else if (r) console.log(`  ✘ ${r.names}${r.error ? ` (${r.error})` : ''}`);
  }
  console.log('==========================================');
  closeRl();
}

main().then(() => {
  closeRl();
  setTimeout(() => process.exit(0), 50);
}).catch((e) => {
  console.error('\n[失败] ' + e.message);
  closeRl();
  setTimeout(() => process.exit(1), 50);
});
