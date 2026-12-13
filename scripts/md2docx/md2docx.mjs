#!/usr/bin/env node
/**
 * md2docx.mjs —— 把 Markdown 批量转成 Word (.docx)
 *
 * 默认打开浏览器界面（本机 127.0.0.1），点选文件夹、勾选文件、看进度。
 * 需要原来的控制台流程时加 --cli。
 *
 * 用法：
 *   node md2docx.mjs                        浏览器界面
 *   node md2docx.mjs "D:\notes"             浏览器界面，预填该文件夹
 *   node md2docx.mjs "D:\notes" --no-open   只起服务，自己开浏览器（会打印地址）
 *   node md2docx.mjs --port 8790            指定端口（默认自动挑空闲端口）
 *
 *   node md2docx.mjs --cli                  控制台流程：逐项询问
 *   node md2docx.mjs --cli "D:\notes"       控制台流程 + 指定目录
 *   node md2docx.mjs --cli "D:\a.md"        只转换这一个文件
 *   node md2docx.mjs --cli <dir|file> -o <out> -r -f -y   全自动：指定输入/输出、递归、覆盖、免确认
 *
 * 选项：
 *   -o, --out <dir>    输出目录（默认与源文件同目录；指定时保持相对子目录结构）
 *   -r, --recursive    递归子目录
 *   -f, --force        已存在就覆盖
 *   --rename           已存在就自动重命名（名称 (2).docx / (3) …，不覆盖旧文件）
 *   -y, --yes          跳过全部询问，直接执行（自动进入 --cli）
 *   --reference <f>    pandoc 参考样式文档（--reference-doc，用于统一中文字体/标题样式）
 *   --no-format        转换完不做「笔记排版」（表格网格/窄页边距/字体/单倍行距/全正体）
 *   --format           强制做排版（默认就是做，只有配置里关过才需要它）
 *   --ui / --cli       强制浏览器界面 / 强制控制台流程
 *   --port <n>         界面端口（默认从 8788 起挑空闲端口）
 *   --no-open          界面模式不自动打开浏览器
 *   --stay             界面常驻：关掉页面也不结束，直到 Ctrl+C
 *   -h, --help         显示帮助
 *
 * 配置持久化：
 *   设置自动存到 md2docx.config.json（与脚本同目录，可用 MD2DOCX_CONFIG 指定别处）。
 *   界面里改过的路径与开关（含“自动扫描”）、--cli 用过的目录/输出/样式、最近用过的文件夹都会记住，下次自动带出来。
 *   「转换完成后做什么」（不打开 / 打开输出文件夹 / 打开转换出来的文件）和「转换后自动排版」的开关也一并记住。
 *   --cli 只继承与回写路径（目录 / 输出 / 样式），不碰“递归”与“覆盖”这两个开关，避免自动化运行时继承意外状态。
 *   环境变量 MD2DOCX_DIR / MD2DOCX_OUT / MD2DOCX_REFERENCE / MD2DOCX_PANDOC 优先级高于配置文件。
 *
 * 转换完成后会自动排版（等价于 Word 里那段「笔记整体排版」VBA，规则在 md2docx-layout.mjs）：
 *   表格套「网格型」并按窗口自适应 · 页边距 1.27 cm · 中文 vivo Sans SC VF · 西文 Times New Roman
 *   · 全文黑色 · 单倍行距 · 全文正体（公式保留公式对象，内容转成正体，分式横线/根号原样保留）
 * 排版是在 pandoc 出文件之后另起一步改 docx，失败只会报警告，不会让已经转好的文件消失。
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline/promises';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { formatDocx, describeLayout } from './md2docx-layout.mjs';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const MD_EXT = /\.(md|markdown)$/i;

/* --------------------------- 配置持久化 --------------------------- */

export const CONFIG_PATH = process.env.MD2DOCX_CONFIG
  ? path.resolve(process.env.MD2DOCX_CONFIG)
  : path.join(HERE, 'md2docx.config.json');

const CONFIG_KEYS = ['lastDir', 'out', 'outmode', 'force', 'recursive', 'reference', 'openAfter', 'autoScan', 'conflict', 'format'];
/** 已存在时的处理：跳过 / 自动重命名 / 覆盖 */
export const CONFLICT_MODES = ['skip', 'rename', 'overwrite'];
/** 转换完成后做什么：什么都不做 / 打开输出文件夹 / 打开转换出来的文件 */
export const OPEN_MODES = ['none', 'folder', 'file'];
const normPath = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const CONFIG_DEFAULTS = {
  version: 1,
  lastDir: '',
  out: '',
  outmode: 'same',
  force: false,
  conflict: 'skip',
  recursive: false,
  reference: '',
  openAfter: 'folder',
  autoScan: true,
  format: true,
  recent: [],
};

