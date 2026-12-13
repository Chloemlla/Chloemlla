/**
 * 从 manifest.json + ledger.json 生成人读文件清单
 * 输出: 文件清单.txt (按目录树) 与 文件清单.csv
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tree = JSON.parse(fs.readFileSync(path.join(HERE, 'manifest.json'), 'utf8'));
const ledgerPath = path.join(HERE, 'ledger.json');
const ledger = fs.existsSync(ledgerPath) ? JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) : { folders: {}, files: {} };

const mb = n => n >= 1048576 ? `${(n / 1048576).toFixed(1)}MB` : n >= 1024 ? `${(n / 1024).toFixed(1)}KB` : `${n}B`;
const state = f => ledger.files[f.id]?.done ? '已转存' : (f.canCopy === false ? '跳过(源侧不可复制)' : (ledger.files[f.id] ? `失败(${ledger.files[f.id].status || ''})` : '未处理'));

const byParent = new Map();
for (const f of tree.folders) {
  const p = f.id === tree.root.id ? null : (f.parentId ?? null);
  if (!byParent.has(p)) byParent.set(p, { folders: [], files: [] });
  byParent.get(p).folders.push(f);
}
for (const f of tree.files) {
  if (!byParent.has(f.parentId)) byParent.set(f.parentId, { folders: [], files: [] });
  byParent.get(f.parentId).files.push(f);
}

const lines = [];
const csv = ['相对路径,文件名,类型,大小(字节),状态,源ID,目标ID'];
let nF = 0, nOk = 0, bytes = 0;

function walk(folderId, prefix) {
  const node = byParent.get(folderId) || { folders: [], files: [] };
  const fs_ = [...node.folders].sort((a, b) => a.title.localeCompare(b.title, 'zh'));
  const fi = [...node.files].sort((a, b) => a.title.localeCompare(b.title, 'zh'));
  for (const d of fs_) {
    lines.push(`${prefix}[目录] ${d.title}/`);
    walk(d.id, prefix + '  ');
  }
  for (const f of fi) {
    const rel = f.rel;
    lines.push(`${prefix}${f.title}  (${mb(f.size)}, ${f.mimeType})  [${state(f)}]`);
    csv.push([rel, f.title, f.mimeType, f.size, state(f), f.id, ledger.files[f.id]?.destId || '']
      .map(v => `"${String(v).replace(/"/g, '""')}"`).join(','));
    nF++; bytes += f.size;
    if (ledger.files[f.id]?.done) nOk++;
  }
}

lines.push(`源文件夹: ${tree.root.title} (${tree.root.id})`);
lines.push(`目标根 folderId: ${ledger.root || '(未创建)'}`);
lines.push('');
walk(tree.root.id, '');

const head = [`共 ${nF} 个文件 / ${tree.folders.length - 1} 个子文件夹 / ${mb(bytes)}`, `已转存 ${nOk} 个`, ''].join('\n');
fs.writeFileSync(path.join(HERE, '文件清单.txt'), head + '\n' + lines.join('\n') + '\n');
fs.writeFileSync(path.join(HERE, '文件清单.csv'), '﻿' + csv.join('\n') + '\n');
console.log(`文件 ${nF}，已转存 ${nOk}，总 ${mb(bytes)}`);
console.log(`→ 文件清单.txt / 文件清单.csv`);
