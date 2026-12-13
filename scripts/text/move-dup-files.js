#!/usr/bin/env node
// 把文件名以 (1)、(2) 等重复副本后缀结尾的文件移动到子文件夹。
// 用法: node move-dup-files.js <目录> [--dest 重复文件] [--recursive] [--dry-run]

const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const positional = args.filter((a) => !a.startsWith('--'));

const destIndex = args.indexOf('--dest');
const destName = destIndex !== -1 ? args[destIndex + 1] : '重复文件';
const targetDir = positional.filter((a) => a !== destName)[0];

if (!targetDir) {
  console.error('用法: node move-dup-files.js <目录> [--dest 重复文件] [--recursive] [--dry-run]');
  process.exit(1);
}

const recursive = flags.has('--recursive');
const dryRun = flags.has('--dry-run');
const destDir = path.resolve(targetDir, destName);
const DUP_SUFFIX = /\(\d+\)$/;

function collect(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (recursive && path.resolve(full) !== destDir) found.push(...collect(full));
    } else if (entry.isFile() && DUP_SUFFIX.test(path.basename(entry.name, path.extname(entry.name)))) {
      found.push(full);
    }
  }
  return found;
}

const files = collect(path.resolve(targetDir));
if (files.length === 0) {
  console.log('没有找到重复副本文件。');
  process.exit(0);
}

if (!dryRun) fs.mkdirSync(destDir, { recursive: true });

let moved = 0;
let skipped = 0;
for (const file of files) {
  const target = path.join(destDir, path.basename(file));
  if (fs.existsSync(target)) {
    console.log(`跳过(目标已存在): ${path.basename(file)}`);
    skipped++;
    continue;
  }
  if (dryRun) {
    console.log(`将移动: ${path.basename(file)}`);
  } else {
    fs.renameSync(file, target);
    console.log(`已移动: ${path.basename(file)}`);
  }
  moved++;
}

console.log(`\n${dryRun ? '预演' : '完成'}: ${moved} 个${dryRun ? '待移动' : '已移动'}, ${skipped} 个跳过 -> ${destDir}`);
