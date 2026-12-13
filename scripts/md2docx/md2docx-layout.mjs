/**
 * md2docx-layout.mjs —— 转换完成后的 Word 排版（等价于 Word 里那段 VBA「笔记整体排版」）
 *
 * pandoc 只负责把 Markdown 变成 .docx，样式细节还得再修一遍。这里按 VBA 的顺序做：
 *   1. 所有表格套「网格型」（Table Grid）+ 按窗口自动调整
 *   2. 页边距缩成「窄」：上下左右各 1.27 cm，装订线 0
 *   3. 全文中文用 vivo Sans SC VF，全部黑色
 *   4. 西文/数字用 Times New Roman（中文不动）
 *   5. 行距单倍
 *   6. 全文转正体：普通斜体清掉，Word 公式（OMML）内容也转成正体
 *
 * 公式这一条跟 Word 自带的「转换为正文」是同一套做法：给公式里的每个 run 打上 <m:nor/>
 * （普通文本，正体），分式横线、根号、上下标这些排版结构原样保留——别把它们摊平成
 * “a/b” 那种文字，分数线就没了。公式仍是 Word 可编辑的公式对象。
 */

import fs from 'node:fs';
import {
  readZip,
  writeZip,
  entryData,
  setEntryData,
  parseXml,
  serializeXml,
  descendants,
  firstDescendant,
  childElement,
  getAttr,
  setAttr,
  delAttr,
  makeElement,
  appendChild,
  removeNode,
  upsertChild,
} from './md2docx-docx.mjs';

export const LAYOUT = {
  fontCJK: 'vivo Sans SC VF',
  fontLatin: 'Times New Roman',
  color: '000000',
  marginTwips: 720,      // 1.27 cm = 720 twips
  lineSpacing: 240,      // 单倍行距
  tableStyleId: 'TableGrid',
};

/* ------------------------------ schema 顺序 ------------------------------ */

const RPR_ORDER = [
  'w:rStyle', 'w:rFonts', 'w:b', 'w:bCs', 'w:i', 'w:iCs', 'w:caps', 'w:smallCaps', 'w:strike', 'w:dstrike',
  'w:outline', 'w:shadow', 'w:emboss', 'w:imprint', 'w:noProof', 'w:snapToGrid', 'w:vanish', 'w:webHidden',
  'w:color', 'w:spacing', 'w:w', 'w:kern', 'w:position', 'w:sz', 'w:szCs', 'w:highlight', 'w:u', 'w:effect',
  'w:bdr', 'w:shd', 'w:fitText', 'w:vertAlign', 'w:rtl', 'w:cs', 'w:em', 'w:lang', 'w:eastAsianLayout',
  'w:specVanish', 'w:oMath',
];

const PPR_ORDER = [
  'w:pStyle', 'w:keepNext', 'w:keepLines', 'w:pageBreakBefore', 'w:framePr', 'w:widowControl', 'w:numPr',
  'w:suppressLineNumbers', 'w:pBdr', 'w:shd', 'w:tabs', 'w:suppressAutoHyphens', 'w:kinsoku', 'w:wordWrap',
  'w:overflowPunct', 'w:topLinePunct', 'w:autoSpaceDE', 'w:autoSpaceDN', 'w:bidi', 'w:adjustRightInd',
  'w:snapToGrid', 'w:spacing', 'w:ind', 'w:contextualSpacing', 'w:mirrorIndents', 'w:suppressOverlap', 'w:jc',
  'w:textDirection', 'w:textAlignment', 'w:textboxTightWrap', 'w:outlineLvl', 'w:divId', 'w:cnfStyle',
  'w:rPr', 'w:sectPr', 'w:pPrChange',
];

const TBLPR_ORDER = [
  'w:tblStyle', 'w:tblpPr', 'w:tblOverlap', 'w:bidiVisual', 'w:tblStyleRowBandSize', 'w:tblStyleColBandSize',
  'w:tblW', 'w:jc', 'w:tblCellSpacing', 'w:tblInd', 'w:tblBorders', 'w:shd', 'w:tblLayout', 'w:tblCellMar',
  'w:tblLook', 'w:tblCaption', 'w:tblDescription',
];

const SECTPR_ORDER = [
  'w:footnotePr', 'w:endnotePr', 'w:type', 'w:pgSz', 'w:pgMar', 'w:paperSrc', 'w:pgBorders', 'w:lnNumType',
  'w:pgNumType', 'w:cols', 'w:formProt', 'w:vAlign', 'w:noEndnote', 'w:titlePg', 'w:textDirection', 'w:bidi',
  'w:rtlGutter', 'w:docGrid', 'w:printerSettings', 'w:sectPrChange',
];

