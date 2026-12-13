/**
 * md2docx-docx.mjs —— .docx 包的最小读写（零第三方依赖）
 *
 * .docx 就是个 zip：这里按需取出 word/*.xml 改文字，其余条目（图片、主题、字体表）
 * 直接搬原来的压缩字节，不重新压缩，省得把二进制素材来回折腾。
 *
 * 附带一个够用的 XML 解析器：标签名、属性和文字都原样保留（属性记的是原文），
 * 没动到的地方序列化出来与输入逐字一致，方便对着 diff 排查。
 */

import zlib from 'node:zlib';

/* --------------------------------- zip --------------------------------- */

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(d = new Date()) {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/**
 * 读出 zip 的全部条目。每个条目保留压缩后的原始字节（raw），要用时再解压。
 * 只支持普通 zip——.docx 基本碰不到 zip64。
 */
export function readZip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('文件太小，不像是 zip');
  let eocd = -1;
  const stop = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= stop; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('找不到 zip 目录结尾');
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new Error('暂不支持 zip64');
  if (cdOffset + cdSize > buf.length) throw new Error('zip 目录越界');

  const entries = [];
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== SIG_CENTRAL) throw new Error('zip 目录损坏');
    const method = buf.readUInt16LE(p + 10);
    const time = buf.readUInt16LE(p + 12);
    const date = buf.readUInt16LE(p + 14);
    const crc = buf.readUInt32LE(p + 16);
    const cSize = buf.readUInt32LE(p + 20);
    const uSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const extAttr = buf.readUInt32LE(p + 38);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== SIG_LOCAL) {
      throw new Error(`条目「${name}」的偏移不对`);
    }
    const ln = buf.readUInt16LE(localOffset + 26);
    const le = buf.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + ln + le;
    if (start + cSize > buf.length) throw new Error(`条目「${name}」的数据被截断`);
    entries.push({ name, method, time, date, crc, uSize, extAttr, raw: buf.subarray(start, start + cSize) });
  }
  return entries;
}

/** 条目内容（只有真要用的时候才解压） */
export function entryData(entry) {
  if (entry.method === 0) return Buffer.from(entry.raw);
  if (entry.method === 8) return zlib.inflateRawSync(entry.raw);
  throw new Error(`条目「${entry.name}」用了不认识的压缩方式 ${entry.method}`);
}

/** 用新内容替换条目：重新算 crc，压缩后确实更小才存 deflate */
export function setEntryData(entry, data) {
  const deflated = zlib.deflateRawSync(data, { level: 6 });
  const useDeflate = deflated.length < data.length;
  entry.method = useDeflate ? 8 : 0;
  entry.raw = useDeflate ? deflated : data;
  entry.crc = crc32(data);
  entry.uSize = data.length;
  return entry;
}

/** 把条目列表写回成 zip（不带数据描述符，文件名按 UTF-8 标记） */
export function writeZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(SIG_LOCAL, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(e.method, 8);
    local.writeUInt16LE(e.time, 10);
    local.writeUInt16LE(e.date, 12);
    local.writeUInt32LE(e.crc >>> 0, 14);
    local.writeUInt32LE(e.raw.length, 18);
    local.writeUInt32LE(e.uSize >>> 0, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, e.raw);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(SIG_CENTRAL, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(e.method, 10);
    cd.writeUInt16LE(e.time, 12);
    cd.writeUInt16LE(e.date, 14);
    cd.writeUInt32LE(e.crc >>> 0, 16);
    cd.writeUInt32LE(e.raw.length, 20);
    cd.writeUInt32LE(e.uSize >>> 0, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE((e.extAttr || 0) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    centralParts.push(cd, name);

    offset += local.length + name.length + e.raw.length;
  }
  const central = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, central, eocd]);
}

/* --------------------------------- XML --------------------------------- */

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeEntities(s) {
  return s.replace(/&(#\d+|#x[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, g) => {
    if (g[0] === '#') {
      const code = g[1] === 'x' || g[1] === 'X' ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10);
      try { return String.fromCodePoint(code); } catch { return m; }
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, g) ? NAMED_ENTITIES[g] : m;
  });
}

