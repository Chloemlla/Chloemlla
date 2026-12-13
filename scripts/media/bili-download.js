#!/usr/bin/env node
/**
 * B 站批量下载（yt-dlp 封装）
 *
 * 批量下载 B 站视频/合集：
 *   - 交互式输入下载列表（链接 / BV 号，每行一个，空行结束；也可给 .txt 列表文件）
 *     粘贴容忍：带「1. / 2、/ - / •」编号、一行多个链接、夹着标题或提示符（如「下载项 >」）
 *     的整段文本都能直接识别，非链接的碎片会被忽略（末尾会报一句“已忽略 N 个片段”）
 *   - 并发 worker 池（默认 3 路并行，先干完手头的再领下一项）
 *   - 默认只下载音频（--extract-audio，默认 m4a：源流本就是 AAC，m4a 只重封装不重编码）
 *   - 合集(space lists/分P) 按「合集名\序号-标题」建目录，单视频直接「标题」
 *
 * 用法：
 *   node bili-download.js                           # 交互输入下载项
 *   node bili-download.js BV15Y4y1q7HR [URL...]     # 直接传下载项
 *   node bili-download.js --video                   # 下视频(合并 mp4)而非音频
 *   node bili-download.js --parallel 5              # 并行数(上限 8)
 *   node bili-download.js --audio-format mp3        # 音频格式(默认 m4a；mp3 会让 ffmpeg 整条重编码，体积翻倍)
 *   node bili-download.js --simulate                # 只抓元数据不下载(每项前 3 集)
 *   node bili-download.js --transcribe              # 每个音频下载完成即送 transcribe.js 转写
 *   node bili-download.js --ask                     # 把下面这些配置逐项问一遍（回车接受默认值）
 *   断点续传：完成进度写 .bili-download.json，重跑自动跳过已完成/已落盘的项
 *   状态记录缺失时（删过状态文件、换了机器、把文件手工整理进了子目录）会再按文件名查一次重：
 *   全目录扫出媒体文件标题，拿投稿标题比，同一标题已有文件就不再下载（并补回状态记录）；
 *   要关掉这个查重：--no-dedupe（或 BILI_DEDUPE=0）
 *   收尾时打印失败项与失败链接，并写进「下载目录/.bili-failed.txt」（脚本自己能吃 .txt 列表，
 *   下次直接 node bili-download.js 那个文件 就只会重跑失败的这几项）；有失败时退出码为 1
 *   COOKIES_FILE 给 Netscape 文本或浏览器导出的 JSON 都行，JSON 会自动转换；填 - 表示不用 cookies
 *
 * 配置项（每项都支持 CLI 参数 / 环境变量 / 交互提问三条通道，优先级同左）：
 *   --yt-dlp            YT_DLP                 yt-dlp 可执行文件
 *   --cookies           COOKIES_FILE           cookies 文件
 *   --douyin-cookies    DOUYIN_COOKIES         抖音 cookies 文件（选填）
 *   --download-dir      DOWNLOAD_DIR           下载目录
 *   --parallel          PARALLEL               下载并发数(1-8)
 *   --audio-format      AUDIO_FORMAT           音频格式(默认 m4a)
 *   --state             BILI_STATE             断点续传状态文件
 *   --transcribe        TRANSCRIBE=1           下载完成即联动转写（--no-transcribe 关掉）
 *   --transcribe-js     TRANSCRIBE_JS          转写脚本路径
 *   --transcribe-concurrency  TRANSCRIBE_CONCURRENCY  转写并发数
 *   --transcribe-force  TRANSCRIBE_FORCE=1     已有 .txt 也重新转写
 *   --verbose           VERBOSE=1              打印完整命令行（--quiet 关掉）
 *
 *   交互终端下，哪项没显式给、且默认值在本机不可用（yt-dlp 找不到 / cookies 文件不存在 /
 *   盘符不存在），就逐项问你一次；非交互终端（管道、定时任务）下改成报错并说明该传什么。
 *   要显式关掉提问：--no-ask，或 BILI_ASK=0 / BILI_NONINTERACTIVE=1。
 *
 *   另一种自发的提问：yt-dlp 报「Fresh cookies (not necessarily logged in) are needed」
 *   （目前见得多的是抖音），当场问你要该站点的 cookies 文件，拿到后换 cookies 重试一次，
 *   同一站点只问一次，本次运行剩下的同类下载直接复用；已经配好的站点（DOUYIN_COOKIES）
 *   第一次就用对，不会先拿 B 站 cookies 白跑一遍。
 *
 *   合集探测（--flat-playlist）只对 B 站链接做：别的站点探测必然失败，白烧一次进程启动，
 *   还会把 extractor 的 ERROR 刷到输入阶段。
 */
'use strict';

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');

// ---------------------------------------------------------------------------
// 配置：CLI 参数 > 环境变量 > 默认值；交互终端下缺哪项就逐项问哪项
// ---------------------------------------------------------------------------
const args = process.argv.slice(2);

// 声明式配置表：一处定义，CLI 解析、环境变量、交互提问、校验全都跟着走。
// kind 只用来判断"这个值在这台机器上能不能用"（exe 查 PATH、file 查存在、dir 查盘符），
// 不填 kind 的（并发数/格式/开关）默认值永远可用，所以交互模式下不会被问。
const SETTINGS = [
  { key: 'ytDlp', type: 'string', env: 'YT_DLP', flags: ['--yt-dlp'], kind: 'exe',
    label: 'yt-dlp 可执行文件', hint: '完整路径，或 PATH 里的命令名',
    def: 'yt-dlp' },
  { key: 'cookiesFile', type: 'string', env: 'COOKIES_FILE', flags: ['--cookies'], kind: 'file',
    label: 'cookies 文件', hint: 'Netscape 文本或浏览器导出的 JSON（自动转换）；填 - 表示不用 cookies',
    def: '' },
  { key: 'douyinCookies', type: 'string', env: 'DOUYIN_COOKIES', flags: ['--douyin-cookies'], kind: 'file',
    site: 'douyin', optional: true,
    label: '抖音 cookies 文件', hint: 'Netscape 文本或浏览器导出的 JSON；只在 yt-dlp 报「Fresh cookies … are needed」时用得着',
    def: '' },
  { key: 'downloadDir', type: 'string', env: 'DOWNLOAD_DIR', flags: ['--download-dir'], kind: 'dir',
    label: '下载目录', hint: '不存在会自动创建', def: path.join(os.homedir(), 'Downloads', 'bilibili') },
  { key: 'concurrency', type: 'int', env: 'PARALLEL', flags: ['--parallel'], min: 1, max: 8,
    label: '下载并发数', hint: '1-8', def: 3 },
  { key: 'audioFormat', type: 'string', env: 'AUDIO_FORMAT', flags: ['--audio-format'],
    label: '音频格式', hint: 'm4a 只重封装；mp3 会让 ffmpeg 整条重编码、体积翻倍', def: 'm4a' },
  { key: 'stateFile', type: 'string', env: 'BILI_STATE', flags: ['--state'],
    label: '断点续传状态文件', hint: '记录已完成项，重跑自动跳过',
    defFn: (c) => path.join(c.downloadDir, '.bili-download.json') },
  { key: 'transcribe', type: 'bool', env: 'TRANSCRIBE', flags: ['--transcribe'], offFlag: '--no-transcribe',
    label: '下载完成即联动转写', hint: 'y/n', def: false },
  { key: 'transcribeScript', type: 'string', env: 'TRANSCRIBE_JS', flags: ['--transcribe-js'], kind: 'file',
    label: '转写脚本', hint: '联动转写调用的 transcribe.js',
    when: (c) => c.transcribe, // 没开联动转写就别管它在不在，更别拦着不让跑
    defFn: () => path.join(__dirname, '..', 'vivo-rev', 'transcribe.js') },
  { key: 'transcribeConcurrency', type: 'int', env: 'TRANSCRIBE_CONCURRENCY', flags: ['--transcribe-concurrency'], min: 1, max: 16,
    label: '转写并发数', hint: '1-16', def: 2 },
  { key: 'transcribeForce', type: 'bool', env: 'TRANSCRIBE_FORCE', flags: ['--transcribe-force'], offFlag: '--no-transcribe-force',
    label: '强制重新转写', hint: '已有 .txt 也重跑，y/n', def: false },
  { key: 'dedupe', type: 'bool', env: 'BILI_DEDUPE', flags: ['--dedupe'], offFlag: '--no-dedupe',
    label: '按文件名去重', hint: '状态记录缺失时，盘上已有同名文件就不下（y/n）', def: true },
  { key: 'verbose', type: 'bool', env: 'VERBOSE', flags: ['--verbose'], offFlag: '--quiet',
    label: '打印完整命令行', hint: 'y/n', def: false },
];

