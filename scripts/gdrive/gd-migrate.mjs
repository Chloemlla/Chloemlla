/**
 * Google Drive 文件夹整体转存（源文件夹 → 目标账号 My Drive）
 * 认证：浏览器 cookies + SAPISIDHASH（无需 OAuth 客户端）
 * 用法：
 *   node gd-migrate.mjs scan                 # 递归扫描源文件夹，写 manifest.json
 *   node gd-migrate.mjs plan                 # 打印清单摘要
 *   node gd-migrate.mjs run [--dry-run]      # 建文件夹 + 服务端复制文件
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, apiRetry } from './lib.mjs';

function cliValue(name) {
  const i = process.argv.indexOf(name);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

// 要转存的源文件夹 ID（分享链接里 folders/<ID> 那一段）；不写死，必须显式提供。
export const SRC_ROOT = process.env.GD_SRC || cliValue('--src') || '';
if (!SRC_ROOT) {
  console.error('缺少源文件夹 ID：用 GD_SRC=<folderId> 或 --src <folderId> 指定。');
  process.exit(2);
}
const HERE = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST = path.join(HERE, 'manifest.json');
const LEDGER = path.join(HERE, 'ledger.json');
const COPY_EXT = 'W1s5MDEsMCxudWxsLG51bGwsMCxudWxsLG51bGwsbnVsbCxudWxsLG51bGwsbnVsbCxbMl1dXQ==';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const FIELDS = 'items(id,title,mimeType,fileSize,shortcutDetails(targetId,targetMimeType),modifiedDate,owners(emailAddress),capabilities(canCopy,canDownload)),nextPageToken';

async function listChildren(folderId) {
  const out = []; let token = null; let page = 0;
  do {
    const q = encodeURIComponent(`'${folderId}' in parents and trashed=false`);
    let url = `/drive/v2internal/files?q=${q}&fields=${encodeURIComponent(FIELDS)}&maxResults=1000&supportsAllDrives=true`;
    if (token) url += `&pageToken=${encodeURIComponent(token)}`;
    const r = await apiRetry(url);
    if (r.status !== 200) throw new Error(`list ${folderId} -> ${r.status} ${(r.text || '').slice(0, 300)}`);
    const items = r.json.items || [];
    out.push(...items);
    token = r.json.nextPageToken || null;
    page++;
  } while (token && page < 200);
  return out;
}

async function getMeta(id) {
  const fields = 'id,title,mimeType,fileSize,owners(emailAddress),shortcutDetails(targetId,targetMimeType),modifiedDate';
  const r = await apiRetry(`/drive/v2internal/files/${id}?fields=${encodeURIComponent(fields)}&supportsAllDrives=true`);
  if (r.status !== 200) throw new Error(`meta ${id} -> ${r.status}`);
  return r.json;
}

async function scan() {
  const root = await getMeta(SRC_ROOT);
  const tree = { root, folders: [], files: [] };
  const queue = [{ meta: root, rel: '' }];
  while (queue.length) {
    const { meta, rel } = queue.shift();
    tree.folders.push({ id: meta.id, title: meta.title, rel, parentId: meta.parentId ?? null });
    const kids = await listChildren(meta.id);
    for (const k of kids) {
      const krel = rel ? `${rel}/${k.title}` : k.title;
      if (k.mimeType === 'application/vnd.google-apps.folder') {
        queue.push({ meta: { ...k, parentId: meta.id }, rel: krel });
      } else {
        tree.files.push({
          id: k.id, title: k.title, rel: krel, mimeType: k.mimeType,
          size: Number(k.fileSize || 0), parentId: meta.id,
          canCopy: k.capabilities?.canCopy !== false,
          owner: k.owners?.[0]?.emailAddress || null,
          shortcut: k.shortcutDetails || null,
          modifiedDate: k.modifiedDate || null,
        });
      }
    }
    console.log(`  扫描 ${rel || '(根)'} → ${kids.length} 项`);
  }
  fs.writeFileSync(MANIFEST, JSON.stringify(tree, null, 2));
  return tree;
}

function summarize(tree) {
  const byType = {};
  let total = 0;
  for (const f of tree.files) {
    byType[f.mimeType] = byType[f.mimeType] || { n: 0, bytes: 0 };
    byType[f.mimeType].n++; byType[f.mimeType].bytes += f.size; total += f.size;
  }
  console.log(`源文件夹: ${tree.root.title}  (${tree.root.id})`);
  console.log(`子文件夹: ${tree.folders.length}  文件: ${tree.files.length}  总大小: ${(total / 1048576).toFixed(2)} MB`);
  for (const [t, v] of Object.entries(byType).sort((a, b) => b[1].n - a[1].n))
    console.log(`  ${t}  x${v.n}  ${(v.bytes / 1048576).toFixed(2)} MB`);
  const nocopy = tree.files.filter(f => !f.canCopy);
  if (nocopy.length) console.log(`  不可复制(canCopy=false): ${nocopy.length}`);
  const sc = tree.files.filter(f => f.shortcut);
  if (sc.length) console.log(`  含快捷方式: ${sc.length}`);
}

function loadLedger() {
  if (!fs.existsSync(LEDGER)) return { root: null, folders: {}, files: {} };
  return JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
}
function saveLedger(l) { fs.writeFileSync(LEDGER, JSON.stringify(l, null, 2)); }

async function withRetry(fn, label) {
  let delay = 1000;
  for (let i = 0; i < 6; i++) {
    try {
      const r = await fn();
      if (r && r.status >= 200 && r.status < 300) return r;
      if (r && [429, 500, 502, 503, 504].includes(r.status)) { /* 可重试 */ }
      else return r;
    } catch (e) { if (i === 5) throw e; }
    await sleep(delay); delay = Math.min(delay * 2, 30000);
    console.log(`    重试 ${label} #${i + 1}`);
  }
  throw new Error(`重试耗尽: ${label}`);
}