export const escapeText = (s) => String(s).replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'));

export const escapeAttr = (s) => String(s).replace(/[&<>"]/g, (c) => (
  c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;'
));

function parseStartTag(text, start) {
  let i = start + 1;
  while (i < text.length && !/[\s/>]/.test(text[i])) i++;
  const name = text.slice(start + 1, i);
  if (!name) throw new Error('XML 里有空的标签名');
  const attrs = [];
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i++;
    if (text[i] === '>' || (text[i] === '/' && text[i + 1] === '>')) break;
    const ns = i;
    while (i < text.length && !/[\s=/>]/.test(text[i])) i++;
    const aname = text.slice(ns, i);
    let j = i;
    while (j < text.length && /\s/.test(text[j])) j++;
    if (text[j] === '=') {
      j++;
      while (j < text.length && /\s/.test(text[j])) j++;
      const q = text[j];
      if (q !== '"' && q !== "'") throw new Error(`XML 属性 ${aname} 的值没加引号`);
      const vs = ++j;
      while (j < text.length && text[j] !== q) j++;
      if (j >= text.length) throw new Error(`XML 属性 ${aname} 的引号没闭合`);
      const rawVal = text.slice(vs, j);
      j++;
      attrs.push({ name: aname, value: decodeEntities(rawVal), raw: text.slice(ns, j) });
      i = j;
    } else {
      attrs.push({ name: aname, value: '', raw: aname });
      i = j;
    }
  }
  const selfClose = text[i] === '/';
  const end = text.indexOf('>', i);
  if (end < 0) throw new Error(`XML 标签 <${name}> 没闭合`);
  return { name, attrs, selfClose, end: end + 1 };
}

/** 解析成树；文字/注释/声明都保留原文，序列化时原样吐回 */
export function parseXml(text) {
  const root = { type: 'root', children: [] };
  const stack = [root];
  const push = (node) => {
    const parent = stack[stack.length - 1];
    node.parent = parent;
    parent.children.push(node);
  };
  let i = 0;
  while (i < text.length) {
    const lt = text.indexOf('<', i);
    if (lt < 0) {
      push({ type: 'text', raw: text.slice(i) });
      break;
    }
    if (lt > i) push({ type: 'text', raw: text.slice(i, lt) });
    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt + 4);
      if (end < 0) throw new Error('注释没有闭合');
      push({ type: 'raw', raw: text.slice(lt, end + 3) });
      i = end + 3;
    } else if (text.startsWith('<![CDATA[', lt)) {
      const end = text.indexOf(']]>', lt + 9);
      if (end < 0) throw new Error('CDATA 没有闭合');
      push({ type: 'raw', raw: text.slice(lt, end + 3) });
      i = end + 3;
    } else if (text.startsWith('<?', lt)) {
      const end = text.indexOf('?>', lt + 2);
      if (end < 0) throw new Error('处理指令没有闭合');
      push({ type: 'raw', raw: text.slice(lt, end + 2) });
      i = end + 2;
    } else if (text.startsWith('<!', lt)) {
      const end = text.indexOf('>', lt + 2);
      if (end < 0) throw new Error('声明没有闭合');
      push({ type: 'raw', raw: text.slice(lt, end + 1) });
      i = end + 1;
    } else if (text[lt + 1] === '/') {
      const end = text.indexOf('>', lt);
      if (end < 0) throw new Error('结束标签没有闭合');
      const name = text.slice(lt + 2, end).trim();
      const top = stack[stack.length - 1];
      if (!top || top.type !== 'element' || top.name !== name) {
        throw new Error(`结构不对：</${name}> 对不上 <${top && top.name}>`);
      }
      stack.pop();
      i = end + 1;
    } else {
      const tag = parseStartTag(text, lt);
      const node = { type: 'element', name: tag.name, attrs: tag.attrs, children: [], selfClose: tag.selfClose };
      push(node);
      if (!tag.selfClose) stack.push(node);
      i = tag.end;
    }
  }
  if (stack.length !== 1) throw new Error(`结构不对：<${stack[stack.length - 1].name}> 没有闭合`);
  return root;
}