export function readConfig() {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch { raw = {}; }
  const cfg = { ...CONFIG_DEFAULTS };
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const k of CONFIG_KEYS) {
      if (!(k in raw)) continue; // 文件里没写的键保持默认，不能被强转成 false
      const v = raw[k];
      if (typeof CONFIG_DEFAULTS[k] === 'boolean') cfg[k] = !!v;
      else if (typeof v === 'string') cfg[k] = v.trim();
    }
    if (Array.isArray(raw.recent)) {
      cfg.recent = raw.recent.filter((x) => typeof x === 'string' && x.trim()).slice(0, 8);
    }
  }
  if (cfg.outmode !== 'custom') cfg.outmode = 'same';
  // 旧配置里只有 force 开关：升成三选的 conflict
  if (raw && typeof raw === 'object' && typeof raw.conflict !== 'string') {
    cfg.conflict = raw.force === true ? 'overwrite' : 'skip';
  }
  if (!CONFLICT_MODES.includes(cfg.conflict)) cfg.conflict = 'skip';
  // 旧配置里的 openAfter 是布尔开关：true = 打开输出文件夹，false = 什么都不打开
  if (raw && typeof raw === 'object' && typeof raw.openAfter === 'boolean') {
    cfg.openAfter = raw.openAfter ? 'folder' : 'none';
  }
  if (!OPEN_MODES.includes(cfg.openAfter)) cfg.openAfter = 'folder';
  if (cfg.reference && !fs.existsSync(cfg.reference)) cfg.reference = '';
  return cfg;
}

export function writeConfig(cfg) {
  const tmp = `${CONFIG_PATH}.tmp`;
  try {
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ ...CONFIG_DEFAULTS, ...cfg, version: 1 }, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, CONFIG_PATH);
    return true;
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* 没留下临时文件 */ }
    return false;
  }
}

/** 合并并落盘；只认已知键，路径类只存字符串 */
export function rememberConfig(patch = {}) {
  const cfg = readConfig();
  for (const [k, v] of Object.entries(patch)) {
    if (!CONFIG_KEYS.includes(k)) continue;
    if (typeof v === 'boolean') cfg[k] = v;
    else if (typeof v === 'string') cfg[k] = v.trim();
  }
  const dir = typeof patch.lastDir === 'string' ? patch.lastDir.trim() : '';
  if (dir) {
    // 同一个目录可能以 / 或 \ 两种写法进来，去重要先归一（保留本次传入的写法）
    cfg.recent = [dir, ...cfg.recent.filter((x) => normPath(x) !== normPath(dir))].slice(0, 8);
  }
  cfg.lastDir = cfg.recent[0] || '';
  writeConfig(cfg);
  return cfg;
}

export function forgetConfig() {
  try { fs.unlinkSync(CONFIG_PATH); } catch { /* 本来就没有 */ }
  return readConfig();
}

const FILE_CFG = readConfig();
const firstExisting = (...cands) => cands.find((p) => p && fs.existsSync(p)) || '';

export const DEFAULTS = {
  dir: firstExisting(process.env.MD2DOCX_DIR, FILE_CFG.lastDir, HERE) || HERE,
  out: process.env.MD2DOCX_OUT || FILE_CFG.out || '',
  reference: firstExisting(process.env.MD2DOCX_REFERENCE, FILE_CFG.reference),
  pandoc: process.env.MD2DOCX_PANDOC || 'pandoc',
  // 排版开关：界面模式沿用配置里的值，命令行默认开着（要关就 --no-format）
  format: undefined,
  recursive: false,
  force: false,
  yes: false,
  help: false,
  ui: false,
  cli: false,
  open: true,
  stay: false,
  port: 0,
};

