#!/usr/bin/env node
/**
 * B 站下载音频批量重命名：把「UP 主标题 + 《曲名》」压成「序号-曲名」。
 *
 * 典型输入（bili-download.js 下载合集后得到的文件名）：
 *   103-“前奏很不错，但高潮更好听！！”｜｜《Parachute》.m4a
 * 重命名后：
 *   103-Parachute.m4a
 *
 * 规则：
 *   1. 序号取文件名开头的「数字-」，原样保留（连字符支持 - 与全角 －）；
 *   2. 曲名取《》里的内容；没有《》时退回「按 ｜ / ｜｜ 切开后的第一段」
 *      （例如 `17-playlist ｜｜ 适合infj⧸学习⧸…` → `17-playlist.m4a`）；
 *   3. 末尾空白与 Windows 非法字符（\ / : * ? " < > |）会被剔除；
 *   4. 已经符合「序号-曲名」形态的文件算「无需改动」，可以反复跑（幂等）；
 *   5. 目标名冲突（大小写不敏感，适配 Windows）或目标已存在时**整批中止**，一个文件都不动。
 *
 * 用法：
 *   node bili-rename.js "<目录>"                 # 只预览，不落盘（默认）
 *   node bili-rename.js "<目录>" --apply         # 真正重命名
 *   node bili-rename.js "<目录>" --recursive     # 连子目录一起
 *   node bili-rename.js "<目录>" --ext m4a,mp3   # 只处理指定扩展名
 *
 * 退出码：0 正常（含无改动）；1 参数错误；2 存在冲突/目标已存在，未做任何修改。
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_AUDIO_EXT = ['.m4a', '.mp3', '.flac', '.wav', '.aac', '.ogg', '.opus', '.wma'];

const USAGE = `用法: node bili-rename.js "<目录>" [--apply] [--recursive] [--ext m4a,mp3]

  --apply      真正执行重命名（默认只预览）
  --dry-run    显式预览（默认行为，方便脚本里写死）
  --recursive  递归处理子目录
  --ext        只处理这些扩展名，逗号分隔（默认 ${DEFAULT_AUDIO_EXT.join(',')}）
  --help       显示本帮助`;

function parseArgs(argv) {
  const options = {
    target: '',
    apply: false,
    recursive: false,
    ext: DEFAULT_AUDIO_EXT.slice(),
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') options.apply = true;
    else if (arg === '--dry-run') options.apply = false;
    else if (arg === '--recursive' || arg === '-r') options.recursive = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--ext') {
      const raw = argv[i + 1];
      if (!raw) throw new Error('--ext 后面要跟扩展名，例如 --ext m4a,mp3');
      i += 1;
      options.ext = raw
        .split(/[,;、\s]+/)
        .map((item) => item.trim())
        .filter(Boolean)
        .map((item) => (item.startsWith('.') ? item.toLowerCase() : `.${item.toLowerCase()}`));
    } else if (arg.startsWith('--')) {
      throw new Error(`未知参数: ${arg}`);
    } else if (!options.target) {
      options.target = arg;
    } else {
      throw new Error(`多余的参数: ${arg}`);
    }
  }
  return options;
}

const NUMBER_PREFIX = /^(\d+)[-－]\s*(.*)$/;
const TITLE_IN_BRACKETS = /《([^》]+)》/;
// Windows 文件名非法字符 + 控制字符。
const INVALID_NAME_CHARS = /[\/:*?"<>|\x00-\x1f]/g;

/** 从「序号之后的部分」推出曲名；推不出时返回空串。 */
function extractTitle(rest) {
  const bracketed = TITLE_IN_BRACKETS.exec(rest);
  if (bracketed) return bracketed[1];
  // 没有《》：按竖线切开取第一段（UP 主的宣传语通常在竖线之前）。
  const parts = rest.split(/[｜|]+/).map((part) => part.trim()).filter(Boolean);
  return parts.length > 0 ? parts[0] : rest.trim();
}

function sanitizeTitle(title) {
  return String(title).replace(INVALID_NAME_CHARS, '').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '');
}

/** 返回 { next, reason }；next 与原名相同表示无需改动。 */
function computeNewName(fileName) {
  const ext = path.extname(fileName);
  const stem = fileName.slice(0, fileName.length - ext.length);
  const matched = NUMBER_PREFIX.exec(stem);
  if (!matched) return { next: fileName, reason: 'no-number-prefix' };

  const number = matched[1];
  const title = sanitizeTitle(extractTitle(matched[2]));
  if (!title) return { next: fileName, reason: 'empty-title' };

  const next = `${number}-${title}${ext}`;
  return { next, reason: next === fileName ? 'already-renamed' : 'rename' };
}

function collectFiles(dir, recursive) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (recursive) files.push(...collectFiles(full, recursive));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    console.error(USAGE);
    process.exit(1);
  }

  if (options.help || !options.target) {
    console.log(USAGE);
    process.exit(options.help ? 0 : 1);
  }

  const targetDir = path.resolve(options.target);
  if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
    console.error(`目录不存在: ${targetDir}`);
    process.exit(1);
  }

  const extSet = new Set(options.ext);
  const files = collectFiles(targetDir, options.recursive)
    .filter((file) => extSet.has(path.extname(file).toLowerCase()))
    .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN', { numeric: true }));

  if (files.length === 0) {
    console.log(`没有找到音频文件（扩展名: ${options.ext.join(', ')}）: ${targetDir}`);
    process.exit(0);
  }

  const plan = [];
  let unchanged = 0;
  let skipped = 0;
  for (const file of files) {
    const dir = path.dirname(file);
    const name = path.basename(file);
    const { next, reason } = computeNewName(name);
    if (reason === 'rename') plan.push({ dir, from: name, to: next });
    else if (reason === 'already-renamed') unchanged += 1;
    else {
      skipped += 1;
      console.log(`跳过(${reason}): ${path.relative(targetDir, file)}`);
    }
  }

  // 冲突检查：目标名在当前目录内重复，或目标文件已存在（大小写不敏感，适配 Windows）。
  const conflicts = [];
  const seen = new Map();
  for (const item of plan) {
    const key = `${item.dir.toLowerCase()}\u0000${item.to.toLowerCase()}`;
    if (seen.has(key)) conflicts.push(`${seen.get(key)} 与 ${item.from} 都会变成 ${item.to}`);
    else seen.set(key, item.from);
    const target = path.join(item.dir, item.to);
    if (fs.existsSync(target) && target !== path.join(item.dir, item.from)) {
      conflicts.push(`目标已存在: ${item.to}（来自 ${item.from}）`);
    }
  }

  if (!options.apply) {
    for (const item of plan) {
      const prefix = path.relative(targetDir, item.dir);
      console.log(`${prefix ? `${prefix}${path.sep}` : ''}${item.from}
    -> ${item.to}`);
    }
  }

  if (conflicts.length > 0) {
    console.log('\n发现命名冲突，已中止（一个文件都没动）：');
    for (const conflict of conflicts) console.log(`  - ${conflict}`);
    process.exit(2);
  }

  if (!options.apply) {
    console.log(`\n预览: ${plan.length} 个待重命名, ${unchanged} 个无需改动, ${skipped} 个跳过。`);
    console.log('确认无误后加 --apply 执行。');
    return;
  }

  let renamed = 0;
  for (const item of plan) {
    fs.renameSync(path.join(item.dir, item.from), path.join(item.dir, item.to));
    renamed += 1;
  }
  console.log(`完成: ${renamed} 个已重命名, ${unchanged} 个无需改动, ${skipped} 个跳过。`);
}

main();