export function serializeXml(node) {
  if (node.type === 'root') return node.children.map(serializeXml).join('');
  if (node.type === 'element') {
    let out = `<${node.name}`;
    for (const a of node.attrs) out += ` ${a.raw}`;
    if (!node.children.length) return node.selfClose ? `${out} />` : `${out}></${node.name}>`;
    out += '>';
    for (const c of node.children) out += serializeXml(c);
    return `${out}</${node.name}>`;
  }
  return node.raw;
}

/* ------------------------------ 树上的小工具 ------------------------------ */

export const isElement = (n) => !!n && n.type === 'element';

/** 标签的局部名（w:r → r） */
export const localName = (name) => (name.includes(':') ? name.slice(name.lastIndexOf(':') + 1) : name);

/** 深度优先找元素；skip 里的名字整棵跳过（比如修订记录里的旧属性） */
export function descendants(node, name, out = [], skip = null) {
  for (const c of node.children) {
    if (c.type !== 'element') continue;
    if (skip && skip.has(c.name)) continue;
    if (!name || c.name === name) out.push(c);
    descendants(c, name, out, skip);
  }
  return out;
}

export function firstDescendant(node, name, skip = null) {
  return descendants(node, name, [], skip)[0] || null;
}

export function childElement(node, name) {
  return node.children.find((c) => c.type === 'element' && c.name === name) || null;
}

export function getAttr(el, name) {
  const a = el.attrs.find((x) => x.name === name);
  return a ? a.value : null;
}

export function setAttr(el, name, value) {
  const raw = `${name}="${escapeAttr(value)}"`;
  const a = el.attrs.find((x) => x.name === name);
  if (a) { a.value = String(value); a.raw = raw; } else el.attrs.push({ name, value: String(value), raw });
  return el;
}

export function delAttr(el, name) {
  const i = el.attrs.findIndex((x) => x.name === name);
  if (i >= 0) el.attrs.splice(i, 1);
}

export function makeElement(name, attrs = {}) {
  const el = { type: 'element', name, attrs: [], children: [], selfClose: true };
  for (const [k, v] of Object.entries(attrs)) {
    el.attrs.push({ name: k, value: String(v), raw: `${k}="${escapeAttr(v)}"` });
  }
  return el;
}

/** 文字节点（value 会转义） */
export function makeText(value) {
  return { type: 'text', raw: escapeText(value) };
}

export function appendChild(parent, child) {
  child.parent = parent;
  parent.selfClose = false;
  parent.children.push(child);
  return child;
}

export function removeNode(node) {
  const parent = node.parent;
  if (!parent) return;
  const i = parent.children.indexOf(node);
  if (i >= 0) parent.children.splice(i, 1);
  node.parent = null;
}

export function replaceNode(node, replacement) {
  const parent = node.parent;
  if (!parent) return replacement;
  const i = parent.children.indexOf(node);
  if (i < 0) return replacement;
  replacement.parent = parent;
  parent.children[i] = replacement;
  node.parent = null;
  return replacement;
}

/**
 * 取（没有就按 schema 顺序插入）一个子元素。
 * order 是这个父元素允许的子元素顺序表；表外的元素不当作插入边界。
 */
export function upsertChild(parent, name, order = []) {
  const hit = childElement(parent, name);
  if (hit) return hit;
  const el = makeElement(name);
  const rank = order.indexOf(name);
  let at = -1;
  if (rank >= 0) {
    at = parent.children.findIndex((c) => c.type === 'element' && order.indexOf(c.name) > rank);
  }
  el.parent = parent;
  parent.selfClose = false;
  if (at < 0) parent.children.push(el);
  else parent.children.splice(at, 0, el);
  return el;
}