export function parseArgs(argv) {
  const o = { ...DEFAULTS, positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-o' || a === '--out') o.out = argv[++i] ?? '';
    else if (a === '-r' || a === '--recursive') o.recursive = true;
    else if (a === '-f' || a === '--force') o.force = true;
    else if (a === '--rename') o.conflict = 'rename';
    else if (a === '--conflict') {
      const v = String(argv[++i] || '').toLowerCase();
      if (CONFLICT_MODES.includes(v)) o.conflict = v;
    }
    else if (a === '-y' || a === '--yes') o.yes = true;
    else if (a === '--reference') o.reference = argv[++i] ?? '';
    else if (a === '--no-format') o.format = false;
    else if (a === '--format') o.format = true;
    else if (a === '--ui') o.ui = true;
    else if (a === '--cli') o.cli = true;
    else if (a === '--no-open') o.open = false;
    else if (a === '--stay') o.stay = true;
    else if (a === '--port') o.port = Number(argv[++i]) || 0;
    else if (a === '-h' || a === '--help') o.help = true;
    else if (!a.startsWith('-')) o.positional.push(a);
  }
  if (o.positional[0]) o.dir = o.positional[0];
  if (o.force) o.conflict = 'overwrite';
  return o;
}

export const cleanPath = (s) =>  String(s ?? '').trim().replace(/^["']+/, '').replace(/["']+$/, '').trim();

export function usage() {
  const header = fs
    .readFileSync(fileURLToPath(import.meta.url), 'utf8')
    .split('*/')[0]
    .replace(/^#!.*\n/, '');
  console.log(header);
}

/* ------------------------------- pandoc ------------------------------- */

export function pandocVersion(bin) {
  const r = spawnSync(bin, ['--version'], { encoding: 'utf8' });
  if (r.error || r.status !== 0) return null;
  return (r.stdout || '').split('\n')[0].trim();
}

export function runPandoc(bin, args, onChild) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, { windowsHide: true });
    } catch (e) {
      resolve({ code: -1, msg: e.message });
      return;
    }
    if (onChild) onChild(child);
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const done = (code) => {
      if (onChild) onChild(null);
      const msg = (out || '').trim().split('\n')[0] || `pandoc 退出码 ${code}`;
      resolve({ code, msg });
    };
    child.on('error', (e) => { if (onChild) onChild(null); resolve({ code: -1, msg: e.message }); });
    child.on('close', done);
  });
}

/* ------------------------------ 文件收集 ------------------------------ */

const SKIP_DIRS = new Set(['node_modules', '.git', '.svn', '$RECYCLE.BIN', 'System Volume Information']);

export function collectMarkdown(dir, recursive) {
  const found = [];
  const walk = (d) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (recursive && !SKIP_DIRS.has(e.name)) walk(p);
      } else if (e.isFile() && MD_EXT.test(e.name)) found.push(p);
    }
  };
  walk(dir);
  return found.sort((a, b) => a.localeCompare(b, 'zh'));
}

export function computeDest(src, root, out) {
  const rel = path.relative(root, src);
  return out ? path.join(out, rel.replace(MD_EXT, '.docx')) : src.replace(MD_EXT, '.docx');
}

const kbOf = (p) => {
  try { return +(fs.statSync(p).size / 1024).toFixed(1); } catch { return 0; }
};

