#!/usr/bin/env node
/**
 * verify-browser.mjs —— md2docx 界面的本机自检（无头 Chrome + CDP，零第三方依赖）
 *
 * 自己造一份夹具目录 → 起界面服务 → 真实浏览器里跑一遍
 * 「初始渲染 / 配置持久化 / 拖拽 → 上传 → 扫描 / 转换 / 清理工作副本」，
 * 逐项打印 PASS/FAIL，全过 exit 0，任一项失败 exit 1。
 *
 * 用法：node verify-browser.mjs [--chrome <浏览器exe>] [--port 8799] [--keep]
 *   --keep  保留夹具目录，便于人工翻看
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawn } from 'node:child_process';

const CHROME_CANDIDATES = [
  process.env.MD2DOCX_CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);

const argv = process.argv.slice(2);
const argOf = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const KEEP = argv.includes('--keep');
const PORT = Number(argOf('--port', 8799));
const CHROME = argOf('--chrome', CHROME_CANDIDATES.find((p) => fs.existsSync(p)) || '');
const DEBUG_PORT = PORT + 1000;
const DROP_ROOT = path.join(os.tmpdir(), 'md2docx-drop');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'md2docx-verify-'));
const HOME_RETRY = fs.mkdtempSync(path.join(os.tmpdir(), 'md2docx-verify-retry-'));
// 自检只动自己的夹具配置，不碰用户真实配置（必须在加载服务模块前设好）
const CFG_PATH = path.join(HOME, 'verify.config.json');
process.env.MD2DOCX_CONFIG = CFG_PATH;
const { startUi } = await import('./md2docx-ui.mjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
let failures = 0;

function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '   ' + detail : ''}`);
}

/* ------------------------------ 夹具 ------------------------------ */

function makeFixture() {
  const sub = path.join(HOME, 'sub');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(HOME, 'a.md'), '# 标题一\n\n中文段落，含**粗体**。\n\n| 列A | 列B |\n|---|---|\n| 1 | 2 |\n', 'utf8');
  fs.writeFileSync(path.join(HOME, 'b.md'), '# 标题二\n\n第二篇。\n', 'utf8');
  fs.writeFileSync(path.join(sub, 'c.md'), '# 子目录\n\n第三篇。\n', 'utf8');
  // 失败路径夹具：输出位置上放一个同名文件，导致建不了目标目录（确定性失败）
  const retry = HOME_RETRY;
  fs.writeFileSync(path.join(retry, 'blocker'), 'x', 'utf8');
  fs.writeFileSync(path.join(retry, 'bad.md'), '# 会被档住的文件\n\n正文。\n', 'utf8');
}

/* ---------------------------- CDP 客户端 ---------------------------- */

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.errors = [];
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) p.reject(new Error(m.error.message));
        else p.resolve(m.result);
      } else if (m.method === 'Runtime.exceptionThrown') {
        this.errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
      } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
        this.errors.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
      }
    };
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression, awaitPromise = false) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    }
    return r.result?.value;
  }

  async waitFor(expression, timeoutMs = 25000) {
    const until = Date.now() + timeoutMs;
    let lastErr = '';
    for (;;) {
      try {
        const v = await this.eval(expression);
        if (v) return v;
      } catch (e) {
        lastErr = e.message;   // 页面还在加载时元素可能还不存在，继续等
      }
      if (Date.now() > until) throw new Error(`等超时：${expression}${lastErr ? ' 最后一次错误: ' + lastErr.split('\n')[0] : ''}`);
      await sleep(300);
    }
  }
}

async function connect(port, url) {
  for (let i = 0; i < 80; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === 'page' && t.url.startsWith('http://127.0.0.1'));
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch { /* 还没起来 */ }
    await sleep(250);
  }
  throw new Error('连不上调试端口');
}

/* ------------------------------- 主流程 ------------------------------- */

let chrome = null;
let server = null;
let cdp = null;