/** 修订记录里存的是旧格式，别去改 */
const SKIP = new Set(['w:rPrChange', 'w:pPrChange']);

/* -------------------------------- 入口 -------------------------------- */

/**
 * 就地给一个 .docx 排版。先写临时文件再替换：中途出错时原文件保持不动。
 * @returns {Promise<{ok:boolean, ms:number, tables?:number, equations?:number, paragraphs?:number, msg?:string}>}
 */
export async function formatDocx(file, opts = {}) {
  const started = Date.now();
  const done = (patch) => ({ ms: Date.now() - started, ...patch });
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch (e) {
    return done({ ok: false, msg: `读不了这个文件：${e.message}` });
  }

  let entries;
  try {
    entries = readZip(buf);
  } catch (e) {
    return done({ ok: false, msg: `不是有效的 docx：${e.message}` });
  }
  const byName = (n) => entries.find((e) => e.name.toLowerCase() === n) || null;
  const docEntry = byName('word/document.xml');
  if (!docEntry) return done({ ok: false, msg: 'docx 里没有 word/document.xml' });

  let stats;
  try {
    const doc = transformDocument(entryData(docEntry).toString('utf8'), opts);
    stats = doc.stats;
    setEntryData(docEntry, Buffer.from(doc.xml, 'utf8'));
    const stylesEntry = byName('word/styles.xml');
    if (stylesEntry) {
      // 样式表改坏了顶多影响观感，但改一半更糟——所以和正文一起成功才写盘
      const styles = transformStyles(entryData(stylesEntry).toString('utf8'), opts);
      setEntryData(stylesEntry, Buffer.from(styles, 'utf8'));
    }
  } catch (e) {
    return done({ ok: false, msg: `排版失败：${e.message}` });
  }

  const tmp = `${file}.md2docx.tmp`;
  try {
    fs.writeFileSync(tmp, writeZip(entries));
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* 没留下临时文件 */ }
    return done({ ok: false, msg: `写回 docx 失败：${e.message}` });
  }
  try {
    await replaceFile(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* 没留下临时文件 */ }
    return done({ ok: false, msg: `写回 docx 失败：${e.message}` });
  }
  return done({ ok: true, ...stats });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 用排好版的文件顶掉原文件。
 * Windows 上 pandoc 刚写完的 .docx 有时还被杀毒/索引短暂占着，直接 rename 会 EPERM，
 * 所以先小步重试；还不行就退回到覆盖写入。
 */
async function replaceFile(tmp, file) {
  for (let i = 0; i < 10; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) break;
      await sleep(60);
    }
  }
  // 改名一直不让做（文件被占着），退回覆盖写入：内容照样换掉，只是少了原子性
  fs.copyFileSync(tmp, file);
  fs.unlinkSync(tmp);
}

/* ---------------------------- 正文 document.xml ---------------------------- */

export function transformDocument(xmlText, opts = {}) {
  const fontCJK = opts.fontCJK || LAYOUT.fontCJK;
  const fontLatin = opts.fontLatin || LAYOUT.fontLatin;
  const color = opts.color || LAYOUT.color;
  const root = parseXml(xmlText);
  const stats = { tables: 0, equations: 0, paragraphs: 0, runs: 0 };
  const fonts = { fontCJK, fontLatin, color };

  // 公式内容转正体（排版结构留着），后面几步就能一视同仁地处理正文
  uprightMath(root, stats, fonts);
  applyParagraphs(root, stats);
  applyFonts(root, fonts, stats);
  stripItalics(root);
  applyTables(root, stats);
  applyMargins(root);

  return { xml: serializeXml(root), stats };
}

/* ---- 3/4/5 字体、颜色、行距 ---- */

function applyFonts(root, fonts, stats) {
  // 先给每个 run 补上 rPr，再统一走一遍所有 rPr（含段落标记、样式里那份）
  for (const run of descendants(root, 'w:r', [], SKIP)) {
    if (!childElement(run, 'w:rPr')) {
      const rPr = makeElement('w:rPr');
      rPr.parent = run;
      run.children.unshift(rPr);
      stats.runs++;
    }
  }
  for (const rPr of descendants(root, 'w:rPr', [], SKIP)) {
    // 公式 run 自己的字体是公式字体，别拿正文字体去盖它
    if (!insideMath(rPr)) applyFontsToRPr(rPr, fonts);
  }
}