/** 目标已存在时找一个不撞名的（名称 (2).docx / (3) …） */
export function nextFreePath(dest, limit = 200) {
  if (!fs.existsSync(dest)) return dest;
  const dir = path.dirname(dest);
  const ext = path.extname(dest);
  const base = path.basename(dest, ext);
  for (let i = 2; i <= limit; i++) {
    const cand = path.join(dir, `${base} (${i})${ext}`);
    if (!fs.existsSync(cand)) return cand;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return path.join(dir, `${base} (${stamp})${ext}`);
}

/** 一个 md 文件的现状：目标 docx 是否存在、新旧、大小 */
export function describeFile(src, root, out, conflict = 'skip') {
  const dest = computeDest(src, root, out);
  let mtime = 0, size = 0;
  try { const s = fs.statSync(src); mtime = s.mtimeMs; size = s.size; } catch { /* 读取失败留给转换期报错 */ }
  let destExists = false, destMtime = 0, destKB = 0;
  try {
    const d = fs.statSync(dest);
    destExists = true;
    destMtime = d.mtimeMs;
    destKB = +(d.size / 1024).toFixed(1);
  } catch { /* 不存在 */ }
  const status = !destExists ? 'new' : destMtime < mtime ? 'stale' : 'fresh';
  // 自动重命名模式下，扫的时候就告诉你“会写成哪个名”，列表里的判据才不骗人
  const willRename = conflict === 'rename' && destExists;
  const target = willRename ? nextFreePath(dest) : dest;
  return {
    path: src,
    rel: path.relative(root, src),
    name: path.basename(src),
    size, mtime,
    dest: target,
    destRel: path.relative(root, target),
    destExists, destMtime, destKB,
    willRename,
    status: willRename ? 'new' : status,
  };
}

/* ------------------------------ 单文件转换 ---------------------------- */

export async function convertOne({ pandoc, src, dest, reference, force, conflict, format, onChild }) {
  const started = Date.now();
  const mode = CONFLICT_MODES.includes(conflict) ? conflict : force ? 'overwrite' : 'skip';
  let target = dest;
  if (fs.existsSync(dest)) {
    if (mode === 'skip') {
      return { status: 'skipped', ms: Date.now() - started, kb: kbOf(dest), msg: '已存在（未覆盖）', dest };
    }
    if (mode === 'rename') target = nextFreePath(dest);
  }
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
  } catch (e) {
    return { status: 'failed', ms: Date.now() - started, msg: `无法创建输出目录：${e.message}`, dest: target };
  }
  const args = [src, '-o', target, ...(reference ? [`--reference-doc=${reference}`] : [])];
  const r = await runPandoc(pandoc, args, onChild);
  if (r.code === 0 && fs.existsSync(target)) {
    // pandoc 交卷之后再按笔记版式改一遍；排版出问题只记下来，文件本身照样算转换成功
    const layout = format === false ? null : await formatDocx(target);
    return {
      status: 'ok',
      ms: Date.now() - started,
      kb: kbOf(target),
      dest: target,
      renamed: target !== dest,
      layout,
    };
  }
  return { status: 'failed', ms: Date.now() - started, msg: r.msg, dest: target };
}

/** 用 pandoc 自带的 reference.docx 落一份可编辑的样式模板 */
export function makeReferenceDoc(bin, dest) {
  const r = spawnSync(bin, ['--print-default-data-file', 'reference.docx'], { maxBuffer: 1 << 28 });
  if (r.error) return { ok: false, msg: r.error.message };
  if (r.status !== 0 || !r.stdout || !r.stdout.length) {
    return { ok: false, msg: `pandoc 退出码 ${r.status}` };
  }
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, r.stdout);
  } catch (e) {
    return { ok: false, msg: e.message };
  }
  return { ok: true, path: dest, kb: +(r.stdout.length / 1024).toFixed(1) };
}

/* --------------------------------- CLI -------------------------------- */

const yes = (s) => /^y(es)?$/i.test(String(s).trim());

