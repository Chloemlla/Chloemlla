/**
 * 清理重复副本：目标树上同一文件夹内同名文件多于源侧数量的，把不在账本里的多余副本移入回收站
 * 用法: node cleanup.mjs [--dry-run]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apiRetry } from './lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tree = JSON.parse(fs.readFileSync(path.join(HERE, 'manifest.json'), 'utf8'));
const ledger = JSON.parse(fs.readFileSync(path.join(HERE, 'ledger.json'), 'utf8'));
const dryRun = process.argv.includes('--dry-run');
const FIELDS = 'items(id,title,mimeType),nextPageToken';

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

// 源侧每个文件夹的同名文件期望数量
const expected = new Map();
for (const f of tree.files) {
  if (!expected.has(f.parentId)) expected.set(f.parentId, new Map());
  const m = expected.get(f.parentId);
  m.set(f.title, (m.get(f.title) || 0) + 1);
}
// 账本里已登记的正式副本 id
const canonical = new Set(Object.values(ledger.files).filter(x => x.done).map(x => x.destId));

let removed = 0;
for (const sf of tree.folders) {
  const did = ledger.folders[sf.id];
  if (!did) continue;
  const kids = (await listAll(did)).filter(k => k.mimeType !== 'application/vnd.google-apps.folder');
  const exp = expected.get(sf.id) || new Map();
  const byTitle = new Map();
  for (const k of kids) {
    if (!byTitle.has(k.title)) byTitle.set(k.title, []);
    byTitle.get(k.title).push(k);
  }
  for (const [title, arr] of byTitle) {
    const want = exp.get(title) || 0;
    if (arr.length <= want) continue;
    const keepIds = new Set(arr.filter(k => canonical.has(k.id)).map(k => k.id));
    // 目标：保留 want 个，优先保留账本登记的正式副本
    const kept = arr.filter(k => keepIds.has(k.id)).slice(0, want);
    const keptSet = new Set(kept.map(k => k.id));
    const drop = arr.filter(k => !keptSet.has(k.id)).slice(0, arr.length - want);
    console.log(`[${sf.rel || '(根)'}] ${title}\n    同名 ${arr.length} 个，期望 ${want}，删除 ${drop.length} 个`);
    for (const k of drop) {
      if (dryRun) { console.log(`    [dry] trash ${k.id}`); continue; }
      const r = await apiRetry(`/drive/v2internal/files/${k.id}?supportsAllDrives=true`, { method: 'DELETE' });
      console.log(`    ${r.status === 200 || r.status === 204 ? '已回收' : '失败 ' + r.status} ${k.id} ${title}`);
      if (r.status === 200 || r.status === 204) removed++;
    }
  }
}
console.log(`\n清理完成：移入回收站 ${removed} 个`);
