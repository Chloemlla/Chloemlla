#!/usr/bin/env node
/**
 * md-tidy.js —— Markdown 学习笔记智能整理 / 体检（词汇表 · 写作表达 · 熟词生义）
 *
 * 面向「单词 + 音标 + 词性 + 释义」「中文语义组 + 多个英文表达」「熟词生义」这类
 * 学习笔记：按结构识别，不靠关键词替换（认条目行/义项行/小节标题，而不是认某个词）。
 *
 * 整理（会写盘，默认先备份）：
 *   - 音标统一加反引号；一个词有两种读音时，分隔符统一成逗号（`/a / b/` → `/a, b/`）
 *   - 列表符号统一（默认 -）；中文语境里的半角括号 → 全角；中文后的半角冒号 → 全角
 *   - 条目间距、标题前后空行统一；行尾空白、连续空行、文件首尾空行清除
 *   - 行尾符(CRLF/LF)与 BOM 按原文件原样保留，绝不顺手"规范化"（Windows 记事本、
 *     git 的换行告警、老工具链都吃这一口，逐行重写文件才最省事）
 *
 * 体检（只报告，不猜着改）：
 *   - 小节编号缺号（如「一、写作表达」直接从 `#### 2.` 开始，缺 1）
 *   - 条目编号断号/重号、同一小节内重复词条
 *   - 标题里宣称的数量与实际条数不符（「56个」小节只有 19 条 → 多半被截断了）
 *   - 词条缺音标 / 缺词性 / 缺释义；熟义与生义不成对
 *   - 音标没加反引号、一行里反引号不成对（渲染必然错乱）
 *
 * 用法：
 *   node md-tidy.js "<笔记.md>"        # 默认 fix：整理并写回（先备份）
 *   node md-tidy.js "<目录>" --check           # 只体检，不写盘（可配合 --strict 当 CI 用）
 *   node md-tidy.js notes.md --no-backup          # 不留 <文件>.bak-<时间戳>
 *   node md-tidy.js notes.md --blank tight        # 条目之间不留空行（默认 loose：留一个）
 *   node md-tidy.js notes.md --phonetic plain     # 音标不加反引号（默认 tick：加）
 *   node md-tidy.js notes.md --json > report.json # 机器可读报告（人类日志改走 stderr）
 *   node md-tidy.js --ask                         # 把下面这些配置逐项问一遍（回车接受默认值）
 *   node md-tidy.js                               # 交互输入待整理文件（每行一个，空行结束）
 *   断点复用：结论写 .md-tidy-state.json（按内容 sha1），文件没动过就直接沿用上次结论
 *
 * 配置项（每项都支持 CLI 参数 / 环境变量 / 交互提问三条通道，优先级同左）：
 *   --mode              MD_TIDY_MODE             fix=整理并写回(默认) / check=只体检
 *   --backup            MD_TIDY_BACKUP=0         写盘前备份 <文件>.bak-<时间戳>（--no-backup 关掉）
 *   --phonetic          MD_TIDY_PHONETIC         tick(默认)/plain，音标是否加反引号
 *   --alt-sep           MD_TIDY_ALT_SEP          音标内多读音分隔：comma(默认)/slash
 *   --bullet            MD_TIDY_BULLET           列表符号：dash(默认)/star
 *   --paren             MD_TIDY_PAREN            中文括号：full(默认)/half/keep
 *   --blank             MD_TIDY_BLANK            条目间距：loose(默认，一个空行)/tight
 *   --ext               MD_TIDY_EXT              目录扫描的扩展名，默认 md,markdown
 *   --recursive         MD_TIDY_RECURSIVE=0      扫目录时递归（--no-recursive 关掉）
 *   --concurrency       MD_TIDY_CONCURRENCY      同时处理的文件数(1-8，默认 3)
 *   --state             MD_TIDY_STATE            结论缓存文件（默认 ./.md-tidy-state.json）
 *   --force             MD_TIDY_FORCE=1          忽略缓存，全部重扫
 *   --strict            MD_TIDY_STRICT=1         只要有体检告警，退出码就非 0（CI 用）
 *   --json              MD_TIDY_JSON=1           只往 stdout 打 JSON（日志走 stderr）
 *   --verbose           MD_TIDY_VERBOSE=1        打印每个文件命中的规则明细（--quiet 关掉）
 *
 *   交互终端下没给路径就直接进交互输入（每行一个文件/目录，空行结束）；--ask 则把上面这些
 *   配置逐项问一遍。非交互终端（管道、定时任务）下不给路径就报错并说明该传什么。
 *   要显式关掉提问：--no-ask，或 MD_TIDY_ASK=0 / MD_TIDY_NONINTERACTIVE=1。
 *
 *   两条刻意的设计（都是从坑里爬出来的）：
 *   1) 体检告警绝不自动"修"——像「缺一个 #### 1.」「宣称 56 条只有 19 条」这种事，
 *      脚本没有原始内容可补，猜着补齐只会把缺失变成静默的错误；报告出来让人决定。
 *   2) 缓存按 sha1 而不是 mtime——编辑器保存、git checkout、网盘同步都会动 mtime，
 *      只有内容哈希变了才算"文件变了"，否则改动过的笔记会被当成没动过而跳过体检。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');

// ---------------------------------------------------------------------------
// 配置：CLI 参数 > 环境变量 > 默认值；交互终端下缺哪项就逐项问哪项
// ---------------------------------------------------------------------------
const args = process.argv.slice(2);

// 声明式配置表：一处定义，CLI 解析、环境变量、交互提问、校验全都跟着走。
// kind 只用来判断"这个值在这台机器上能不能用"（file/dir 查存在、path 两者皆可），
// 不填 kind 的（间距风格/并发数/开关）默认值永远可用，所以交互模式下不会被问。
const SETTINGS = [
  { key: 'mode', type: 'choice', choices: ['fix', 'check'], env: 'MD_TIDY_MODE', flags: ['--mode'],
    quick: { '--fix': 'fix', '--check': 'check', '--dry-run': 'check' },
    label: '处理模式', hint: 'fix=整理并写回（会备份）；check=只体检不写盘', def: 'fix' },
  { key: 'backup', type: 'bool', env: 'MD_TIDY_BACKUP', flags: ['--backup'], offFlag: '--no-backup',
    label: '写盘前备份', hint: 'y/n，备份名 <文件>.bak-<时间戳>', def: true },
  { key: 'phonetic', type: 'choice', choices: ['tick', 'plain'], env: 'MD_TIDY_PHONETIC', flags: ['--phonetic'],
    label: '音标写法', hint: 'tick=加反引号 `/…/`；plain=裸写 /…/', def: 'tick' },
  { key: 'altSep', type: 'choice', choices: ['comma', 'slash'], env: 'MD_TIDY_ALT_SEP', flags: ['--alt-sep'],
    label: '多读音分隔符', hint: 'comma=`/a, b/`（推荐）；slash=`/a / b/` 原样保留', def: 'comma' },
  { key: 'bullet', type: 'choice', choices: ['dash', 'star'], env: 'MD_TIDY_BULLET', flags: ['--bullet'],
    label: '列表符号', hint: 'dash=`-`；star=`*`', def: 'dash' },
  { key: 'paren', type: 'choice', choices: ['full', 'half', 'keep'], env: 'MD_TIDY_PAREN', flags: ['--paren'],
    label: '中文括号', hint: 'full=含中文用（）；half=含中文用()；keep=不动', def: 'full' },
  { key: 'blank', type: 'choice', choices: ['loose', 'tight'], env: 'MD_TIDY_BLANK', flags: ['--blank'],
    label: '条目间距', hint: 'loose=条目之间留一个空行（宽松列表）；tight=不留（紧凑）', def: 'loose' },
  { key: 'ext', type: 'string', env: 'MD_TIDY_EXT', flags: ['--ext'],
    label: '扫描的扩展名', hint: '逗号分隔，给目录时生效', def: 'md,markdown' },
  { key: 'recursive', type: 'bool', env: 'MD_TIDY_RECURSIVE', flags: ['--recursive'], offFlag: '--no-recursive',
    label: '递归子目录', hint: 'y/n，给目录时生效', def: true },
  { key: 'concurrency', type: 'int', env: 'MD_TIDY_CONCURRENCY', flags: ['--concurrency'], min: 1, max: 8,
    label: '文件并发数', hint: '1-8', def: 3 },
  { key: 'stateFile', type: 'string', env: 'MD_TIDY_STATE', flags: ['--state'],
    label: '结论缓存文件', hint: '记录每个文件的内容哈希与上次结论，重跑直接复用',
    defFn: () => path.join(process.cwd(), '.md-tidy-state.json') },
  { key: 'force', type: 'bool', env: 'MD_TIDY_FORCE', flags: ['--force'], offFlag: '--no-force',
    label: '忽略缓存', hint: 'y/n，强制全部重扫', def: false },
  { key: 'strict', type: 'bool', env: 'MD_TIDY_STRICT', flags: ['--strict'], offFlag: '--no-strict',
    label: '有告警即失败', hint: 'y/n，退出码非 0（CI 用）', def: false },
  { key: 'json', type: 'bool', env: 'MD_TIDY_JSON', flags: ['--json'], offFlag: '--no-json',
    label: '输出 JSON 报告', hint: 'y/n，人类日志改走 stderr', def: false },
  { key: 'verbose', type: 'bool', env: 'MD_TIDY_VERBOSE', flags: ['--verbose'], offFlag: '--quiet',
    label: '打印规则明细', hint: 'y/n，逐条列出命中的规则', def: false },
];

// 取值型选项要把它和它的值从「待处理路径」里排除掉（否则 --mode check 会把 check 当文件）；
// 布尔 flag 不吃下一格，所以不参与
const VALUE_OPTS = new Set(SETTINGS.filter((s) => s.type !== 'bool').flatMap((s) => s.flags));
const consumed = new Set();
args.forEach((a, i) => { if (VALUE_OPTS.has(a)) { consumed.add(i); consumed.add(i + 1); } });
const positionals = args.filter((a, i) => !consumed.has(i) && !a.startsWith('-'));

const hasFlag = (name) => args.includes(name);
const BOOL_TRUE = new Set(['1', 'true', 'yes', 'on', 'y']);
const BOOL_FALSE = new Set(['0', 'false', 'no', 'off', 'n']);

const isNoValue = (v) => v === undefined || v === null || /^(|-|none|null|no)$/i.test(String(v).trim());

function toBool(v, fallback) {
  const s = String(v).trim().toLowerCase();
  if (BOOL_TRUE.has(s)) return true;
  if (BOOL_FALSE.has(s)) return false;
  return fallback;
}

// 待处理路径：文件要在、目录要在（目录里的 md 由 collectFiles 展开）
function pathUsable(v) {
  try { return fs.existsSync(v); } catch (e) { return false; }
}

// stateFile 的默认值依赖运行目录，用 defFn 延迟算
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
  if (s.quick) for (const [flag, val] of Object.entries(s.quick)) if (hasFlag(flag)) return val;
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
  if (s.optional) return false;
  if (requestedValue(s) !== undefined) return false;
  const v = defaultOf(s, CONFIG);
  if (isNoValue(v)) return false; // 显式留空是「就是不用它」，不是「不可用」
  if (s.kind === 'path') return !pathUsable(v);
  if (s.kind === 'file') return !fs.existsSync(v);
  if (s.kind === 'dir') return !fs.existsSync(v);
  return false; // 标量都有合理默认值，不打扰
}

function validate(s, v) {
  if (s.type === 'int') {
    const n = parseInt(v, 10);
    if (!isFinite(n)) return '请输入数字';
    if (n < s.min || n > s.max) return `请填 ${s.min}-${s.max} 之间的数`;
    return null;
  }
  if (s.type === 'choice') {
    const ok = s.choices.some((c) => c.toLowerCase() === String(v).trim().toLowerCase());
    return ok ? null : `请填 ${s.choices.join(' 或 ')}`;
  }
  if (isNoValue(v)) return null;
  if (s.kind === 'path' && !pathUsable(v)) return `路径不存在: ${v}`;
  if (s.kind === 'file' && !fs.existsSync(v)) return `文件不存在: ${v}`;
  if (s.kind === 'dir' && !fs.existsSync(v)) return `目录不存在: ${v}`;
  return null;
}

const CONFIG = {};

// 提问必须能硬关掉：定时任务/CI 里 stdin 不是终端，但 stdout 可能被重定向，
// readline 一旦等 stdin 就挂死（服务器上踩过这个），所以留一个显式开关兜底
const ASK_DISABLED = hasFlag('--no-ask') || process.env.MD_TIDY_ASK === '0' || process.env.MD_TIDY_NONINTERACTIVE === '1';
const canAsk = () => !ASK_DISABLED && process.stdin.isTTY && process.stdout.isTTY;

// 提问与「输入待处理文件」共用同一个 readline，而且统一走下面这条取行队列。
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
  getRl();
  return new Promise((resolve) => lineWaiters.push(resolve));
}

function closeRl() {
  if (sharedRl) { sharedRl.close(); sharedRl = null; }
}

// 问一项。回车=接受默认值；校验不过就重问，输入被截断就拿默认值收场
function askOne(s) {
  return new Promise((resolve) => {
    const step = () => {
      const def = defaultOf(s, CONFIG);
      const usable = !validate(s, def);
      const shown = s.type === 'bool' ? (def ? 'Y/n' : 'y/N') : String(def);
      process.stdout.write(`  ${s.label} [${shown}]` + (s.hint ? `\n    ${s.hint}` : '') + '\n  > ');
      nextLine().then((line) => {
        if (line === null) {
          process.stdout.write('\n');
          return resolve(coerce(s, def));
        }
        const raw = line.trim();
        if (s.type === 'bool') {
          if (raw === '') return resolve(!!def);
          const b = toBool(raw, undefined);
          if (b === undefined) { log(null, '    请输入 y 或 n'); return step(); }
          return resolve(b);
        }
        if (raw === '') return resolve(coerce(s, def));
        const err = validate(s, raw);
        if (err) { log(null, `    ${err}`); return step(); }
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

  // CLI/环境变量给错的值不会走 askOne，这里统一拦下来（报错说清该传什么）
  for (const s of SETTINGS) {
    if (requestedValue(s) === undefined) continue;
    const err = validate(s, CONFIG[s.key]);
    if (err) {
      console.error(`${s.flags[0]} 的值无效：${CONFIG[s.key]}（${err}）`);
      process.exit(1);
    }
  }

  const askAll = hasFlag('--ask');
  const todo = SETTINGS.filter((s) => askAll || needsAsk(s));

  if (todo.length > 0) {
    if (!canAsk()) {
      if (askAll) {
        console.error(ASK_DISABLED
          ? '--ask 需要交互终端，但提问已被 --no-ask / MD_TIDY_ASK=0 / MD_TIDY_NONINTERACTIVE=1 关掉。'
          : '--ask 需要交互终端（stdin/stdout 都要是终端），当前是管道或重定向。');
        process.exit(1);
      }
      const why = ASK_DISABLED
        ? '提问已被 --no-ask / MD_TIDY_ASK=0 / MD_TIDY_NONINTERACTIVE=1 关掉'
        : '当前不是交互终端（无法逐项询问）';
      const blocked = todo.filter((s) => s.kind);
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
      getRl(); // 先把 readline 建起来，提问和后面的文件输入共用它
      log(null, askAll
        ? '\n== 逐项配置（直接回车接受方括号里的值）=='
        : `\n== 有 ${todo.length} 项配置缺失或在本机不可用，逐项确认（直接回车接受方括号里的值）==`);
      for (const s of todo) CONFIG[s.key] = await askOne(s);
      log(null, '');
    }
  }
}

// 带标签日志：并发时给每路输出加 [i/N] 前缀，避免串行错乱。
// --json 模式下 stdout 只留 JSON，人类日志一律改走 stderr（管道消费 JSON 时不被污染）
function log(tag, ...out) {
  const sink = CONFIG.json ? console.error : console.log;
  sink(...(tag ? [tag, ...out] : out));
}

// ---------------------------------------------------------------------------
// 结论缓存：按内容 sha1 复用上次结论，文件没动就不再重扫
// ---------------------------------------------------------------------------
let state = { version: 1, files: {} };

function loadState() {
  try {
    const obj = JSON.parse(fs.readFileSync(CONFIG.stateFile, 'utf8'));
    if (obj && obj.files && typeof obj.files === 'object') return obj;
  } catch (e) { /* 无缓存文件 */ }
  return { version: 1, files: {} };
}