// 取值型选项要把它和它的值从「下载项」里排除掉（否则 --parallel 3 会把 3 当下载项）；
// 布尔 flag 不吃下一格，所以不参与
const VALUE_OPTS = new Set(SETTINGS.filter((s) => s.type !== 'bool').flatMap((s) => s.flags));
const consumed = new Set();
args.forEach((a, i) => { if (VALUE_OPTS.has(a)) { consumed.add(i); consumed.add(i + 1); } });
const positionals = args.filter((a, i) => !consumed.has(i) && !a.startsWith('-'));

const hasFlag = (name) => args.includes(name);
const BOOL_TRUE = new Set(['1', 'true', 'yes', 'on', 'y']);
const BOOL_FALSE = new Set(['0', 'false', 'no', 'off', 'n']);

// cookies 允许显式关掉（下公开视频不需要），空串/ - / none 都算"不用"
const isNoValue = (v) => v === undefined || v === null || /^(|-|none|null|no)$/i.test(String(v).trim());

function toBool(v, fallback) {
  const s = String(v).trim().toLowerCase();
  if (BOOL_TRUE.has(s)) return true;
  if (BOOL_FALSE.has(s)) return false;
  return fallback;
}

// 不带路径分隔符的值当成命令名，去 PATH 里找
function exeUsable(v) {
  if (/[\\/]/.test(v)) return fs.existsSync(v);
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  return (process.env.PATH || '').split(path.delimiter).some((dir) => dir &&
    exts.some((e) => { try { return fs.existsSync(path.join(dir, v + e)); } catch (e2) { return false; } }));
}

// stateFile / transcribeScript 的默认值依赖别项，用 defFn 延迟算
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
  if (s.optional) return false; // 选填项（如抖音 cookies）等真用到再问，别一上来就拦人
  if (requestedValue(s) !== undefined) return false;
  const v = defaultOf(s, CONFIG);
  if (isNoValue(v)) return false; // 显式留空/填 - 是「就是不用它」，不是「不可用」
  if (s.kind === 'exe') return !exeUsable(v);
  if (s.kind === 'file') return !fs.existsSync(v);
  if (s.kind === 'dir') { const root = path.parse(v).root; return !!root && !fs.existsSync(root); }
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
  if (s.kind === 'exe' && !exeUsable(v)) return `找不到 ${v}（填完整路径，或 PATH 里的命令名）`;
  if (s.kind === 'file' && !fs.existsSync(v)) return `文件不存在: ${v}`;
  return null;
}

const CONFIG = {
  videoMode: args.includes('--video'),
  simulate: args.includes('--simulate'),
};

// 提问必须能硬关掉：定时任务/CI 里 stdin 不是终端，但 stdout 可能被重定向，
// readline 一旦等 stdin 就挂死（服务器上踩过这个），所以留一个显式开关兜底
const ASK_DISABLED = hasFlag('--no-ask') || process.env.BILI_ASK === '0' || process.env.BILI_NONINTERACTIVE === '1';
const canAsk = () => !ASK_DISABLED && process.stdin.isTTY && process.stdout.isTTY;

// 提问与「输入下载项」共用同一个 readline，而且统一走下面这条取行队列。
// 不用 rl.question：它只挂一次性监听，粘贴/管道一次性涌进来的行会在监听挂上之前被丢掉，
// 而 stdin 一结束进程就直接静默退出（连报错都没有）；先把行收进队列就不会丢。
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
  getRl(); // 也可能下载到一半才第一次要输入（抖音缺 cookies），这时才建 readline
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
        if (raw === '') return resolve(s.optional && !usable ? null : coerce(s, def));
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
          ? '--ask 需要交互终端，但提问已被 --no-ask / BILI_ASK=0 / BILI_NONINTERACTIVE=1 关掉。'
          : '--ask 需要交互终端（stdin/stdout 都要是终端），当前是管道或重定向。');
        process.exit(1);
      }
      // 没要 --ask 又没法问：必需的项报错说清该传什么，其余只提示一句
      const why = ASK_DISABLED
        ? '提问已被 --no-ask / BILI_ASK=0 / BILI_NONINTERACTIVE=1 关掉'
        : '当前不是交互终端（无法逐项询问）';
      const blocked = todo.filter((s) => s.kind === 'exe' || s.kind === 'file');
      if (blocked.length > 0) {
        console.error(`以下配置在这台机器上不可用，且${why}：`);
        for (const s of blocked) {
          console.error(`  ${s.label}: ${defaultOf(s, CONFIG)}`);
          console.error(`    用 ${s.flags[0]} <值> 或环境变量 ${s.env} 指定` +
            (s.key === 'cookiesFile' ? `；不用 cookies 就传 ${s.flags[0]} -` : ''));
        }
        process.exit(1);
      }
      for (const s of todo) console.error(`提示: ${s.label} 当前值可能不可用（${defaultOf(s, CONFIG)}），可用 ${s.env} 覆盖`);
    } else {
      getRl(); // 先把 readline 建起来，提问和后面的下载项输入共用它
      console.log(askAll
        ? '\n== 逐项配置（直接回车接受方括号里的值）=='
        : `\n== 有 ${todo.length} 项配置缺失或在本机不可用，逐项确认（直接回车接受方括号里的值）==`);
      for (const s of todo) {
        // when 在这里现算：--ask 一路问下去时，刚答的「联动转写=y」能立刻把下一项带出来
        if (s.when && !s.when(CONFIG)) continue;
        CONFIG[s.key] = await askOne(s);
      }
      console.log('');
    }
  }

  // cookies 文件：显式填 - 表示不用；其余交给转换器（Netscape 原样透传、JSON 转换）
  for (const s of SETTINGS) {
    if (s.kind !== 'file' || s.type !== 'string') continue;
    CONFIG[s.key] = isNoValue(CONFIG[s.key]) ? null : resolveCookiesFile(CONFIG[s.key]);
  }
}

