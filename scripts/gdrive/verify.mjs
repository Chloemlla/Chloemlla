/**
 * 复验：从目标账号重新列举整个目录树，与 manifest.json 逐文件夹对比
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apiRetry } from './lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tree = JSON.parse(fs.readFileSync(path.join(HERE, 'manifest.json'), 'utf8'));
const ledger = JSON.parse(fs.readFileSync(path.join(HERE, 'ledger.json'), 'utf8'));
const FIELDS = 'items(id,title,mimeType,fileSize),nextPageToken';

async function listAll(folderId) {
  const out = []; let token = null;
  do {
    const q = encodeURIComponent(`'${folderId}' in parents and trashed=false`);
    let url = `/drive/v2internal/files?q=${q}&fields=${encodeURIComponent(FIELDS)}&maxResults=1000&supportsAllDrives=true`;
    if (token) url += `&pageToken=${encodeURIComponent(token)}`;
    const r = await apiRetry(url);
    if (r.status !== 200) throw new Error(`list ${folderId} -> ${r.status}`);
    out.push(...(r.json.items || []));
    token = r.json.nextPageToken || null;
  } while (token);
  return out;
}

// 源侧：每个源文件夹应该有的子项（按 title 计数）
const srcCount = new Map(); // source folder id -> {files: Map(title->n), folders: Map(title->n)}
for (const f of tree.folders) srcCount.set(f.id, { files: new Map(), folders: new Map() });
for (const f of tree.files) {
  const c = srcCount.get(f.parentId); if (!c) continue;
  c.files.set(f.title, (c.files.get(f.title) || 0) + 1);
}
for (const f of tree.folders) {
  if (!f.parentId) continue;
  const c = srcCount.get(f.parentId); if (!c) continue;
  c.folders.set(f.title, (c.folders.get(f.title) || 0) + 1);
}

let problems = 0, checkedFolders = 0, checkedFiles = 0;
const queue = [{ src: tree.root.id, dst: ledger.root, rel: '' }];
while (queue.length) {
  const { src, dst, rel } = queue.shift();
  const dstKids = await listAll(dst);
  checkedFolders++;
  const dstFiles = new Map(), dstFolders = new Map();
  for (const k of dstKids) {
    const m = k.mimeType === 'application/vnd.google-apps.folder' ? dstFolders : dstFiles;
    m.set(k.title, (m.get(k.title) || 0) + 1);
  }
  // expected: 源子项 + 已知的源侧失败项（跳过）
  const exp = srcCount.get(src) || { files: new Map(), folders: new Map() };
  const missingFiles = [], missingFolders = [];
  for (const [t, n] of exp.files) {
    const have = dstFiles.get(t) || 0;
    if (have < n) missingFiles.push(`${t} (需${n} 实${have})`);
  }
  for (const [t, n] of exp.folders) {
    const have = dstFolders.get(t) || 0;
    if (have < n) missingFolders.push(`${t} (需${n} 实${have})`);
  }
  const unexpected = [...dstFiles.keys()].filter(t => !exp.files.has(t));
  if (missingFiles.length || missingFolders.length || unexpected.length) {
    problems++;
    console.log(`\n[差异] ${rel || '(根)'}`);
    for (const m of missingFiles) console.log(`   缺文件: ${m}`);
    for (const m of missingFolders) console.log(`   缺目录: ${m}`);
    for (const u of unexpected) console.log(`   多出文件: ${u}`);
  }
  checkedFiles += dstKids.filter(k => k.mimeType !== 'application/vnd.google-apps.folder').length;

  // 逐个下钻：按源文件夹 id 与目标同名文件夹配对
  const srcFolders = tree.folders.filter(f => f.parentId === src);
  for (const sf of srcFolders) {
    const did = ledger.folders[sf.id];
    if (!did) { console.log(`  [跳过] 目标无对应文件夹: ${sf.title}`); continue; }
    queue.push({ src: sf.id, dst: did, rel: sf.rel });
  }
}

console.log(`\n复验: 检查 ${checkedFolders} 个文件夹 / 目标侧文件 ${checkedFiles} 个 / 源文件 ${tree.files.length} 个 / 差异文件夹 ${problems} 个`);
console.log(`目标根 folderId: ${ledger.root}  →  https://drive.google.com/drive/folders/${ledger.root}`);