function saveState() {
  try {
    fs.mkdirSync(path.dirname(CONFIG.stateFile), { recursive: true });
    fs.writeFileSync(CONFIG.stateFile, JSON.stringify(state, null, 2), 'utf8');
  } catch (e) {
    console.error(`结论缓存写入失败: ${e.message}`);
  }
}

const sha1 = (s) => crypto.createHash('sha1').update(s, 'utf8').digest('hex');

// 备份名与目录里已有的习惯对齐：<文件>.bak-YYYYMMDD-HHmmss
function backupStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// ---------------------------------------------------------------------------
// 规则实现：行内规范化
// ---------------------------------------------------------------------------
// 反引号里的内容不能在"外面"的正则里被误伤（音标就在反引号里），所以按反引号切段：
// 偶数段=代码外，奇数段=代码内
const mapOutsideCode = (line, fn) => line.split('`').map((seg, i) => (i % 2 ? seg : fn(seg))).join('`');

// 反引号里的音标（整段就是一个音标）才认；避免把普通代码片段当音标
const RE_CODE_PHONETIC = /`(\/[^`\n]*\/)`/g;

function fixPhonetic(line, cfg, bump) {
  let l = line;
  if (cfg.phonetic === 'tick') {
    // 代码外的音标必须紧跟 **词条** 之后（这就是识别依据：不是"看到斜杠就当音标"，
    // 否则会把 **a gift/talent for...** 这类词条里的斜杠也包进去）
    l = mapOutsideCode(l, (seg) => seg.replace(/(?<=\*\* )(\/[^\n]*?\/)/g, (m) => {
      bump('phonetic-tick');
      return '`' + m + '`';
    }));
  } else {
    l = l.replace(RE_CODE_PHONETIC, (m, p) => { bump('phonetic-untick'); return p; });
  }
  if (cfg.altSep === 'comma') {
    // 一个词两种读音：`/a / b/` → `/a, b/`，与文中已有的 `, ` 写法统一
    l = l.replace(/`(\/[^`]*?) \/ ([^`]*?\/)`/g, (m, a, b) => {
      bump('alt-sep');
      return '`' + a + ', ' + b + '`';
    });
  }
  return l;
}

function fixBullet(line, cfg, bump) {
  const want = cfg.bullet === 'star' ? '*' : '-';
  return line.replace(/^(\s*)([-*+])(\s+)/, (m, sp, mark, tail) => {
    if (mark === want) return m;
    bump('bullet');
    return sp + want + tail;
  });
}

function fixParen(line, cfg, bump) {
  if (cfg.paren === 'keep') return line;
  if (cfg.paren === 'full') {
    return line.replace(/\(([^()]*[\u4e00-\u9fff][^()]*)\)/g, (m, inner) => {
      bump('paren-full');
      return '（' + inner + '）';
    });
  }
  return line.replace(/（([^（）]*)）/g, (m, inner) => {
    if (!/[\u4e00-\u9fff]/.test(inner)) return m;
    bump('paren-half');
    return '(' + inner + ')';
  });
}

function fixColon(line, bump) {
  // 中文后面的半角冒号（`生义: v.`）统一成全角；英文行不动，免得误伤 a:b 之类的写法
  return line.replace(/([\u4e00-\u9fff])\s*:\s*/g, (m, ch) => {
    if (m === ch + '：') return m;
    bump('colon');
    return ch + '：';
  });
}

const RE_HEADING = /^(#{1,6})\s+(.*)$/;
const RE_ITEM = /^(\d+)\.\s+(.+)$/;
const RE_BULLET = /^[-*+]\s+/;

// 单行规范化（顺序：先清尾空白，再按"音标 → 符号 → 标点"来，音标先定型免得后一步改坏它）
function tidyLine(line0, cfg, bump) {
  let l = line0.replace(/[ \t]+$/, '');
  if (l !== line0) bump('trail-space');
  l = fixPhonetic(l, cfg, bump);

  const h = RE_HEADING.exec(l);
  if (h && h[1] + ' ' + h[2].trim() !== l) {
    bump('heading-space');
    l = h[1] + ' ' + h[2].trim();
  }

  l = l.replace(/^(\s*)(\d+)\.\s+/, (m, sp, n) => {
    if (String(+n) === n) return m;
    bump('item-pad');
    return sp + String(+n) + '. ';
  });

  l = fixBullet(l, cfg, bump);
  l = fixParen(l, cfg, bump);
  l = fixColon(l, bump);
  return l;
}

// 结构规范：标题前后留一个空行；条目与其下 `-` 项紧贴，条目之间按 --blank 决定空行数
function tidyStructure(lines, cfg, bump) {
  const out = [];
  const pushBlank = () => { if (out.length && out[out.length - 1] !== '') out.push(''); };
  const lastNonBlank = () => {
    for (let i = out.length - 1; i >= 0; i--) if (out[i] !== '') return out[i];
    return '';
  };
  for (const raw of lines) {
    const t = raw.trim();
    if (!t) continue;
    if (RE_HEADING.test(t)) pushBlank();
    else if (RE_ITEM.test(t)) {
      // 宽松：每个条目之间空一行；紧凑：只有从标题下来才空一行
      if (cfg.blank === 'loose') pushBlank();
      else if (RE_HEADING.test(lastNonBlank())) pushBlank();
    } else if (RE_BULLET.test(t)) {
      if (RE_HEADING.test(lastNonBlank())) pushBlank();
    } else pushBlank();
    out.push(t);
  }
  // 首尾空行：上面 pushBlank 只在 out 非空时生效，收尾单独清
  while (out.length && out[out.length - 1] === '') out.pop();
  return out;
}

// 整理一个文件的文本 → { text, changes }
function tidy(text, cfg) {
  const bom = text.startsWith('\uFEFF');
  const eol = /\r\n/.test(text) ? '\r\n' : '\n';
  const changes = {};
  const bump = (k, n = 1) => { changes[k] = (changes[k] || 0) + n; };

  const rawLines = text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  const trimmedLines = rawLines.map((l) => tidyLine(l, cfg, bump));
  const blankBefore = trimmedLines.length - trimmedLines.filter((l) => !l.trim()).length;
  const outLines = tidyStructure(trimmedLines, cfg, bump);
  const blankAfter = outLines.length - outLines.filter((l) => !l.trim()).length;
  if (blankBefore !== blankAfter) changes['blank-line'] = blankBefore - blankAfter;

  if (outLines.length === 0) return { text, changes: {} };
  const body = outLines.join(eol) + eol;
  return { text: (bom ? '\uFEFF' : '') + body, changes };
}

// ---------------------------------------------------------------------------
// 体检：按标题树分组，不靠关键词替换
// ---------------------------------------------------------------------------
const RE_SENSE = /^[-*+]\s+\*(熟义|生义|熟词生义)\*\s*[：:]/;   // 熟词生义条目下的义项行
const RE_CLAIM = /(\d+)\s*(?:个|组|条|篇|项|词)/;              // 标题里宣称的数量
const headwordOf = (line) => {
  const m = /^\*\*([^*]+)\*\*/.exec(line);
  return m ? m[1].trim() : null;
};

// 树上每个节点 = 一个标题；items 是"直属"编号条目，kids 是下级标题
function buildHeadingTree(lines) {
  const roots = [];
  const stack = [];
  const order = []; // 文档顺序（判断"是不是文件末尾那个标题"要用）
  let fence = false;
  lines.forEach((raw, i) => {
    const t = raw.trim();
    if (/^(```|~~~)/.test(t)) { fence = !fence; return; } // 代码块里的东西不参与解析
    if (fence) return;
    const h = RE_HEADING.exec(t);
    if (h) {
      const node = { level: h[1].length, text: h[2].trim(), line: i + 1, items: [], kids: [] };
      while (stack.length && stack[stack.length - 1].level >= node.level) stack.pop();
      (stack.length ? stack[stack.length - 1].kids : roots).push(node);
      stack.push(node);
      order.push(node);
      return;
    }
    if (stack.length === 0) return;
    const node = stack[stack.length - 1];
    const it = RE_ITEM.exec(t);
    if (it) node.items.push({ n: +it[1], line: i + 1, text: it[2], senses: [] });
    else if (RE_SENSE.test(t)) {
      const last = node.items[node.items.length - 1];
      if (last) last.senses.push(RE_SENSE.exec(t)[1]);
    }
  });
  return { roots, order };
}