// 带标签日志：并发时给每路输出加 [i/N] 前缀，避免串行错乱
function log(tag, ...out) {
  console.log(...(tag ? [tag, ...out] : out));
}

// yt-dlp 经管道输出的字节用的是系统 ANSI 代码页（中文系统=GBK/936），
// 不按它解码就会中文乱码（chcp 65001 只改控制台代码页，改不了这个）。
function ansiEncoding() {
  try {
    const out = execFileSync('reg', ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'ACP'], { encoding: 'utf8' });
    const m = out.match(/ACP\s+REG_SZ\s+(\d+)/);
    const map = { '936': 'gbk', '950': 'big5', '932': 'shift_jis', '949': 'euc-kr', '1252': 'windows-1252' };
    if (m && map[m[1]]) return map[m[1]];
  } catch (e) { /* 取不到就按 UTF-8 */ }
  return 'utf-8';
}
const YTDLP_ENCODING = ansiEncoding();

// ---------------------------------------------------------------------------
// cookiesFile：Netscape 文本直接透传，浏览器导出的 JSON 先转成 Netscape
// ---------------------------------------------------------------------------
// 认三种形态：浏览器扩展（Cookie-Editor / EditThisCookie）的 cookies 数组、
// Playwright/Puppeteer 的 { cookies: [...] } storageState、yt-dlp 自己写的文本。
const NETSCAPE_HEADER = '# Netscape HTTP Cookie File';

function netscapeLinesFromJson(list) {
  const rows = [];
  let skipped = 0;
  for (const c of list) {
    const domain = String(c.domain || '');
    const path0 = String(c.path || '/');
    const value = c.value === undefined || c.value === null ? '' : String(c.value);
    // 七列以制表符分隔，字段里混进制表符/换行会把整行读歪，宁可不收
    if (!c.name || !domain || /[\t\r\n]/.test(c.name + value + domain + path0)) { skipped++; continue; }
    const hostOnly = c.hostOnly !== undefined ? !!c.hostOnly : !domain.startsWith('.');
    const dom = hostOnly ? domain.replace(/^\./, '') : '.' + domain.replace(/^\./, '');
    let exp = 0;
    const expires = c.expirationDate !== undefined ? c.expirationDate : c.expires;
    if (c.session !== true && typeof expires === 'number' && isFinite(expires) && expires > 0) {
      exp = Math.floor(expires > 1e12 ? expires / 1000 : expires); // Playwright 的 expires 可能是毫秒
    }
    rows.push([(c.httpOnly ? '#HttpOnly_' : '') + dom, hostOnly ? 'FALSE' : 'TRUE', path0,
      c.secure ? 'TRUE' : 'FALSE', exp, c.name, value]);
  }
  rows.sort((a, b) => {
    const ka = a[0] + '\t' + a[5];
    const kb = b[0] + '\t' + b[5];
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  return { lines: rows.map((r) => r.join('\t')), skipped };
}

// 是 JSON 就转换成同目录的 <原名>.netscape.txt（源文件更新时才重转），其余原样返回
function resolveCookiesFile(file) {
  if (!file) return file;
  let text;
  try {
    text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  } catch (e) {
    log(null, `cookies 文件读不到（${e.message}），按原样交给 yt-dlp`);
    return file;
  }
  const head = text.trimStart()[0];
  if (head !== '[' && head !== '{') return file; // 已经是 Netscape 文本

  const out = path.join(path.dirname(file), path.basename(file, path.extname(file)) + '.netscape.txt');
  try {
    if (fs.existsSync(out) && fs.statSync(out).mtimeMs >= fs.statSync(file).mtimeMs) {
      log(null, `cookies: 复用已转换的 ${path.basename(out)}`);
      return out;
    }
    const parsed = JSON.parse(text);
    const list = Array.isArray(parsed) ? parsed : parsed.cookies;
    if (!Array.isArray(list)) throw new Error('JSON 里找不到 cookies 数组');
    const { lines, skipped } = netscapeLinesFromJson(list);
    if (lines.length === 0) throw new Error('没有可用的 cookie');
    // 注释行保持 ASCII：yt-dlp 按 utf-8 读，但 Python 标准 cookiejar 之类会用系统 locale
    // (中文 Windows 上是 GBK) 打开，中文注释会让它直接解码失败
    fs.writeFileSync(out, [NETSCAPE_HEADER, `# Converted from ${path.basename(file)}.  Do not edit.`, '',
      ...lines].join('\r\n') + '\r\n', 'utf8');
    log(null, `cookies: ${path.basename(file)} → ${path.basename(out)}（${lines.length} 条${skipped ? `，跳过 ${skipped} 条` : ''}）`);
    return out;
  } catch (e) {
    log(null, `cookies JSON 转换失败（${e.message}），按原样交给 yt-dlp`);
    return file;
  }
}

// cookies 可以关掉（公开视频不需要），关掉时干脆不给 yt-dlp 传 --cookies；
// file 参数用于「某个站点单独换一份 cookies」（如抖音报缺 cookie 时临时补一份）
const cookieArgs = (file) => {
  const f = file === undefined ? CONFIG.cookiesFile : file;
  return f ? ['--cookies', f] : [];
};

// ---------------------------------------------------------------------------
// 断点续传：完成进度存 JSON，重跑直接跳过，不靠 yt-dlp 逐个试
// ---------------------------------------------------------------------------
let STATE_FILE = null; // setupConfig 里按 CONFIG.stateFile 赋

function loadState() {
  try {
    const obj = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (obj && obj.completed && typeof obj.completed === 'object') return obj;
  } catch (e) { /* 无状态文件 */ }
  return { version: 1, completed: {} };
}

let state = { version: 1, completed: {} }; // main 里 setupConfig 之后才 loadState

function saveState() {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
  } catch (e) {
    console.error(`状态文件写入失败: ${e.message}`);
  }
}

// 落盘文件的扩展名：音频各种格式 + 视频容器（转写产物 .txt 不算，否则会认成"已下载"）
const AUDIO_EXT = new Set(['.mp3', '.m4a', '.flac', '.aac', '.opus', '.wav', '.ogg']);
const VIDEO_EXT = new Set(['.mp4', '.webm', '.mkv']);
const MEDIA_RE = /\.(mp3|m4a|mp4|webm|mkv|flac|aac|opus|wav|ogg)$/i;

// "算已下载"的扩展名要跟着模式走：要音频时盘上只有 .mp4 不算数，要视频时只有 .m4a 也不算数
const wantedExts = () => (CONFIG.videoMode ? VIDEO_EXT : AUDIO_EXT);

// 「序号-」前缀（yt-dlp 给合集/分P加的 01-、02-）。只认 1-3 位数：2026-09-19 这种
// 标题开头的日期不能被当成序号
const NUM_PREFIX_RE = /^\s*(\d{1,3})\s*[-_.、·]\s*/;

// 文件名 → 可比较的"标题键"。yt-dlp 落盘时会把投稿标题里的 / : ? 之类换成全角，
// 用户也可能把文件拖进自己分类的子目录。所以一律把扩展名、序号、[BVxxx] 和所有
// 非字母数字的字符全扔掉，只留字母数字再小写比。
function normTitle(s) {
  return String(s || '')
    .replace(/\.[^./\\]+$/, '')                    // 扩展名
    .replace(NUM_PREFIX_RE, '')                     // 合集目录里的「01-」序号
    .replace(/[\[【][Bb][Vv][0-9A-Za-z_]+[\]】]/g, '') // 标题里带的 [BV1xx_p3]
    .replace(/[^\p{L}\p{N}]+/gu, '')                // 被改写过的符号、空格全部忽略
    .toLowerCase();
}

// normTitle → [{ file, prefix }]。全盘（含子目录）扫一遍建出来，供「记录缺失时按文件名查重」用
let diskTitleIndex = new Map();
let diskFileCount = 0;

// 按标题查盘上已下载的同名文件：只认当前模式对应的扩展名，
// 带序号的文件还要求序号对得上（同一合集里「25-浪漫」「26-浪漫」不能互相顶替）
function diskHit(title, playlistIndex) {
  const key = normTitle(title);
  if (!key) return null;
  const list = diskTitleIndex.get(key);
  if (!list) return null;
  const want = wantedExts();
  const cands = list.filter((c) => want.has(path.extname(c.file).toLowerCase()));
  if (cands.length === 0) return null;
  const idx = playlistIndex === null || playlistIndex === undefined ? null : playlistIndex;
  if (idx !== null) {
    const exact = cands.find((c) => c.prefix === idx);
    if (exact) return exact.file;
  }
  // 没有序号的文件（单集样式/手工搬出来的）才算通配命中
  const plain = cands.find((c) => c.prefix === null);
  return plain ? plain.file : null;
}

// 走一遍下载目录：既用 [BVxxx] 文件名回填状态，也建标题索引
function seedFromDisk() {
  let count = 0;
  let files = 0;
  const index = new Map();
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!MEDIA_RE.test(entry.name)) continue;
      const m = entry.name.match(/\[(BV[0-9A-Za-z]+(?:_p\d+)?)\]/);
      if (m && !state.completed[m[1]]) {
        state.completed[m[1]] = { saved: full, ts: Date.now() };
        count++;
      }
      // 0 字节残留（上次中断留下的空文件）不算数，否则会把它当成"已下载"
      try { if (fs.statSync(full).size === 0) continue; } catch (e) { continue; }
      const key = normTitle(entry.name);
      if (!key) continue;
      const m2 = entry.name.replace(/\.[^./\\]+$/, '').match(NUM_PREFIX_RE);
      if (!index.has(key)) index.set(key, []);
      index.get(key).push({ file: full, prefix: m2 ? parseInt(m2[1], 10) : null });
      files++;
    }
  };
  if (fs.existsSync(CONFIG.downloadDir)) walk(CONFIG.downloadDir);
  if (count) saveState();
  diskTitleIndex = index;
  diskFileCount = files;
  return count;
}