async function main() {
  if (!CHROME) throw new Error('找不到 Chrome/Edge，可用 --chrome <路径> 或 MD2DOCX_CHROME 指定');
  makeFixture();

  const ui = await startUi({ dir: HOME, pandoc: 'pandoc', port: PORT, open: false, stay: true });
  server = ui.server;
  const url = `${ui.url}&version=pandoc&recursive=1`;   // 递归来自链接参数，不依赖当前配置状态

  const profile = path.join(os.tmpdir(), 'md2docx-cdp-' + Date.now());
  chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--window-size=1280,900',
    `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${profile}`, url,
  ], { stdio: 'ignore', windowsHide: true });

  const wsUrl = await connect(DEBUG_PORT, url);
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  cdp = new Cdp(ws);
  await cdp.send('Runtime.enable');

  /* 1. 初始渲染 */
  await cdp.waitFor(`(document.getElementById('statusText')?.textContent || '').includes('找到')`);
  const initState = await cdp.eval(`(function(){const o=document.getElementById('dropOverlay');
    return {hidden:o.hidden,display:getComputedStyle(o).display,
      files:document.getElementById('fileStats').textContent,
      main:document.getElementById('statusText').textContent,
      engine:document.getElementById('pandocChip').textContent,
      chip:getComputedStyle(document.getElementById('outCheck')).display};})()`);
  check('初始扫描到 3 个 Markdown', initState.main.includes('找到 3 个'), initState.main + '（链接参数 recursive=1 已生效）');
  check('引擎信息已显示', /pandoc/i.test(initState.engine), initState.engine);
  check('遮罩层默认不显示', initState.hidden === true && initState.display === 'none', `hidden=${initState.hidden} display=${initState.display}`);
  check('隐藏的提示条不占位', initState.chip === 'none', `display=${initState.chip}`);

  /* 1.5 页面存活检测：浏览器连上来的那条 SSE，服务端必须真的认得（否则关页面检测/60 秒兜底全失效） */
  let liveSeen = 0;
  for (let i = 0; i < 24 && !liveSeen; i++) {
    await sleep(250);
    liveSeen = ui.stats().live;
  }
  const alive = ui.stats();
  check('服务端认得浏览器的存活连接', alive.live >= 1 && alive.sawPage === true,
    `live=${alive.live} sawPage=${alive.sawPage}`);

  // 断开一条连接后，服务端要立刻把它从存活集合里摘掉（关页面就靠这个）
  const before = ui.stats().live;
  const ac = new AbortController();
  const probe = await fetch(`${new URL(url).origin}/api/live?t=${ui.token}`, { signal: ac.signal });
  (async () => { try { for await (const _ of probe.body) { /* 挂着不读也不关 */ } } catch { /* 断开时报错正常 */ } })();
  await sleep(600);
  const during = ui.stats().live;
  ac.abort();
  let after = during;
  for (let i = 0; i < 25 && after >= during; i++) {
    await sleep(200);
    after = ui.stats().live;
  }
  check('连接断开后服务端立刻摘掉它', during === before + 1 && after === before,
    `连上 ${before}→${during}，断开后回到 ${after}`);

  /* 2. 配置持久化（走服务端接口，读回真实文件） */
  const cfgPath = CFG_PATH;
  const origin = new URL(url).origin;
  const post = (p, body) => fetch(`${origin}${p}?t=${ui.token}`, {
    method: 'POST', headers: { 'x-md2docx-token': ui.token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then((r) => r.json());
  const written = await post('/api/config', { patch: { recursive: true, outmode: 'custom', out: path.join(HOME, 'cfg-out'), lastDir: HOME, bogus: 'x' } });
  const onDisk = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  check('配置写入成功', written.ok === true && onDisk.recursive === true && onDisk.outmode === 'custom', JSON.stringify({ recursive: onDisk.recursive, outmode: onDisk.outmode }));
  check('未知键不入盘', !('bogus' in onDisk) && !('token' in onDisk), Object.keys(onDisk).join(','));
  check('历史目录已记录', Array.isArray(onDisk.recent) && onDisk.recent.length >= 1, JSON.stringify(onDisk.recent));
  const forgot = await post('/api/config/forget', {});
  check('可清除记住的设置', forgot.ok === true && !fs.existsSync(cfgPath), `file exists=${fs.existsSync(cfgPath)}`);

  /* 3. 自动扫描开关 + 设置记住（重载页面验证） */
  await post('/api/config', { patch: { autoScan: false, recursive: true, lastDir: HOME } });
  await cdp.send('Page.enable');
  await cdp.send('Page.reload');
  await sleep(2500);
  const noScan = await cdp.eval(`(function(){
    const el=document.getElementById('dirInput');
    return {dir:el?el.value:'', filesHidden:document.getElementById('cardFiles').hidden,
      status:document.getElementById('statusText').textContent,
      checked:document.getElementById('autoScan').checked};})()`);
  check('关掉自动扫描后不再自动扫目录', noScan.filesHidden === true && !noScan.status.includes('找到') && noScan.checked === false,
    `文件区隐藏=${noScan.filesHidden} 状态=「${noScan.status}」开关=${noScan.checked}`);
  check('路径仍然记得（只是不扫）', noScan.dir === HOME, noScan.dir);

  // 手动点「扫描」才出结果
  await cdp.eval(`document.getElementById('scanBtn').click()`);
  await cdp.waitFor(`(document.getElementById('statusText')?.textContent || '').includes('找到')`);
  const manual = await cdp.eval(`document.getElementById('fileStats').textContent`);
  check('手动点扫描仍可用', manual.includes('共 3 个'), manual);

  // 开关改动要能记住：勾回来自动扫描 → 写入文件 → 重载后自动扫描
  await cdp.eval(`(function(){const el=document.getElementById('autoScan'); el.checked=true; el.dispatchEvent(new Event('change')); return true;})()`);
  let persisted = false;
  for (let i = 0; i < 20 && !persisted; i++) {
    await sleep(250);
    try { persisted = JSON.parse(fs.readFileSync(CFG_PATH, 'utf8')).autoScan === true; } catch { persisted = false; }
  }
  check('开关改动已落盘', persisted, `autoScan=${persisted}`);
  await cdp.send('Page.reload');
  await sleep(2500);
  const autoAgain = await cdp.eval(`(function(){return {status:document.getElementById('statusText').textContent,
    checked:document.getElementById('autoScan').checked};})()`);
  check('重载后自动扫描已恢复', autoAgain.checked === true && autoAgain.status.includes('找到 3 个'), `${autoAgain.status} 开关=${autoAgain.checked}`);

  /* 4. 拖拽：进入 → 提示层出现；松开 → 提示层消失 + 上传与扫描 */
  const dropState = await cdp.eval(`(function(){
    const dt=new DataTransfer();
    dt.items.add(new File(['# 拖入测试\\n\\n这是拖进来的文件。\\n'], 'drop-test.md', {type:'text/markdown'}));
    dt.items.add(new File(['# 第二份\\n'], 'drop-sub.md', {type:'text/markdown'}));
    window.__dt=dt;
    window.dispatchEvent(new DragEvent('dragenter',{dataTransfer:dt,bubbles:true,cancelable:true}));
    window.dispatchEvent(new DragEvent('dragover',{dataTransfer:dt,bubbles:true,cancelable:true}));
    const o=document.getElementById('dropOverlay');
    return {hidden:o.hidden,display:getComputedStyle(o).display};})()`);
  check('拖拽进入时出现投放提示', dropState.hidden === false && dropState.display === 'grid' && dropState.display !== 'none', `hidden=${dropState.hidden} display=${dropState.display}`);

  await cdp.eval(`window.dispatchEvent(new DragEvent('drop',{dataTransfer:window.__dt,bubbles:true,cancelable:true}))`);
  await cdp.waitFor(`(document.getElementById('statusText')?.textContent || '').includes('找到') && (document.getElementById('dirInput')?.value || '').includes('md2docx-drop')`);
  const afterDrop = await cdp.eval(`(function(){const o=document.getElementById('dropOverlay');
    return {hidden:o.hidden,display:getComputedStyle(o).display,
      dir:document.getElementById('dirInput').value,
      files:document.getElementById('fileStats').textContent,
      mode:document.querySelector('input[name=outmode]:checked').value,
      out:document.getElementById('outInput').value};})()`);
  check('松开鼠标后提示层消失', afterDrop.hidden === true && afterDrop.display === 'none', `hidden=${afterDrop.hidden} display=${afterDrop.display}`);
  check('拖入的文件已接收为工作副本', /md2docx-drop/.test(afterDrop.dir), afterDrop.dir);
  check('拖入 2 个文件都进了列表', afterDrop.files.includes('共 2 个'), afterDrop.files);
  check('拖拽流程自动切到指定输出目录', afterDrop.mode === 'custom', `mode=${afterDrop.mode}`);
  check('工作副本目录不会写进配置', (() => {
    if (!fs.existsSync(cfgPath)) return true;
    const raw = fs.readFileSync(cfgPath, 'utf8');
    return !raw.includes('md2docx-drop');
  })(), fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, 'utf8').replace(/\s+/g, ' ').slice(0, 200) : '（无配置）');

  /* 4. 转换 */
  const outDir = path.join(HOME, 'drop-out');
  const dropDirUsed = afterDrop.dir;
  await cdp.eval(`(function(){const el=document.getElementById('outInput');
    el.value=${JSON.stringify(outDir.replace(/\\/g, '/'))};
    el.dispatchEvent(new Event('blur'));
    document.getElementById('startBtn').click();
    return true;})()`);
  await cdp.waitFor(`(document.getElementById('statusText')?.textContent || '').includes('全部完成')`, 40000);
  const done = await cdp.eval(`(function(){
    return {status:document.getElementById('statusText').textContent+' | '+document.getElementById('statusSub').textContent,
      summary:Array.from(document.querySelectorAll('#summary .tile')).map(t=>t.querySelector('span').textContent+'='+t.querySelector('b').textContent).join(' '),
      rows:document.querySelectorAll('#resultList li').length,
      fails:Array.from(document.querySelectorAll('#resultList li')).map(li=>li.textContent).join(' / '),
      clean:!document.getElementById('cleanDropBtn').hidden,
      report:!document.getElementById('downloadLink').hidden,
      prog:document.getElementById('progFill').style.width,
      overlay:getComputedStyle(document.getElementById('dropOverlay')).display};})()`);
  check('转换全部完成', /成功=2/.test(done.summary) && /失败=0/.test(done.summary), `${done.status} | ${done.summary}`);
  check('进度条走满', done.prog === '100%', done.prog);
  check('结果明细 2 行', done.rows === 2, `rows=${done.rows}`);
  check('产物真实落盘', fs.existsSync(path.join(outDir, 'drop-test.docx')) && fs.existsSync(path.join(outDir, 'drop-sub.docx')),
    fs.existsSync(outDir) ? fs.readdirSync(outDir).join(',') : '输出目录不存在');
  check('报告可下载 / 出现清理入口', done.report === true && done.clean === true, `report=${done.report} clean=${done.clean}`);
  check('转换期间遮罩层始终不显示', done.overlay === 'none', `display=${done.overlay}`);

  /* 6. 已存在时：自动重命名（旧文件必须一字不改）+ 跳过 */
  const firstDocx = path.join(outDir, 'drop-test.docx');
  const beforeBytes = fs.readFileSync(firstDocx);
  await cdp.eval(`(function(){const el=document.querySelector('input[name=conflict][value=rename]');
    el.checked=true; el.dispatchEvent(new Event('change')); return true;})()`);
  await sleep(300);
  await cdp.eval(`document.getElementById('startBtn').click()`);
  await sleep(1500);
  const renameDiag = await cdp.eval(`(function(){return {status:document.getElementById('statusText').textContent,
    sub:document.getElementById('statusSub').textContent,
    toast:document.getElementById('toast').hidden?'':document.getElementById('toast').textContent,
    btn:document.getElementById('startBtn').disabled};})()`);
  check('重命名批次已启动', !renameDiag.btn, JSON.stringify(renameDiag));
  await cdp.waitFor(`(document.getElementById('statusText')?.textContent || '').includes('全部完成')`, 40000);
  const renamed = await cdp.eval(`(function(){return {summary:Array.from(document.querySelectorAll('#summary .tile')).map(t=>t.querySelector('span').textContent+'='+t.querySelector('b').textContent).join(' '),
    rows:Array.from(document.querySelectorAll('#resultList li')).map(li=>li.textContent).join(' / ')};})()`);
  const renamedFile = path.join(outDir, 'drop-test (2).docx');
  check('自动重命名：旧文件保留、新文件另存', fs.existsSync(renamedFile) && fs.readFileSync(firstDocx).equals(beforeBytes),
    `新文件=${fs.existsSync(renamedFile)} 旧文件字节未变=${fs.readFileSync(firstDocx).equals(beforeBytes)}`);
  check('自动重命名：结果里标明另存为', /成功=2/.test(renamed.summary) && /另存为/.test(renamed.rows), `${renamed.summary} | ${renamed.rows.slice(-60)}`);
  check('列表里预告了将要写出的名字', fs.readdirSync(outDir).some((f) => f.includes('(2)')), fs.readdirSync(outDir).join(','));

  await cdp.eval(`(function(){const el=document.querySelector('input[name=conflict][value=skip]');
    el.checked=true; el.dispatchEvent(new Event('change'));
    return true;})()`);
  await sleep(600);
  await cdp.eval(`document.getElementById('startBtn').click()`);
  await cdp.waitFor(`(document.getElementById('statusText')?.textContent || '').includes('全部完成')`, 40000);
  const skipped = await cdp.eval(`Array.from(document.querySelectorAll('#summary .tile')).map(t=>t.querySelector('span').textContent+'='+t.querySelector('b').textContent).join(' ')`);
  check('跳过模式不写新文件', /跳过=2/.test(skipped) && !fs.existsSync(path.join(outDir, 'drop-test (3).docx')), skipped);

  /* 7. 失败 → 清障 → 重试失败项 */
  const retryDir = HOME_RETRY;
  const blocker = path.join(retryDir, 'blocker');   // 现在是个文件，占着输出位置
  await cdp.eval(`(function(){const el=document.getElementById('dirInput');
    el.value=${JSON.stringify(retryDir.replace(/\\/g, '/'))};
    el.dispatchEvent(new Event('keydown',{key:'Enter'}));
    document.getElementById('scanBtn').click();
    return true;})()`);
  await cdp.waitFor(`(document.getElementById('fileStats')?.textContent || '').includes('共 1 个')`);
  await cdp.eval(`(function(){const el=document.getElementById('outInput');
    el.value=${JSON.stringify(blocker.replace(/\\/g, '/'))};
    el.dispatchEvent(new Event('blur'));
    document.getElementById('startBtn').click();
    return true;})()`);
  await cdp.waitFor(`(document.getElementById('statusText')?.textContent || '').includes('全部完成')`, 40000);
  const failed = await cdp.eval(`(function(){return {summary:Array.from(document.querySelectorAll('#summary .tile')).map(t=>t.querySelector('span').textContent+'='+t.querySelector('b').textContent).join(' '),
    retryText:document.getElementById('retryBtn').textContent,
    retryShown:!document.getElementById('retryBtn').hidden,
    badColor:document.getElementById('statusText').classList.contains('bad'),
    failBox:!document.getElementById('failBox').hidden,
    failText:document.getElementById('failText').textContent};})()`);
  check('写不进去的文件被报为失败', /失败=1/.test(failed.summary) && failed.retryShown,
    `${failed.summary} | 按钮「${failed.retryText}」`);
  check('失败时状态栏标红', failed.badColor === true, `bad=${failed.badColor}`);
  check('失败明细可展开且带原因', failed.failBox && failed.failText.length > 5, failed.failText.split('\n').slice(-1)[0]);

  fs.rmSync(blocker, { force: true });   // 清障：把占位文件删掉，重试时目录才建得起来
  await cdp.eval(`document.getElementById('retryBtn').click()`);
  await cdp.waitFor(`(document.getElementById('statusText')?.textContent || '').includes('全部完成')`, 40000);
  const retried = await cdp.eval(`(function(){return {summary:Array.from(document.querySelectorAll('#summary .tile')).map(t=>t.querySelector('span').textContent+'='+t.querySelector('b').textContent).join(' '),
    retryShown:!document.getElementById('retryBtn').hidden};})()`);
  check('清障后重试失败项成功', /成功=1/.test(retried.summary) && /失败=0/.test(retried.summary) && retried.retryShown === false,
    `${retried.summary} | 产物=${fs.existsSync(path.join(blocker, 'bad.docx'))}`);

  /* 8. 清理工作副本 */
  await cdp.eval(`document.getElementById('cleanDropBtn').click()`);
  await sleep(1500);
  const left = fs.existsSync(DROP_ROOT) ? fs.readdirSync(DROP_ROOT) : [];
  check('本次工作副本已清理干净', !left.includes(path.basename(dropDirUsed)) && !fs.existsSync(dropDirUsed),
    `本次=${path.basename(dropDirUsed)} 目录里剩：${left.join(',') || '（无）'}`);

  /* 9. 转换完成后打开文件：设置能存能读、结果里有入口、坏路径会报错 */
  const openCfg = await post('/api/config', { patch: { openAfter: 'file' } });
  const openOnDisk = JSON.parse(fs.readFileSync(CFG_PATH, 'utf8')).openAfter;
  check('「完成后打开文件」能存进配置', openCfg.ok === true && openOnDisk === 'file', `openAfter=${openOnDisk}`);

  const batchOpen = await cdp.eval(`(function(){const b=document.getElementById('openFilesBtn');
    return {hidden:b.hidden, text:b.textContent, rows:document.querySelectorAll('#resultList li button').length};})()`);
  check('结果里有「打开转换后的文件」入口', batchOpen.hidden === false && /（1）/.test(batchOpen.text),
    `按钮「${batchOpen.text}」可见=${!batchOpen.hidden}`);
  check('每条成功的产物都带「打开」按钮', batchOpen.rows === 1, `按钮数=${batchOpen.rows}`);

  const badOpen = await post('/api/open', { path: path.join(HOME, '并不存在的文件.docx') });
  check('打开不存在的文件会报错而不是乱开', !badOpen.ok && /找不到/.test(badOpen.error || ''), JSON.stringify(badOpen));

  // 旧配置里 openAfter 是布尔：false 要被认成「什么都不打开」
  fs.writeFileSync(CFG_PATH, JSON.stringify({ version: 1, openAfter: false, lastDir: HOME }), 'utf8');
  await cdp.send('Page.reload');
  await sleep(2500);
  const legacyMode = await cdp.eval(`document.querySelector('input[name=openmode]:checked').value`);
  check('旧配置的布尔 openAfter 能升级', legacyMode === 'none', `单选值=${legacyMode}`);

  check('页面无 JS 报错', cdp.errors.length === 0, cdp.errors.slice(0, 3).join(' | '));

  try { ws.close(); } catch { /* 已关 */ }
}

main()
  .catch(async (e) => {
    // 失败时把页面现场一并抱出来，免得靠猜
    try {
      const snap = await cdp?.eval(`(function(){return {status:document.getElementById('statusText')?.textContent,
        sub:document.getElementById('statusSub')?.textContent,
        toast:document.getElementById('toast')?.hidden ? '' : document.getElementById('toast')?.textContent,
        conflict:document.querySelector('input[name=conflict]:checked')?.value,
        selected:document.getElementById('fileStats')?.textContent};})()`);
      check('自检执行完成', false, `${e.message} | 现场=${JSON.stringify(snap)}`);
    } catch {
      check('自检执行完成', false, e.message);
    }
  })
  .finally(async () => {
    if (chrome) chrome.kill();
    if (server) server.close();
    await sleep(300);
    if (!KEEP) {
      try { fs.rmSync(HOME, { recursive: true, force: true }); } catch { /* 忽略 */ }
      try { fs.rmSync(HOME_RETRY, { recursive: true, force: true }); } catch { /* 忽略 */ }
    } else {
      console.log(`夹具保留在：${HOME}\n             ${HOME_RETRY}`);
    }
    console.log(`\n=== ${failures === 0 ? '全部通过' : failures + ' 项失败'}（共 ${results.length} 项）===`);
    process.exit(failures === 0 ? 0 : 1);
  });