const totalItems = (node) => node.items.length + node.kids.reduce((s, k) => s + totalItems(k), 0);

function analyze(text) {
  const warns = [];
  const push = (line, code, msg) => warns.push({ line, code, msg });
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  const { roots, order } = buildHeadingTree(lines);
  // 子树一直延伸到文件末尾的标题（末尾那个分支）：宣称数量不符时，它多半是被截断了
  const reachesEof = new Set();
  order.forEach((node, i) => {
    let end = lines.length;
    for (let j = i + 1; j < order.length; j++) {
      if (order[j].level <= node.level) { end = order[j].line - 1; break; }
    }
    if (end === lines.length) reachesEof.add(node);
  });

  for (const node of order) {
    // 1) 直属条目编号必须是 1..N（每个标题下的编号各自从 1 开始）
    const bad = node.items.filter((it, i) => it.n !== i + 1);
    if (bad.length) {
      push(bad[0].line, 'item-number',
        `条目编号不连续：本小节 ${node.items.length} 条，应为 1..${node.items.length}，` +
        `第 ${bad[0].line} 行却是 ${bad[0].n}`);
    }

    // 2) 子标题若是「N. 标题」形式，编号要从 1 起且连续（缺号多半是丢内容了）
    const nums = node.kids.map((k) => /^(\d+)\./.exec(k.text)).filter(Boolean).map((m) => +m[1]);
    if (nums.length) {
      const first = node.kids.find((k) => /^\d+\./.test(k.text));
      if (nums[0] !== 1) {
        push(first.line, 'sec-number', `小节编号从 ${nums[0]} 开始，缺 ${nums.slice(0, nums[0] - 1).map((_, i) => i + 1).join('、') || 1}（共 ${nums.length} 节）`);
      } else {
        const gap = nums.findIndex((n, i) => n !== i + 1);
        if (gap !== -1) push(node.kids[gap].line, 'sec-number', `小节编号跳到 ${nums[gap]}（上一节是 ${nums[gap - 1]}）`);
      }
    }

    // 3) 同一标题下的重复词条
    const seen = new Map();
    for (const it of node.items) {
      const hw = headwordOf(it.text);
      if (!hw) continue;
      const key = hw.toLowerCase();
      if (seen.has(key)) push(it.line, 'dup-entry', `重复词条 **${hw}**（第 ${seen.get(key)} 行已出现）`);
      else seen.set(key, it.line);
    }

    // 4) 标题宣称的数量 vs 实际条数（"56个"小节只有 19 条 → 几乎肯定是截断了）
    const claim = RE_CLAIM.exec(node.text);
    const total = totalItems(node);
    if (claim && total > 0 && +claim[1] !== total) {
      const tail = reachesEof.has(node) ? '；该小节一直延伸到文件末尾，疑似内容被截断' : '';
      push(node.line, 'count-mismatch', `标题写「${claim[1]}${claim[0].replace(/^\d+/, '')}」，实际只有 ${total} 条${tail}`);
    }

    // 5) 词条三件套：音标 / 词性 / 释义（只查英文词条；「我认为」这类中文语义组不适用）
    for (const it of node.items) {
      const hw = headwordOf(it.text);
      if (!hw || !/[A-Za-z]/.test(hw)) continue;
      const rest = it.text.slice(it.text.indexOf('**', 2) + 2).trim();

      if (it.senses.length) {
        if (it.senses.length < 2 || !it.senses.includes('熟义') || !it.senses.includes('生义')) {
          push(it.line, 'sense-pair', `**${hw}** 的义项不成对（只有 ${it.senses.join('、')}，熟义/生义要成对）`);
        }
        continue;
      }

      const pm = /^(`\/[^`\n]*\/`|\/[^/\n\s][^/\n]*\/)/.exec(rest);
      if (!pm) push(it.line, 'no-phonetic', `**${hw}** 缺音标`);
      else {
        const phon = pm[1];
        if (!phon.startsWith('`')) push(it.line, 'no-tick', `**${hw}** 的音标没加反引号（--fix 会自动补）`);
        if (/ \/ /.test(phon)) push(it.line, 'alt-slash', `**${hw}** 的两种读音用 " / " 分隔，建议改成逗号`);
      }
      const afterPhon = pm ? rest.slice(pm[0].length).trim() : rest;
      const posm = /^\*([a-z][a-z]*(?:\.[a-z]*)*(?:\s*&\s*[a-z.]+)?)\*/.exec(afterPhon);
      if (!posm) push(it.line, 'no-pos', `**${hw}** 缺词性标注（*n.* / *adj.* 之类）`);
      const gloss = (posm ? afterPhon.slice(posm[0].length) : afterPhon).trim();
      if (!gloss || !/[\u4e00-\u9fff]/.test(gloss)) push(it.line, 'no-gloss', `**${hw}** 缺中文释义`);
    }
  }

  // 6) 反引号不成对：渲染必然错乱，且会把后面的内容吞成代码
  lines.forEach((l, i) => {
    if (((l.match(/`/g) || []).length) % 2) push(i + 1, 'odd-tick', '本行反引号不成对，渲染会错乱');
  });

  return warns;
}

// ---------------------------------------------------------------------------
// 输入解析：文件 / 目录（递归） / 拖拽多路径串，自动去重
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

const cleanPath = (s) => String(s || '').trim().replace(/^["']+/, '').replace(/["']+$/, '').trim();

function collectFiles(inputs, cfg) {
  const files = [];
  const missing = [];
  const seen = new Set();
  const exts = cfg.ext.split(',').map((e) => '.' + e.trim().replace(/^\./, '').toLowerCase()).filter((e) => e !== '.');
  const add = (p) => {
    const abs = path.resolve(p);
    const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
    if (seen.has(key)) return;
    seen.add(key);
    files.push(abs);
  };
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (cfg.recursive) walk(full); }
      else if (exts.includes(path.extname(entry.name).toLowerCase())) add(full);
    }
  };

  for (const raw of inputs) {
    for (const tok of tokenize(cleanPath(raw))) {
      if (!tok) continue;
      let st;
      try { st = fs.statSync(tok); } catch (e) { missing.push(tok); continue; }
      if (st.isDirectory()) walk(tok);
      else add(tok);
    }
  }
  // 中文文件名按拼音排，和资源管理器里看到的一致
  files.sort((a, b) => a.localeCompare(b, 'zh'));
  return { files, missing };
}

// ---------------------------------------------------------------------------
// 单文件处理
// ---------------------------------------------------------------------------
const CHANGE_LABELS = {
  'phonetic-tick': '音标补反引号',
  'phonetic-untick': '音标去反引号',
  'alt-sep': '多读音改逗号',
  'bullet': '列表符号统一',
  'paren-full': '中文括号转全角',
  'paren-half': '中文括号转半角',
  colon: '中文冒号转全角',
  'trail-space': '行尾空白',
  'blank-line': '多余空行',
  'heading-space': '标题空格',
  'item-pad': '编号补零',
};

function processFile(file, tag) {
  const text = fs.readFileSync(file, 'utf8');
  const digest = sha1(text);
  const cached = state.files[file];

  // 内容没变过就直接沿用上次结论：不重扫、不重写，大笔记本重跑是秒回
  if (!CONFIG.force && cached && cached.sha === digest && cached.mode === CONFIG.mode) {
    log(tag, `跳过（内容未变，沿用上次结论）: ${file}`);
    return Promise.resolve({
      file, ok: true, changed: false, cached: true,
      changes: cached.changes || {}, warns: cached.warns || [], sha: digest,
    });
  }

  let out = text;
  let changes = {};
  if (CONFIG.mode === 'fix') {
    const r = tidy(text, CONFIG);
    out = r.text;
    changes = r.changes;
  }
  const changed = CONFIG.mode === 'fix' && out !== text;
  let backup = null;

  if (changed) {
    // 笔记往往只有这一份：先备份再落盘，否则脚本改坏了就真没了
    if (CONFIG.backup) {
      backup = `${file}.bak-${backupStamp()}`;
      fs.copyFileSync(file, backup);
    }
    fs.writeFileSync(file, out, 'utf8');
  }

  const finalText = changed ? out : text;
  const warns = analyze(finalText);
  const applied = Object.entries(changes).filter(([k, v]) => v > 0);

  log(tag, `${CONFIG.mode === 'fix' ? '整理' : '体检'} > ${file}`);
  if (CONFIG.verbose) {
    for (const [k, v] of applied) log(tag, `  ${CHANGE_LABELS[k] || k} × ${v}`);
    for (const w of warns) log(tag, `  [${w.code}] 行 ${w.line}: ${w.msg}`);
  }
  if (CONFIG.mode === 'fix') {
    if (changed) log(tag, changed && backup ? `  已写回（备份: ${path.basename(backup)}）` : '  已写回');
    else log(tag, '  已是规范格式，不写盘');
  }
  if (warns.length) log(tag, `  ${warns.length} 条体检告警${CONFIG.verbose ? '' : '（--verbose 看明细）'}`);

  return Promise.resolve({ file, ok: true, changed, cached: false, backup, changes, warns, sha: sha1(finalText) });
}

// ---------------------------------------------------------------------------
// 主流程：并发 worker 池
// ---------------------------------------------------------------------------
async function main() {
  await setupConfig();
  state = loadState();

  log(null, `== Markdown 笔记${CONFIG.mode === 'fix' ? '智能整理' : '体检'} ==`);
  log(null, `模式: ${CONFIG.mode} | 间距: ${CONFIG.blank} | 音标: ${CONFIG.phonetic}/${CONFIG.altSep} | 并发: ${CONFIG.concurrency}`);
  if (CONFIG.mode === 'fix' && !CONFIG.backup) log(null, '提示: --no-backup 已开，写盘不会留备份。');

  // 输入：CLI 给的路径 > 交互输入（每行一个，空行结束）
  let inputs = positionals;
  if (inputs.length === 0) {
    if (!canAsk()) {
      console.error('没有待处理的文件。用法: node md-tidy.js <文件或目录> [更多路径...] （或加 --ask 逐项配置）');
      process.exit(1);
    }
    getRl(); // 与配置提问共用同一个 readline 和同一条取行队列
    console.log('输入待整理的文件/目录（每行一个，可拖拽；空行结束）:');
    inputs = [];
    for (;;) {
      process.stdout.write('待整理 > ');
      const line = await nextLine();
      if (line === null) break;
      if (!line.trim()) break;
      inputs.push(line);
    }
  }
  closeRl(); // 输入到这一刻为止；再留着会吊住事件循环

  const { files, missing } = collectFiles(inputs, CONFIG);
  for (const m of missing) console.error(`跳过（路径不存在）: ${m}`);
  if (files.length === 0) {
    console.error('没有找到任何 .' + CONFIG.ext.split(',')[0] + ' 文件。');
    process.exit(1);
  }
  log(null, `\n待处理 ${files.length} 个文件:\n` + files.map((f, i) => `  ${i + 1}. ${f}`).join('\n') + '\n');

  // 并发 worker 池：最多 CONFIG.concurrency 个同时跑，共享 next 计数器领取队列
  const results = new Array(files.length);
  const limit = Math.min(CONFIG.concurrency, files.length);
  let next = 0;
  const workers = Array.from({ length: limit }, async () => {
    while (true) {
      const i = next++;
      if (i >= files.length) break;
      const tag = `[${i + 1}/${files.length}]`;
      try {
        results[i] = await processFile(files[i], tag);
      } catch (e) {
        results[i] = { file: files[i], ok: false, changed: false, changes: {}, warns: [], error: e.message };
        console.error(`${tag} [失败] ${files[i]}: ${e.message}`);
      }
    }
  });
  await Promise.all(workers);

  // 缓存统一在收尾时写一次：并发 worker 各写各的会互相覆盖，甚至写出半截 JSON
  for (const r of results) {
    if (!r || !r.ok) continue;
    state.files[r.file] = {
      sha: r.sha, mode: CONFIG.mode, ts: Date.now(),
      changed: r.changed, changes: r.changes, warns: r.warns,
    };
  }
  if (results.some((r) => r && r.ok)) saveState();

  const ok = results.filter((r) => r && r.ok);
  const fail = results.filter((r) => r && !r.ok);
  const changedList = ok.filter((r) => r.changed);
  const cleanList = ok.filter((r) => !r.changed);
  const skipped = ok.filter((r) => r.cached);
  const warnList = ok.filter((r) => r.warns.length > 0);
  const totalWarns = ok.reduce((s, r) => s + r.warns.length, 0);

  if (CONFIG.json) {
    process.stdout.write(JSON.stringify({
      mode: CONFIG.mode,
      summary: { files: files.length, ok: ok.length, fail: fail.length, changed: changedList.length, clean: cleanList.length, cached: skipped.length, warnings: totalWarns },
      results: ok.map((r) => ({
        file: r.file, changed: r.changed, cached: r.cached, backup: r.backup,
        changes: r.changes, warnings: r.warns,
      })),
      errors: fail.map((r) => ({ file: r.file, error: r.error })),
      missing,
    }, null, 2) + '\n');
  } else {
    // 规则命中统计：看看这批笔记最常犯的是哪几条
    const totals = {};
    for (const r of ok) for (const [k, v] of Object.entries(r.changes)) totals[k] = (totals[k] || 0) + v;

    log(null, `\n\n================ 处理完成 ================`);
    log(null, `文件 ${files.length} 个：写回 ${changedList.length}，本就规范 ${cleanList.length}${skipped.length ? `，沿用缓存 ${skipped.length}` : ''}，失败 ${fail.length}`);
    const applied = Object.entries(totals).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
    if (applied.length) {
      log(null, '\n规则命中:');
      for (const [k, v] of applied) log(null, `  ${CHANGE_LABELS[k] || k} × ${v}`);
    }
    if (changedList.length) {
      log(null, '\n已整理:');
      for (const r of changedList) {
        log(null, `  ✔ ${r.file}`);
        if (r.backup) log(null, `    备份: ${r.backup}`);
      }
    }
    if (fail.length) {
      log(null, '\n失败:');
      for (const r of fail) log(null, `  ✘ ${r.file}${r.error ? ` (${r.error})` : ''}`);
    }
    if (warnList.length) {
      log(null, `\n体检告警（${totalWarns} 条，需人工确认，脚本不擅自补内容）:`);
      for (const r of warnList) {
        log(null, `  ⚠ ${r.file}`);
        for (const w of r.warns) log(null, `    行 ${w.line} [${w.code}] ${w.msg}`);
      }
    }
    log(null, '==========================================');
  }

  if (fail.length > 0) process.exit(1);
  if (CONFIG.strict && totalWarns > 0) process.exit(2);
}

main().catch((e) => {
  console.error('\n[失败] ' + e.message);
  process.exit(1);
});