// 查重只是省一次下载：抓不到标题就放行，单条超时就杀掉，绝不让整批卡在查重上
const TITLE_TIMEOUT_MS = 45 * 1000;
// 整段查重的总预算：站点慢/被墙时最多耗这么久，剩下的项直接进下载
const DEDUPE_BUDGET_MS = 3 * 60 * 1000;

// 问 yt-dlp 要某一项的真实标题（只抓元数据，不下载），查重时用来对文件名。
// 不用 flat-playlist 里那个标题当准：合集页给的是短标题（有时还没带栏目前缀），
// 跟落盘文件名对不上；这里拿到的才是写进文件名的那一个
function fetchItemTitle(item) {
  return new Promise((resolve) => {
    const a = [...cookieArgs(presetCookiesFor(item)), '--simulate', '--no-warnings',
      '--socket-timeout', '20', '--print', '%(title)s'];
    if (item.playlistIndex) a.push('--playlist-items', String(item.playlistIndex));
    a.push(item.url);
    const proc = spawn(CONFIG.ytDlp, a, { stdio: ['ignore', 'pipe', 'pipe'] });
    activeProcs.add(proc);
    const dec = new TextDecoder(YTDLP_ENCODING);
    let out = '';
    let settled = false;
    let timer = null;
    proc.stdout.on('data', (d) => { out += dec.decode(d, { stream: true }); });
    proc.stderr.on('data', () => { /* 取不到标题就当查重没命中，交给正常下载流程 */ });
    const done = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      activeProcs.delete(proc);
      out += dec.decode();
      // 只取"恰好一行标题"的情况：万一这个 URL 其实是个多集/多分P，--print 会吐好几行，
      // 拿最后一行去猜就可能误判成"已在盘上"而漏下，宁可不查这个重
      const lines = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      resolve(lines.length === 1 ? lines[0] : null);
    };
    // 站点抓不到元数据（要登录、被墙、站点本身慢）时不能无限等，否则整批看着就像卡死
    timer = setTimeout(() => {
      if (settled) return;
      log(null, `\n  查标题超时 ${TITLE_TIMEOUT_MS / 1000}s，不查这个重了，直接下: ${itemLabel(item)}`);
      try { proc.kill(); } catch (e) { /* 已经退了 */ }
      done();
    }, TITLE_TIMEOUT_MS);
    proc.on('error', done);
    proc.on('close', done);
  });
}