async function runCli(o) {
  const ver = pandocVersion(o.pandoc);
  if (!ver) {
    console.error(`找不到 pandoc（${o.pandoc}）。安装：scoop install pandoc`);
    process.exit(1);
  }

  const interactive = !o.yes && process.stdin.isTTY;
  const rl = interactive
    ? readline.createInterface({ input: process.stdin, output: process.stdout })
    : { question: async (_q, d) => d ?? '', close() {} };

  try {
    console.log(`pandoc: ${ver}\n`);

    let input = o.dir;
    if (interactive) {
      const a = cleanPath(await rl.question(`要转换的文件夹或 .md 文件（可直接拖拽）\n[${input}]：`));
      if (a) input = a;
    }
    input = path.resolve(input);
    if (!fs.existsSync(input)) {
      console.error(`路径不存在：${input}`);
      process.exit(1);
    }

    // 直接给单个 .md 文件时只转它；dir 取所在目录，好让相对路径显示与输出逻辑复用
    const st = fs.statSync(input);
    let single = null;
    if (st.isFile()) {
      if (!MD_EXT.test(input)) {
        console.error(`不是 .md 文件：${input}`);
        process.exit(1);
      }
      single = input;
    } else if (!st.isDirectory()) {
      console.error(`不是文件夹也不是 .md 文件：${input}`);
      process.exit(1);
    }
    const dir = single ? path.dirname(single) : input;

    let recursive = o.recursive;
    if (interactive && !single) recursive = yes(await rl.question('包含子文件夹里的 .md 吗？(y/N)：'));

    const files = single ? [single] : collectMarkdown(dir, recursive);
    if (!files.length) {
      console.log(`\n${dir} 下没有找到 .md 文件。`);
      return;
    }

    if (single) {
      console.log(`\n待转换：${path.basename(single)}`);
    } else {
      console.log(`\n找到 ${files.length} 个 Markdown 文件：`);
      files.slice(0, 10).forEach((f, i) => console.log(`  ${i + 1}. ${path.relative(dir, f)}`));
      if (files.length > 10) console.log(`  … 其余 ${files.length - 10} 个`);
    }

    let out = o.out;
    if (interactive) {
      const a = cleanPath(await rl.question('\n输出到哪个文件夹？（回车 = 与源文件同目录）：'));
      if (a) out = a;
    }
    if (out) out = path.resolve(out);

    let force = o.force;
    if (interactive) force = yes(await rl.question('已存在的 .docx 要覆盖吗？(y/N)：'));

    if (interactive && !yes(await rl.question('\n开始转换？(Y/n)：'))) {
      console.log('已取消，未做任何改动。');
      return;
    }

    const total = files.length;
    const pad = String(total).length;
    let ok = 0;
    let skipped = 0;
    const failed = [];
    const layoutWarn = [];
    const started = Date.now();

    for (let i = 0; i < total; i++) {
      const src = files[i];
      const tag = `[${String(i + 1).padStart(pad)}/${total}]`;
      const dest = computeDest(src, dir, out);
      const r = await convertOne({
        pandoc: o.pandoc,
        src,
        dest,
        reference: o.reference,
        conflict: o.conflict,
        format: o.format !== false,
      });
      if (r.status === 'ok') {
        const rel = path.relative(dir, r.dest);
        const note = r.layout ? `   · ${describeLayout(r.layout)}` : '';
        console.log(`${tag} OK  ${String(r.kb.toFixed(1)).padStart(7)} KB  ${rel}${r.renamed ? '   （已重命名，未覆盖旧的）' : ''}${note}`);
        if (r.layout && !r.layout.ok) layoutWarn.push({ src, msg: r.layout.msg });
        ok++;
      } else if (r.status === 'skipped') {
        console.log(`${tag} 跳过（已存在）  ${path.basename(dest)}`);
        skipped++;
      } else {
        console.log(`${tag} 失败  ${path.basename(src)}`);
        failed.push({ src, msg: r.msg });
      }
    }

    const secs = ((Date.now() - started) / 1000).toFixed(1);
    console.log(`\n=== 完成：成功 ${ok} · 跳过 ${skipped} · 失败 ${failed.length} · 用时 ${secs}s ===`);
    if (out) console.log(`输出目录：${out}`);

    // 只回写路径类：界面里的开关（递归/覆盖）由界面自己拥有，命令行不去覆盖它
    rememberConfig({ lastDir: dir, out: out || '', reference: o.reference || '' });
    if (layoutWarn.length) {
      console.log('\n排版没做上的（文件已生成，可以到 Word 里手动排）：');
      layoutWarn.forEach((f) => console.log(`  ${path.relative(dir, f.src)}  →  ${f.msg}`));
    }
    if (failed.length) {
      console.log('\n失败明细：');
      failed.forEach((f) => console.log(`  ${path.relative(dir, f.src)}  →  ${f.msg}`));
      process.exitCode = 1;
    }
    if (skipped && !force) console.log('（要覆盖已存在的文件，加 -f 或回答 y）');
  } finally {
    rl.close();
  }
}

/* --------------------------------- 入口 ------------------------------- */

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) return usage();

  // 判定顺序：显式开关 > 界面前提参数（--no-open / --port）> 脚本化意图（-y 或 stdin 不是终端）> 默认界面
  const mode = o.cli ? 'cli'
    : o.ui ? 'ui'
      : !o.open || o.port > 0 ? 'ui'
        : o.yes || !process.stdin.isTTY ? 'cli'
          : 'ui';

  if (mode === 'cli') return runCli(o);

  const { startUi } = await import('./md2docx-ui.mjs');
  await startUi({
    dir: path.resolve(cleanPath(o.dir) || HERE),
    out: o.out ? path.resolve(cleanPath(o.out)) : '',
    reference: o.reference ? path.resolve(cleanPath(o.reference)) : '',
    pandoc: o.pandoc,
    recursive: o.recursive,
    force: o.force,
    port: o.port,
    open: o.open,
    stay: o.stay,
    format: o.format,
  });
}

// 只有作为入口直接运行时才启动；被 import（界面服务 / 自检脚本）时只导出工具函数，不得自己跑一遍
const isEntry = !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntry) {
  main().catch((e) => {
    console.error('出错：', e.message);
    process.exit(1);
  });
}