/** 元素是不是在公式（m: 命名空间）里面 */
function insideMath(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (p.type === 'element' && p.name.startsWith('m:')) return true;
  }
  return false;
}

function applyFontsToRPr(rPr, fonts) {
  const rFonts = upsertChild(rPr, 'w:rFonts', RPR_ORDER);
  setAttr(rFonts, 'w:ascii', fonts.fontLatin);
  setAttr(rFonts, 'w:hAnsi', fonts.fontLatin);
  setAttr(rFonts, 'w:cs', fonts.fontLatin);
  setAttr(rFonts, 'w:eastAsia', fonts.fontCJK);
  // 主题字体优先级高于显式字体名，留着就会盖掉刚设的值
  for (const a of ['w:asciiTheme', 'w:hAnsiTheme', 'w:eastAsiaTheme', 'w:cstheme']) delAttr(rFonts, a);

  const c = upsertChild(rPr, 'w:color', RPR_ORDER);
  setAttr(c, 'w:val', fonts.color);
  for (const a of ['w:themeColor', 'w:themeShade', 'w:themeTint']) delAttr(c, a);
}

function applyParagraphs(root, stats) {
  for (const p of descendants(root, 'w:p', [], SKIP)) {
    let pPr = childElement(p, 'w:pPr');
    if (!pPr) {
      pPr = makeElement('w:pPr');
      pPr.parent = p;
      p.children.unshift(pPr);
    }
    const sp = upsertChild(pPr, 'w:spacing', PPR_ORDER);
    setAttr(sp, 'w:line', String(LAYOUT.lineSpacing));
    setAttr(sp, 'w:lineRule', 'auto');
    stats.paragraphs++;
  }
}

/** 全文正体：删掉 i / iCs 这两个开关（正文和样式表都走这一遍） */
function stripItalics(root) {
  for (const rPr of descendants(root, 'w:rPr', [], SKIP)) {
    for (const child of [...rPr.children]) {
      if (child.type === 'element' && (child.name === 'w:i' || child.name === 'w:iCs')) removeNode(child);
    }
  }
}

/* ---- 1 表格 ---- */

function applyTables(root, stats) {
  for (const tbl of descendants(root, 'w:tbl', [], SKIP)) {
    let tblPr = childElement(tbl, 'w:tblPr');
    if (!tblPr) {
      tblPr = makeElement('w:tblPr');
      tblPr.parent = tbl;
      tbl.children.unshift(tblPr);
    }
    setAttr(upsertChild(tblPr, 'w:tblStyle', TBLPR_ORDER), 'w:val', LAYOUT.tableStyleId);
    // 「根据窗口自动调整」在 OOXML 里就是这个组合：宽度按百分比 + autofit 布局
    const w = upsertChild(tblPr, 'w:tblW', TBLPR_ORDER);
    setAttr(w, 'w:type', 'pct');
    setAttr(w, 'w:w', '5000');
    setAttr(upsertChild(tblPr, 'w:tblLayout', TBLPR_ORDER), 'w:type', 'autofit');
    stats.tables++;
  }
}

/* ---- 2 页边距 ---- */

function applyMargins(root) {
  for (const sectPr of descendants(root, 'w:sectPr', [], SKIP)) {
    const mar = upsertChild(sectPr, 'w:pgMar', SECTPR_ORDER);
    const m = String(LAYOUT.marginTwips);
    for (const side of ['top', 'right', 'bottom', 'left']) setAttr(mar, `w:${side}`, m);
    setAttr(mar, 'w:gutter', '0');
    // 新建的 pgMar 必须带上 header/footer（schema 要求），沿用的则保留原值
    if (getAttr(mar, 'w:header') == null) setAttr(mar, 'w:header', m);
    if (getAttr(mar, 'w:footer') == null) setAttr(mar, 'w:footer', m);
  }
}

/* ---------------------------- 6 公式转正体 ---------------------------- */

/** m:r 的子元素顺序（CT_R）：m:rPr 必须在最前面 */
const MR_ORDER = ['m:rPr', 'w:rPr', 'm:t', 'm:brk', 'm:aln'];
/** m:rPr 的子元素顺序（CT_RPR） */
const MRPR_ORDER = ['m:lit', 'm:nor', 'm:scr', 'm:sty', 'm:brk', 'm:aln'];