// 状态文件里没有记录的项，再按文件名查一次重：盘上已有同名媒体文件就不下了。
// 命中项直接记进状态（saved = 已有文件），下次连查重都不用跑。
async function dedupeByTitle(pending) {
  if (diskTitleIndex.size === 0 || pending.length === 0) return pending;
  console.log(`\n按文件名查重（本地已有 ${diskFileCount} 个媒体文件）...`);
  const hits = new Map(); // pending 下标 → 已有文件
  let next = 0;
  let checked = 0;
  let budgetOut = false;
  const deadline = Date.now() + DEDUPE_BUDGET_MS;
  const tty = process.stdout.isTTY;
  const limit = Math.min(CONFIG.concurrency, pending.length);
  await Promise.all(Array.from({ length: limit }, async () => {
    for (;;) {
      const i = next++;
      if (i >= pending.length) break;
      // 超预算就别再查了：慢站点每个都要等一轮超时，比直接下还浪费时间
      if (Date.now() > deadline) { budgetOut = true; break; }
      const it = pending[i];
      // flat-playlist 的标题命中就先省一次进程；命不中再去问真实标题
      const hit = (it.title && diskHit(it.title, it.playlistIndex)) ||
        diskHit(await fetchItemTitle(it), it.playlistIndex);
      if (hit) hits.set(i, hit);
      // 查重要跑一遍元数据，慢站点会让这段看起来像卡住，所以给个进度
      checked++;
      if (tty) process.stdout.write(`\r  查重 ${checked}/${pending.length} ...`);
    }
  }));
  if (tty) process.stdout.write('\r' + ' '.repeat(30) + '\r');
  if (budgetOut) console.log(`查重超过 ${DEDUPE_BUDGET_MS / 60000} 分钟，剩下的项不再查重，直接下载（站点慢时可加 --no-dedupe）`);
  if (hits.size === 0) return pending;
  const remaining = [];
  for (let i = 0; i < pending.length; i++) {
    const hit = hits.get(i);
    if (!hit) { remaining.push(pending[i]); continue; }
    const it = pending[i];
    // 记成已完成，但标一下来源，免得以后看状态文件不知道为什么没有下载记录
    state.completed[it.bvId] = { saved: hit, ts: Date.now(), dedupe: 'filename' };
    log(null, `  = 已在盘上，跳过: ${itemLabel(it)}`);
    log(null, `    ${hit}`);
  }
  saveState();
  console.log(`按文件名去重 ${hits.size} 项（状态里没记录，但盘上已有同名文件）`);
  return remaining;
}

// ---------------------------------------------------------------------------
// 输入解析：链接 / BV 号 / .txt 列表文件，自动去重
// ---------------------------------------------------------------------------
// 把 Windows 拖拽产生的带引号、空格分隔的多路径串拆成单个
function tokenize(line) {
  const out = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && /\s/.test(line[i])) i++;
    if (i >= line.length) break;
    let tok = '';
    if (line[i] === '"' || line[i] === "'") {
      const q = line[i++];
      while (i < line.length && line[i] !== q) tok += line[i++];
      if (i < line.length) i++; // 跳过闭合引号
    } else {
      while (i < line.length && !/\s/.test(line[i])) tok += line[i++];
    }
    out.push(tok);
  }
  return out;
}

// 裸 BV 号 → 完整视频 URL
function normalize(s) {
  return /^BV[0-9A-Za-z]{8,}$/.test(s) ? `https://www.bilibili.com/video/${s}` : s;
}

// 只有 B 站才有"合集/收藏夹/多分P"要展开（b23.tv 是它的短链，会 302 过去）
const isBiliUrl = (u) =>
  /^https?:\/\/([^/]*\.)?(bilibili\.com|b23\.tv)\//i.test(u) || /^BV[0-9A-Za-z]{8,}$/.test(u);

// 从任意 B 站 URL 里取出 BV 号（状态记录的键）
function bvIdOf(url) {
  const m = url.match(/BV[0-9A-Za-z]+/);
  return m ? m[0] : url;
}

// 合集链接 → 逐集 { index, url, title }（flat-playlist 只抓页面，快）
function expandPlaylist(url) {
  try {
    const out = execFileSync(CONFIG.ytDlp, [
      ...cookieArgs(),
      '--flat-playlist', '--no-warnings',
      '--print', '%(playlist_index)s\t%(url)s\t%(title)s',
      url,
    ], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    const pairs = [];
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^(\d+)\t(\S+)\t(.*)$/);
      if (m) pairs.push({ index: parseInt(m[1], 10), url: m[2], title: m[3].trim() });
    }
    if (pairs.length) return pairs;
  } catch (e) { /* 落入下方整体处理 */ }
  console.error(`  展开合集失败，按整集顺序处理: ${url}`);
  return [];
}

// 队列项的可读标签
const itemLabel = (item) => item.playlistIndex ? `${item.url} (第${item.playlistIndex}集)` : item.url;