async function createFolder(title, parentId) {
  const r = await withRetry(() => api('/drive/v2internal/files?supportsAllDrives=true&fields=id,title', {
    method: 'POST', body: { title, mimeType: 'application/vnd.google-apps.folder', parents: parentId ? [{ id: parentId }] : [] },
  }), `mkdir ${title}`);
  if (r.status !== 200) throw new Error(`mkdir ${title} -> ${r.status} ${(r.text || '').slice(0, 300)}`);
  return r.json;
}

async function copyFile(f, destParentId, newTitle) {
  const body = { title: newTitle ?? f.title, parents: [{ id: destParentId }] };
  const q = 'openDrive=false&reason=901&syncType=0&errorRecovery=false&convert=false&supportsTeamDrives=true&fields=id,title,parents,fileSize';
  return withRetry(() => api(`/drive/v2internal/files/${f.id}/copy?${q}`, {
    method: 'POST', body, extraHeaders: { 'x-goog-ext-525001598-jspb': COPY_EXT },
  }), `copy ${f.title}`);
}

async function run({ dryRun }) {
  const tree = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  const ledger = loadLedger();
  const rootName = process.env.GD_ROOT_NAME || tree.root.title;
  console.log(`目标账号根目录新建文件夹: ${rootName}${dryRun ? ' (dry-run)' : ''}`);

  if (!ledger.root) {
    if (dryRun) { ledger.root = 'DRYRUN'; } else {
      const d = await createFolder(rootName, null);
      ledger.root = d.id; saveLedger(ledger);
      console.log(`  OK 根文件夹 ${rootName} → ${d.id}`);
    }
  }
  ledger.folders[tree.root.id] = ledger.root;

  // 1) 建文件夹（父先于子；同名文件夹按 id 区分，不按路径）
  for (const f of tree.folders) {
    if (f.id === tree.root.id || ledger.folders[f.id]) continue;
    const parentId = ledger.folders[f.parentId] ?? ledger.root;
    if (dryRun) { console.log(`  [dry] mkdir ${f.rel || '(根)'}`); continue; }
    const d = await createFolder(f.title, parentId);
    ledger.folders[f.id] = d.id; saveLedger(ledger);
    console.log(`  OK 文件夹 ${f.rel || '(根)'} → ${d.id}`);
    await sleep(120);
  }

  // 2) 复制文件
  let ok = 0, skip = 0, fail = 0;
  const failures = [];
  for (const f of tree.files) {
    if (ledger.files[f.id]?.done) { skip++; continue; }
    const parentId = ledger.folders[f.parentId] ?? ledger.root;
    const parentRel = f.rel.includes('/') ? f.rel.slice(0, f.rel.lastIndexOf('/')) : '';
    if (!f.canCopy) { failures.push({ ...f, reason: 'canCopy=false' }); fail++; console.log(`  X 跳过(无复制权限) ${f.rel}`); continue; }
    if (dryRun) { console.log(`  [dry] copy ${f.rel} → ${parentRel || '根'}`); continue; }
    const r = await copyFile(f, parentId);
    if (r.status === 200 && r.json?.id) {
      ledger.files[f.id] = { done: true, destId: r.json.id, rel: f.rel, at: new Date().toISOString() };
      saveLedger(ledger); ok++;
      console.log(`  OK ${f.rel}${f.size ? ` (${(f.size / 1048576).toFixed(1)}MB)` : ''}`);
    } else {
      const reason = (r.text || '').slice(0, 240);
      ledger.files[f.id] = { done: false, rel: f.rel, status: r.status, error: reason, at: new Date().toISOString() };
      saveLedger(ledger); fail++; failures.push({ ...f, reason });
      console.log(`  X ${f.rel} → HTTP ${r.status} ${reason}`);
    }
    await sleep(180);
  }
  console.log(`\n完成: 成功 ${ok}  已存在 ${skip}  失败 ${fail}  / 共 ${tree.files.length}`);
  if (failures.length) {
    fs.writeFileSync(path.join(HERE, 'failures.json'), JSON.stringify(failures, null, 2));
    console.log('失败明细 → failures.json');
  }
}

const cmd = process.argv[2] || 'plan';
const dryRun = process.argv.includes('--dry-run');
if (cmd === 'scan') {
  const t = await scan(); summarize(t);
} else if (cmd === 'plan') {
  if (!fs.existsSync(MANIFEST)) { console.log('先跑 scan'); process.exit(1); }
  summarize(JSON.parse(fs.readFileSync(MANIFEST, 'utf8')));
} else if (cmd === 'run') {
  await run({ dryRun });
} else { console.log('用法: scan | plan | run [--dry-run]'); }
