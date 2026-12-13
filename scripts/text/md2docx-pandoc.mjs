#!/usr/bin/env node
/**
 * md2docx.mjs —— 交互式把文件夹里的 Markdown 批量转成 Word (.docx)
 *
 * 依赖：pandoc（未装则 `scoop install pandoc`）
 *
 * 用法：
 *   node md2docx-pandoc.mjs                         交互模式：逐项询问
 *   node md2docx-pandoc.mjs "D:\path\to\dir"        指定目录，其余仍会问
 *   node md2docx-pandoc.mjs <dir> -o <out> -r -f -y 指定目录/输出，递归、覆盖、免确认
 *
 * 选项：
 *   -o, --out <dir>    输出目录（默认与源文件同目录；指定时保持相对子目录结构）
 *   -r, --recursive    递归子目录
 *   -f, --force        覆盖已存在的 .docx
 *   -y, --yes          跳过全部询问，直接执行
 *   --reference <f>    pandoc 参考样式文档（--reference-doc，用于统一中文字体/标题样式）
 *   -h, --help         显示帮助
 *
 * 环境变量：MD2DOCX_DIR / MD2DOCX_OUT / MD2DOCX_PANDOC
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const CONFIG = {
  dir: process.env.MD2DOCX_DIR || HERE,
  out: process.env.MD2DOCX_OUT || '',
  pandoc: process.env.MD2DOCX_PANDOC || 'pandoc',
  recursive: false,
  force: false,
  yes: false,
  reference: '',
  help: false,
};

function parseArgs(argv) {
  const o = { ...CONFIG, positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-o' || a === '--out') o.out = argv[++i] ?? '';
    else if (a === '-r' || a === '--recursive') o.recursive = true;
    else if (a === '-f' || a === '--force') o.force = true;
    else if (a === '-y' || a === '--yes') o.yes = true;
    else if (a === '--reference') o.reference = argv[++i] ?? '';
    else if (a === '-h' || a === '--help') o.help = true;
    else if (!a.startsWith('-')) o.positional.push(a);
  }
  if (o.positional[0]) o.dir = o.positional[0];
  return o;
}

const cleanPath = (s) => s.trim().replace(/^["']+/, '').replace(/["']+$/, '').trim();

function usage() {
  console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0].replace(/^#!.*\n/, ''));
}

function pandocVersion(bin) {
  const r = spawnSync(bin, ['--version'], { encoding: 'utf8' });
  if (r.error || r.status !== 0) return null;
  return (r.stdout || '').split('\n')[0].trim();
}

function collectMarkdown(dir, recursive) {
  const found = [];
  const walk = (d) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (recursive) walk(p); }
      else if (e.isFile() && /\.md$/i.test(e.name)) found.push(p);
    }
  };
  walk(dir);
  return found.sort();
}

const yes = (s) => /^y(es)?$/i.test(s.trim());

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) return usage();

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

    let dir = o.dir;
    if (interactive) {
      const a = cleanPath(await rl.question(`要转换的文件夹（可直接拖拽）\n[${dir}]：`));
      if (a) dir = a;
    }
    dir = path.resolve(dir);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      console.error(`目录不存在：${dir}`);
      process.exit(1);
    }

    let recursive = o.recursive;
    if (interactive) recursive = yes(await rl.question('包含子文件夹里的 .md 吗？(y/N)：'));

    const files = collectMarkdown(dir, recursive);
    if (!files.length) {
      console.log(`\n${dir} 下没有找到 .md 文件。`);
      return;
    }

    console.log(`\n找到 ${files.length} 个 Markdown 文件：`);
    files.slice(0, 10).forEach((f, i) => console.log(`  ${i + 1}. ${path.relative(dir, f)}`));
    if (files.length > 10) console.log(`  … 其余 ${files.length - 10} 个`);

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
    const extra = o.reference ? [`--reference-doc=${o.reference}`] : [];
    let ok = 0;
    let skipped = 0;
    const failed = [];
    const started = Date.now();

    for (let i = 0; i < total; i++) {
      const src = files[i];
      const tag = `[${String(i + 1).padStart(pad)}/${total}]`;
      const dest = out
        ? path.join(out, path.relative(dir, src).replace(/\.md$/i, '.docx'))
        : src.replace(/\.md$/i, '.docx');

      if (!force && fs.existsSync(dest)) {
        console.log(`${tag} 跳过（已存在）  ${path.basename(dest)}`);
        skipped++;
        continue;
      }

      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const r = spawnSync(o.pandoc, [src, '-o', dest, ...extra], { encoding: 'utf8' });
      if (r.status === 0 && fs.existsSync(dest)) {
        const kb = (fs.statSync(dest).size / 1024).toFixed(1);
        console.log(`${tag} OK  ${kb.padStart(7)} KB  ${path.relative(dir, dest)}`);
        ok++;
      } else {
        const msg = (r.stderr || r.error?.message || `退出码 ${r.status}`).trim().split('\n')[0];
        console.log(`${tag} 失败  ${path.basename(src)}`);
        failed.push({ src, msg });
      }
    }

    const secs = ((Date.now() - started) / 1000).toFixed(1);
    console.log(`\n=== 完成：成功 ${ok} · 跳过 ${skipped} · 失败 ${failed.length} · 用时 ${secs}s ===`);
    if (out) console.log(`输出目录：${out}`);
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

main().catch((e) => {
  console.error('出错：', e.message);
  process.exit(1);
});