// --- 粘贴容忍：编号、标题、提示符都当空气 ---
// 从一行任意脏文本里捞出所有链接。粘贴过来的面板文本常长这样：
//   "1. https://xxx 2. https://yyy"、"- https://zzz"、"下载项 > https://..."
// 所以不按空格切了丢给 yt-dlp，而是先把 http(s) 链接全部抠出来，剩下的才当裸项处理。
const URL_RE = /https?:\/\/[^\s<>"'`（）()【】「」\u2E80-\u9FFF\uFF00-\uFFEF]+/gi;
// 链接尾巴上粘的标点（中文标点也常有）不算链接的一部分
const URL_TAIL = /[.,;:!?。，；：！？、》」』】"'”’]+$/;
// 列表前缀："1. " "12、" "3)" "- " "• " "> " 之类
const LIST_MARKER = /^(?:[-*•·>]+|\d{1,3}\s*[.、)）:：])\s*/;

function urlsIn(text) {
  const out = [];
  for (const m of String(text || '').match(URL_RE) || []) {
    const u = m.replace(URL_TAIL, '');
    if (/^https?:\/\/[^/?#]+/i.test(u)) out.push(u);
  }
  return out;
}

// 解析输入 → 下载项列表（URL/BV 号/本地 .txt 列表文件；交互模式下逐行添加）
async function resolveItems() {
  const items = [];
  const seen = new Set();
  let ignored = 0;

  // 单个链接 → 下载项（B 站合集/多分P 先展开成逐集）
  const addUrl = (rawUrl) => {
    const u = normalize(String(rawUrl || '').trim());
    if (!/^https?:\/\//i.test(u)) { ignored++; return; }
    // 只有 B 站链接值得先 flat-playlist 探测一遍：非 B 站（抖音等）探测必然失败，
    // 白烧一次进程启动，还会把 extractor 的 ERROR 刷到输入阶段
    const pairs = isBiliUrl(u) ? expandPlaylist(u) : [];
    if (pairs.length) {
      // 所有分集共用一个 BV → 多分P视频，断点键按 BVxxx_pN 区分
      const multiPart = new Set(pairs.map((p) => bvIdOf(p.url))).size === 1;
      for (const p of pairs) {
        const key = `${u}#${p.index}`;
        if (!seen.has(key)) {
          seen.add(key);
          const bv = bvIdOf(p.url);
          items.push({ url: u, playlistIndex: p.index, bvId: multiPart ? `${bv}_p${p.index}` : bv, title: p.title || null });
        }
      }
    } else if (!seen.has(u)) {
      seen.add(u);
      items.push({ url: u, playlistIndex: null, bvId: bvIdOf(u) });
    }
  };

  // 没有链接的单个词元：BV 号、裸域名、本地列表文件，其余当垃圾忽略
  const addToken = (raw) => {
    const t = String(raw || '').replace(/^["']|[\"']$/g, '').replace(LIST_MARKER, '').trim();
    if (!t) return;
    if (fs.existsSync(t)) {
      for (const line of fs.readFileSync(t, 'utf8').split(/\r?\n/)) addLine(line);
      return;
    }
    if (/^BV[0-9A-Za-z]{8,}$/.test(t)) return addUrl(normalize(t));
    // www.bilibili.com/video/BVxxx 这种省了协议的也能认
    if (/^[\w-]+(\.[\w-]+)+(?::\d+)?(\/\S*)?$/.test(t)) return addUrl('https://' + t);
    ignored++;
  };

  // 一行任意文本：有链接就用链接（一行多个也全要），否则按词元拆
  const addLine = (raw) => {
    const t = String(raw === null || raw === undefined ? '' : raw).replace(/^["']|[\"']$/g, '').trim();
    if (!t) return;
    if (fs.existsSync(t)) { // 本地文件 → 每行一个下载项（行里也可以带编号，照样认）
      for (const line of fs.readFileSync(t, 'utf8').split(/\r?\n/)) addLine(line);
      return;
    }
    const urls = urlsIn(t);
    if (urls.length) { for (const u of urls) addUrl(u); return; }
    for (const tok of tokenize(t)) addToken(tok);
  };

  if (positionals.length > 0) {
    for (const a of positionals) addLine(a);
  } else {
    getRl(); // 与配置提问共用同一个 readline 和同一条取行队列
    console.log('输入要下载的链接 / BV 号（每行一个，空行结束；也可给 .txt 列表文件路径）');
    console.log('（粘贴带序号、一行多个链接的整段文本也能直接识别，非链接的碎片会被忽略）:');
    for (;;) {
      // 管道/重定向进来的行不打提示符，否则粘一大段时会被“下载项 > ”刷屏
      if (process.stdin.isTTY) process.stdout.write('下载项 > ');
      const line = await nextLine();
      if (line === null) break; // 输入结束（Ctrl+Z / 管道读完）
      if (!line.trim()) break;
      addLine(line);
    }
  }
  if (ignored) console.log(`（输入里有 ${ignored} 个片段既不是链接也不是 BV 号，已忽略）`);
  return items;
}

// ---------------------------------------------------------------------------
// yt-dlp 参数构造
// ---------------------------------------------------------------------------
function isPlaylistItem(item) {
  return /\/lists\/\d+/.test(item) || /type=season/.test(item) ||
    /collectiondetail/.test(item) || /medialist/.test(item) ||
    /favlist/.test(item) || /\bseries\b/.test(item) || /[?&]p=/.test(item);
}
const PLAYLIST_TEMPLATE = '%(playlist_title)s/%(playlist_index)02d-%(title)s.%(ext)s';
const SINGLE_TEMPLATE = '%(title)s.%(ext)s';

function buildArgs(item, cookieFile) {
  const a = [
    ...cookieArgs(cookieFile),
    '--concurrent-fragments', '4',
    '--newline',
    '--retries', '10',
    '--fragment-retries', '10',
  ];
  if (CONFIG.simulate) {
    a.push('--simulate', '--print', '%(playlist_index)02d. %(title)s [%(id)s]');
    if (!item.playlistIndex && isPlaylistItem(item.url)) a.push('--playlist-items', '1-3');
  } else {
    // 收藏夹保持平铺（与历史下载到根目录的文件一致），只有合集/分P才建「合集名/序号-标题」目录
    const useFolder = !/favlist/.test(item.url) && (item.playlistIndex || isPlaylistItem(item.url));
    a.push('--paths', CONFIG.downloadDir,
      '--output', useFolder ? PLAYLIST_TEMPLATE : SINGLE_TEMPLATE);
    // 多分P视频 yt-dlp 会把标题拼成「视频名 pNN 分P名」，剥掉重复的视频名前缀；
    // 只有多分P项(bvId 带 _pN)才需要，单视频/合集各集标题没这前缀，硬套只会每项刷一条
    // [MetadataParser] Did not find ... 警告
    if (/_p\d+$/.test(item.bvId)) {
      a.push('--replace-in-metadata', 'title', '^.+? p\\d+ ', '');
    }
    if (CONFIG.videoMode) {
      a.push('--merge-output-format', 'mp4');
    } else {
      a.push('--extract-audio', '--audio-format', CONFIG.audioFormat, '--audio-quality', '0');
    }
  }
  if (item.playlistIndex) a.push('--playlist-items', String(item.playlistIndex));
  a.push(item.url);
  return a;
}

// ---------------------------------------------------------------------------
// 单项下载
// ---------------------------------------------------------------------------
const activeProcs = new Set();
process.on('SIGINT', () => {
  log(null, '\n收到中断，正在终止下载任务...');
  for (const p of activeProcs) p.kill();
  process.exit(130);
});

// yt-dlp 缺 cookies 时的原话（抖音等站点）：Fresh cookies (not necessarily logged in) are needed.
const RE_NEED_COOKIES = /Fresh cookies\b[^\n]*needed/i;

function runYtDlp(item, tag, cookieFile) {
  return new Promise((resolve) => {
    const a = buildArgs(item, cookieFile);
    if (CONFIG.verbose) log(tag, 'CMD> ' + a.join(' '));
    log(tag, `${CONFIG.simulate ? '检查' : '下载'} > ${itemLabel(item)}`);
    const proc = spawn(CONFIG.ytDlp, a, { stdio: ['ignore', 'pipe', 'pipe'] });
    activeProcs.add(proc);
    // yt-dlp 管道字节按系统 ANSI 代码页解码（中文系统=GBK），否则中文全乱码
    const dec = new TextDecoder(YTDLP_ENCODING);
    const decErr = new TextDecoder(YTDLP_ENCODING);
    let buf = '';
    let bufErr = '';
    let saved = null;
    let needCookies = null; // 命中的站点名
    const drain = () => {
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        const m = line.match(/Destination: (.+)$/) ||
          line.match(/^\[download\] (.+\.\w+) has already been downloaded$/) ||
          line.match(/Not converting audio (.+); file is already in target format/);
        if (m) saved = m[1]; // 最后一个匹配即最终产物
        process.stdout.write(`${tag} ${line}\n`);
      }
    };
    // stderr 以前是直接 inherit 给控制台的；现在要扫错误内容，所以自己解码再转出去
    const drainErr = () => {
      let idx;
      while ((idx = bufErr.indexOf('\n')) !== -1) {
        const line = bufErr.slice(0, idx);
        bufErr = bufErr.slice(idx + 1);
        if (RE_NEED_COOKIES.test(line)) {
          const m = line.match(/\[([A-Za-z][\w.-]*)\]/);
          needCookies = m ? m[1].toLowerCase() : 'unknown';
        }
        process.stderr.write(`${tag} ${line}\n`);
      }
    };
    proc.stdout.on('data', (d) => {
      buf += dec.decode(d, { stream: true });
      drain();
    });
    proc.stderr.on('data', (d) => {
      bufErr += decErr.decode(d, { stream: true });
      drainErr();
    });
    proc.on('error', (err) => {
      activeProcs.delete(proc);
      resolve({ ok: false, item: itemLabel(item), error: err.message });
    });
    proc.on('close', (code) => {
      activeProcs.delete(proc);
      buf += dec.decode(); // 冲掉末尾未换行的残留
      drain();
      bufErr += decErr.decode();
      drainErr();
      if (code === 0 && !CONFIG.simulate) {
        state.completed[item.bvId] = { saved, ts: Date.now() };
        saveState();
      }
      resolve({ ok: code === 0, item: itemLabel(item), code, saved, needCookies });
    });
  });
}

// 每个站点单独补一份 cookies：并发时多个项同时撞上同一个站点，只问一次
const SITE_COOKIES = {}; // site -> 已确认可用的 cookies 文件
const sitePrompts = new Map(); // site -> 正在进行的提问
const siteSetting = (site) => SETTINGS.find((s) => s.site === site);

// 从 URL 认站点（键与 SETTINGS 里的 site 一致），用来在开跑前就挑对 cookies
const URL_SITES = [
  [/(^|\.)douyin\.com$/i, 'douyin'],
];

function siteOfUrl(url) {
  let host;
  try { host = new URL(url).hostname; } catch (e) { return null; }
  for (const [re, site] of URL_SITES) if (re.test(host)) return site;
  return null;
}

// 该站点若已配好 cookies 就直接用它：省掉"先拿 B 站 cookies 失败一次再重试"那次白跑的进程
function presetCookiesFor(item) {
  const site = siteOfUrl(item.url);
  if (!site) return undefined;
  const st = siteSetting(site);
  const f = st && CONFIG[st.key];
  return f && fs.existsSync(f) ? f : undefined;
}

function askForCookiesFile(site, used) {
  return new Promise((resolve) => {
    const st = siteSetting(site);
    log(null, `\n${site} 提示需要 cookies（Fresh cookies are needed）。`);
    if (used) console.error(`  刚用的这份没能通过：${used}`);
    if (!canAsk()) {
      console.error(st
        ? `  当前不是交互终端。用 ${st.flags[0]} <文件> 或环境变量 ${st.env} 指定后重跑（浏览器扩展导出的 JSON 也行）。`
        : '  当前不是交互终端。重跑时用 --cookies <文件> 指定该站点的 cookies（浏览器扩展导出的 JSON 也行）。');
      return resolve(null);
    }
    process.stdout.write(`  把 ${site} 的 cookies 文件路径贴进来（浏览器导出的 JSON 或 Netscape 文本，回车跳过）\n  > `);
    nextLine().then((line) => {
      if (line === null) { process.stdout.write('\n'); return resolve(null); }
      const v = line.trim().replace(/^["']|["']$/g, ''); // 拖拽进来的路径会带引号
      if (!v) return resolve(null);
      if (!fs.existsSync(v)) { console.error(`  文件不存在: ${v}`); return resolve(null); }
      const f = resolveCookiesFile(v);
      SITE_COOKIES[site] = f;
      if (st) CONFIG[st.key] = f; // 本次运行剩下的同站点项直接复用
      log(null, st ? `  已记住：--${st.flags[0].replace(/^--/, '')} ${f}（下次想免提问就写进命令行或 ${st.env}）` : `  已记住 ${f}`);
      resolve(f);
    });
  });
}

// 某站点的 cookies 被拒之后要一份能用的：本次运行已经问到的优先，否则问一次（同站点只问一次）
async function cookiesAfterFailure(site, used) {
  const known = SITE_COOKIES[site];
  if (known && known !== used) return known;
  if (!sitePrompts.has(site)) sitePrompts.set(site, askForCookiesFile(site, used));
  const f = await sitePrompts.get(site);
  return f && f !== used ? f : null; // 又给了同一份，重试也是白搭
}

async function downloadItem(item, tag) {
  // 已知要自带 cookies 的站点（抖音）第一次就用对，别等失败了再重来一遍
  const preset = presetCookiesFor(item);
  let r = await runYtDlp(item, tag, preset);
  // 站点说缺 cookies：可能是没配，也可能是配的那份过期了 —— 都要给一次换新/补上的机会
  if (!r.ok && r.needCookies) {
    const f = await cookiesAfterFailure(r.needCookies, preset);
    if (f) {
      log(tag, `改用 ${r.needCookies} 的 cookies 重试一次`);
      r = await runYtDlp(item, tag, f);
    }
  }
  return { ok: r.ok, item: r.item, url: item.url, playlistIndex: item.playlistIndex, code: r.code, saved: r.saved };
}

// ---------------------------------------------------------------------------
// 联动转写：下载完成即送 transcribe.js（--transcribe / TRANSCRIBE=1 开启）
// 下载与转写各用独立 worker 池，互不阻塞；转写子进程输出逐行加标签转发
// ---------------------------------------------------------------------------
const transcribeQueue = [];
const transcribeResults = [];
let transcribeRunning = 0;

// 子进程 stdout（Node 输出=UTF-8）逐行加标签转发到本进程 stdout
function pipePrefixed(stream, tag) {
  const dec = new TextDecoder('utf-8');
  let buf = '';
  const drain = () => {
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      if (line) process.stdout.write(`${tag} ${line}\n`);
    }
  };
  stream.on('data', (d) => { buf += dec.decode(d, { stream: true }); drain(); });
  stream.on('end', () => { buf += dec.decode(); drain(); if (buf) process.stdout.write(`${tag} ${buf}\n`); });
}

function enqueueTranscribe(result, tag) {
  if (!result.saved) return;
  const txt = result.saved.replace(/\.[^./\\]+$/, '') + '.txt';
  if (fs.existsSync(txt) && !CONFIG.transcribeForce) {
    log(`${tag}[转写]`, `跳过（转写已存在）: ${path.basename(txt)}`);
    return;
  }
  transcribeQueue.push({ file: result.saved, tag: `${tag}[转写]` });
  pumpTranscribe();
}

function pumpTranscribe() {
  while (transcribeRunning < CONFIG.transcribeConcurrency && transcribeQueue.length > 0) {
    const job = transcribeQueue.shift();
    transcribeRunning++;
    runTranscribe(job).finally(() => { transcribeRunning--; pumpTranscribe(); });
  }
}

function runTranscribe(job) {
  return new Promise((resolve) => {
    const { file, tag } = job;
    log(tag, `开始转写: ${path.basename(file)}`);
    const proc = spawn(process.execPath, [CONFIG.transcribeScript, file], { stdio: ['ignore', 'pipe', 'inherit'] });
    activeProcs.add(proc); // Ctrl+C 时一并终止
    pipePrefixed(proc.stdout, tag);
    proc.on('error', (err) => {
      activeProcs.delete(proc);
      transcribeResults.push({ ok: false, file, error: err.message });
      log(tag, `[转写失败] ${err.message}`);
      resolve();
    });
    proc.on('close', (code) => {
      activeProcs.delete(proc);
      const ok = code === 0;
      const txt = file.replace(/\.[^./\\]+$/, '') + '.txt';
      transcribeResults.push({ ok, file, txtPath: ok && fs.existsSync(txt) ? txt : null });
      log(tag, ok ? '转写完成' : `转写失败 (exit ${code})`);
      resolve();
    });
  });
}

async function waitTranscribe() {
  while (transcribeRunning > 0 || transcribeQueue.length > 0) {
    await new Promise((r) => setTimeout(r, 500));
  }
}

// ---------------------------------------------------------------------------
// 主流程：并发 worker 池
// ---------------------------------------------------------------------------
async function main() {
  await setupConfig();
  STATE_FILE = CONFIG.stateFile;
  state = loadState();

  console.log('== B 站批量下载（yt-dlp） ==');
  console.log(`模式: ${CONFIG.videoMode ? '视频(合并mp4)' : `音频(仅${CONFIG.audioFormat})`} | 并发: ${CONFIG.concurrency}（--parallel 调整）`);
  if (CONFIG.simulate) console.log('提示: --simulate 模式，只抓元数据不下载。');
  if (CONFIG.transcribe) console.log(`联动: 下载完成自动转写（${CONFIG.transcribeScript}，转写并发 ${CONFIG.transcribeConcurrency}）`);

  const items = await resolveItems();
  if (items.length === 0) {
    console.error('没有输入任何下载项。');
    process.exit(1);
  }

  // 断点续传：从磁盘回填完成记录，跳过已完成项，只下缺的
  const seeded = seedFromDisk();
  if (seeded) console.log(`已从磁盘回填 ${seeded} 条完成记录（状态: ${STATE_FILE}）`);
  let pending = items.filter((it) => !state.completed[it.bvId]);
  const skippedByState = items.length - pending.length;
  if (skippedByState) console.log(`跳过已完成 ${skippedByState} 项`);
  // 先把数量打出来，后面的查重要跑一圈元数据（慢站点时会有一段时间没动静）
  if (pending.length > 0) console.log(`共识别 ${items.length} 项，待处理 ${pending.length} 项`);
  // 状态记录缺失时（删过状态文件/换了机器/手工把文件整理进了子目录）再按文件名查一次重，
  // 盘上已有同名媒体文件的项不再下载；查到的直接补回状态
  pending = CONFIG.dedupe ? await dedupeByTitle(pending) : pending;
  const skipped = items.length - pending.length; // 状态命中 + 文件名命中
  if (pending.length === 0 && !(CONFIG.transcribe && skipped > 0)) {
    console.log('全部已完成，无需下载。');
    process.exit(0);
  }
  console.log(`\n待处理 ${pending.length} 项（完成一项立刻领下一项）:\n` + pending.map((it, i) => `  ${i + 1}. ${itemLabel(it)}`).join('\n') + '\n');

  // 已完成但还没有转写 .txt 的项，也补进转写队列（断点重开/上次没开联动）
  if (CONFIG.transcribe && skipped > 0) {
    for (const it of items) {
      if (!state.completed[it.bvId]) continue;
      const saved = state.completed[it.bvId].saved;
      if (saved && fs.existsSync(saved)) enqueueTranscribe({ saved }, '[补]');
    }
  }

  // 并发 worker 池：最多 CONFIG.concurrency 个同时跑，共享 next 计数器领取队列
  const results = new Array(pending.length);
  const limit = Math.min(CONFIG.concurrency, pending.length);
  let next = 0;
  const workers = Array.from({ length: limit }, async () => {
    while (true) {
      const i = next++;
      if (i >= pending.length) break;
      const tag = `[${i + 1}/${pending.length}]`;
      try {
        results[i] = await downloadItem(pending[i], tag);
        if (CONFIG.transcribe && results[i].ok && results[i].saved) enqueueTranscribe(results[i], tag);
      } catch (e) {
        results[i] = { ok: false, item: itemLabel(pending[i]), url: pending[i].url, playlistIndex: pending[i].playlistIndex, error: e.message };
        console.error(`${tag} [失败] ${itemLabel(pending[i])}: ${e.message}`);
      }
    }
  });
  await Promise.all(workers);

  // 下载全部结束：等转写队列排干再出总结
  if (CONFIG.transcribe) {
    const remaining = transcribeQueue.length + transcribeRunning;
    if (remaining > 0) {
      console.log(`\n下载全部结束，等待转写收尾（剩余 ${remaining} 个）...`);
      await waitTranscribe();
    }
  }

  const okResults = results.filter((r) => r && r.ok);
  const saved = okResults.filter((r) => r.saved);
  const failed = results.filter((r) => r && !r.ok);

  console.log(`\n\n================ 批量完成 ================`);
  console.log(`成功 ${okResults.length} 项，失败 ${failed.length} 项`);
  if (saved.length > 0) {
    console.log('保存位置:');
    for (const r of saved) {
      console.log(`  ✔ ${r.item}`);
      console.log(`    ${r.saved}`);
    }
  }
  if (failed.length > 0) {
    console.log('\n失败项:');
    for (const r of failed) {
      const why = r.error ? r.error : (r.code !== undefined ? `exit ${r.code}` : '未知原因');
      console.log(`  ✘ ${r.item}`);
      console.log(`    原因: ${why}`);
    }
    // 失败清单落盘成本地列表文件：脚本自己就能吃 .txt，下次直接
    //   node bili-download.js <这个文件>
    // 贴回去重跑，断点续传会跳过这次成功的项
    const failedListFile = path.join(CONFIG.downloadDir, '.bili-failed.txt');
    const links = failed.map((r) => r.url || r.item);
    try {
      fs.mkdirSync(CONFIG.downloadDir, { recursive: true });
      fs.writeFileSync(failedListFile, links.join('\n') + '\n', 'utf8');
    } catch (e) {
      console.error(`失败清单写入失败: ${e.message}`);
    }
    console.log(`\n失败链接（已写入 ${failedListFile}，也可直接复制重跑）:`);
    for (const l of links) console.log(l);
  }
  if (CONFIG.transcribe && transcribeResults.length > 0) {
    const tOk = transcribeResults.filter((r) => r.ok).length;
    const tFail = transcribeResults.length - tOk;
    console.log(`\n联动转写: 成功 ${tOk} 个，失败 ${tFail} 个`);
    for (const r of transcribeResults) {
      if (r.ok && r.txtPath) {
        console.log(`  ✔ ${path.basename(r.file)}`);
        console.log(`    文本: ${r.txtPath}`);
      } else if (!r.ok) {
        console.log(`  ✘ ${path.basename(r.file)}${r.error ? ` (${r.error})` : ''}`);
      }
    }
  }
  console.log('==========================================');
  closeRl(); // 交互输入到这一刻为止；再留着会吊住事件循环
  // 有失败项时给个非零退出码，方便脚本/定时任务判断这次跑得干不干净
  if (failed.length > 0) process.exitCode = 1;
}

main().catch((e) => {
  console.error('\n[失败] ' + e.message);
  process.exit(1);
});