/**
 * 公式内容转正体——和 Word 自带的「转换为正文」同一套做法：
 * 给每个公式 run 的 m:rPr 加 <m:nor/>（普通文本 = 正体），顺手去掉 m:sty / m:lit。
 *
 * 千万不要把公式拆成普通文字：分式会变成 “a/b”，分数线就没了（这正是踩过的坑）。
 * 分式、根号、上下标、矩阵都是 OMML 结构，留着它们，公式才还是公式。
 */
function uprightMath(root, stats, fonts) {
  stats.equations = descendants(root, 'm:oMath').length;
  for (const run of descendants(root, 'm:r')) {
    const rPr = upsertChild(run, 'm:rPr', MR_ORDER);
    for (const child of [...rPr.children]) {
      if (child.type === 'element' && (child.name === 'm:sty' || child.name === 'm:lit')) removeNode(child);
    }
    upsertChild(rPr, 'm:nor', MRPR_ORDER);
    // 字体写在公式 run 自己的 w:rPr 上，和正文同一套（不然公式会退回主题字体）
    const wRPr = upsertChild(run, 'w:rPr', MR_ORDER);
    applyFontsToRPr(wRPr, fonts);
  }
}

/* ---------------------------- 样式表 styles.xml ---------------------------- */

export function transformStyles(xmlText, opts = {}) {
  const fontCJK = opts.fontCJK || LAYOUT.fontCJK;
  const fontLatin = opts.fontLatin || LAYOUT.fontLatin;
  const color = opts.color || LAYOUT.color;
  const root = parseXml(xmlText);

  // 文档默认字体：以后在 Word 里新敲的字也不用再调一次
  const rPrDefault = firstDescendant(root, 'w:rPrDefault');
  if (rPrDefault) applyFontsToRPr(upsertChild(rPrDefault, 'w:rPr'), { fontCJK, fontLatin, color });

  // 标题/引用之类自带斜体的样式也一并转正，否则一改样式就回到斜体
  stripItalics(root);
  ensureTableGridStyle(root);
  return serializeXml(root);
}

/** 补一个 Word 内置的「网格型」表格样式（TableGrid），参考样式文档里通常没有 */
function ensureTableGridStyle(root) {
  const exists = descendants(root, 'w:style').some((s) => getAttr(s, 'w:styleId') === LAYOUT.tableStyleId);
  if (exists) return false;

  const style = makeElement('w:style', { 'w:type': 'table', 'w:styleId': LAYOUT.tableStyleId });
  style.selfClose = false;
  appendChild(style, makeElement('w:name', { 'w:val': 'Table Grid' }));
  appendChild(style, makeElement('w:uiPriority', { 'w:val': '59' }));
  appendChild(style, makeElement('w:qFormat'));

  const tblPr = makeElement('w:tblPr');
  tblPr.selfClose = false;
  const borders = makeElement('w:tblBorders');
  borders.selfClose = false;
  for (const side of ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']) {
    appendChild(borders, makeElement(`w:${side}`, { 'w:val': 'single', 'w:sz': '4', 'w:space': '0', 'w:color': 'auto' }));
  }
  const mar = makeElement('w:tblCellMar');
  mar.selfClose = false;
  appendChild(mar, makeElement('w:top', { 'w:w': '0', 'w:type': 'dxa' }));
  appendChild(mar, makeElement('w:left', { 'w:w': '108', 'w:type': 'dxa' }));
  appendChild(mar, makeElement('w:bottom', { 'w:w': '0', 'w:type': 'dxa' }));
  appendChild(mar, makeElement('w:right', { 'w:w': '108', 'w:type': 'dxa' }));
  appendChild(tblPr, borders);
  appendChild(tblPr, mar);
  appendChild(style, tblPr);

  // 必须挂在 <w:styles> 下面；挂到解析根上会跑到 </w:styles> 之后，Word 直接判文件损坏
  const stylesEl = childElement(root, 'w:styles');
  if (!stylesEl) return false;
  appendChild(stylesEl, style);
  return true;
}

/* ------------------------------ 小工具 ------------------------------ */

/** 给单个 .docx 路径一个简短说明，给日志/报告用 */
export function describeLayout(result) {
  if (!result) return '';
  if (!result.ok) return `排版失败：${result.msg}`;
  const parts = [];
  if (result.tables) parts.push(`${result.tables} 张表格`);
  if (result.equations) parts.push(`${result.equations} 个公式`);
  return parts.length ? `已排版（${parts.join('、')}）` : '已排版';
}
