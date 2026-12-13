#!/usr/bin/env node
/**
 * vivo 翻译机「文本翻译」一键脚本（翻译网关逆向）
 *
 * 复现 com.vivo.translator (4.5.9.0) 的文本翻译链路：
 *   POST https://vivotrans.vivo.com/translation/query    (V2，无签名，App 默认路径)
 *   POST https://translate.vivo.com/translation/query     (V3，X-AI-GATEWAY 签名，云校验)
 *   签名与 vivo-rev/transcribe.js 的 vivo ASR 完全同款：
 *     Base64(HmacSHA256(appKey, 6行canonical))
 *
 * 多文本按 \n 连接成一个请求（天然支持批量），响应按 \n 拆回逐条对应。
 *
 * 用法：
 *   node translate.js "Hello world"                    # 直接翻译（可跟多个）
 *   node translate.js --from zh-CHS --to en "你好"      # 指定方向
 *   node translate.js --file 文本.txt                   # 翻译文件每一行
 *   node translate.js                                   # 交互输入，空行结束
 *   node translate.js --sign                            # 强制走 V3 云校验签名
 *   node translate.js --plain / --json                  # 只出译文 / 原始响应
 *   ## 凭据（不入库）
 *   APP_ID 必填；签名（--sign / V3 云校验）还要求 APP_KEY。来源见 README，运行时通过环境变量
 *   或 --app-id / --app-key 传入，仓库里不保存明文。
 *
 *   其余环境变量：USER_ID / FROM / TO / SERVER_URL / VERITY_URL / SIGN / VERBOSE
 */
'use strict';

const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const readline = require('readline');

// ---------------------------------------------------------------------------
// 配置（CLI 参数优先，其次环境变量）
// ---------------------------------------------------------------------------
const args = process.argv.slice(2);
// 需要跟一个值的选项：把它和它的值从「待翻译文本」里排除掉
const VALUE_OPTS = new Set(['--from', '--to', '--file', '--server', '--timeout', '--app-id', '--app-key']);
const consumed = new Set();
args.forEach((a, i) => { if (VALUE_OPTS.has(a)) { consumed.add(i); consumed.add(i + 1); } });
const positionals = args.filter((a, i) => !consumed.has(i) && !a.startsWith('-'));

function getOpt(name, fallback) {
  const i = args.indexOf(name);
  return i === -1 ? fallback : args[i + 1];
}

const CONFIG = {
  serverUrl: getOpt('--server', process.env.SERVER_URL || 'https://vivotrans.vivo.com'),
  verityUrl: process.env.VERITY_URL || 'https://translate.vivo.com',
  // vivo 翻译机客户端凭据：来源见 README，不入库。
  appId: getOpt('--app-id', process.env.APP_ID || ''),
  appKey: getOpt('--app-key', process.env.APP_KEY || ''),
  userId: process.env.USER_ID || 'com.vivo.translator',
  from: getOpt('--from', process.env.FROM || 'auto'),
  to: getOpt('--to', process.env.TO || 'zh-CHS'),
  file: getOpt('--file', ''),
  forceSign: args.includes('--sign') || process.env.SIGN === '1',
  json: args.includes('--json'),
  plain: args.includes('--plain'),
  timeout: parseInt(getOpt('--timeout', process.env.TIMEOUT || '30000'), 10) || 30000,
};

if (!CONFIG.appId) {
  console.error([
    '缺少 APP_ID（vivo 翻译机客户端 appId），仓库里不保存明文。',
    '运行时传入：APP_ID=<appid> node translate.js "要翻译的文本"，或 --app-id <appid>。',
  ].join('\n'));
  process.exit(2);
}

const VERBOSE = process.env.VERBOSE === '1';
const USER_AGENT = 'okhttp/4.9.1';

function log(tag, ...out) {
  console.log(...(tag ? [tag, ...out] : out));
}

// ---------------------------------------------------------------------------
// 编码 / 签名（逐字复刻 Java 端）
// ---------------------------------------------------------------------------

// 复刻 java.net.URLEncoder.encode：安全字符 A-Za-z0-9 . - * _ 不编码，
// 空格 -> '+', 其余按 UTF-8 大写百分号编码。
function javaEncode(s) {
  s = String(s);
  let out = '';
  for (const ch of s) {
    if (/[A-Za-z0-9.\-*_]/.test(ch)) out += ch;
    else if (ch === ' ') out += '+';
    else for (const b of Buffer.from(ch, 'utf8')) out += '%' + b.toString(16).toUpperCase().padStart(2, '0');
  }
  return out;
}

// 10 位十六进制随机 nonce（对应 unifiedauth 的 b.d(10)）
function nonce() {
  let out = '';
  for (let i = 0; i < 10; i++) out += crypto.randomInt(16).toString(16);
  return out;
}

// X-AI-GATEWAY 签名：canonical 六行（query 为空，因为参数在表单体）
function sign(path, timestamp, nonceStr) {
  const canonical = [
    'POST',
    path,
    '',
    CONFIG.appId,
    timestamp,
    `x-ai-gateway-app-id:${CONFIG.appId}\nx-ai-gateway-timestamp:${timestamp}\nx-ai-gateway-nonce:${nonceStr}`,
  ].join('\n');
  if (!CONFIG.appKey) throw new Error('缺少 APP_KEY：签名需要应用密钥，用 APP_KEY 环境变量或 --app-key 传入');
  return crypto.createHmac('sha256', CONFIG.appKey).update(canonical, 'utf8').digest('base64');
}

// 设备/SDK 参数（服务器主要校验 appId/签名，device 参数值不强制匹配）
function deviceParams() {
  const vaid = process.env.VAID || '00000000000000';
  return {
    em: vaid,
    model: process.env.MODEL || 'V2309A',
    product: process.env.PRODUCT || 'PD2243',
    deviceType: 'mobile',
    elapsedtime: '0',
    av: '1', an: '1.0.0',
    cs: '0',
    sysVer: '14', appVersion: '1', appVer: '1.0.0',
    appPkgName: 'com.vivo.translator',
    netType: '2', screensize: '1080x2400',
    oaid: '', vaid,
  };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

// POST 表单请求；signed=true 时附加 X-AI-GATEWAY 云校验头
function doPost(host, path, form, signed) {
  const body = Object.entries(form)
    .map(([k, v]) => `${k}=${javaEncode(String(v))}`)
    .join('&');
  const ts = String(Math.floor(Date.now() / 1000));
  const headers = {
    'Content-Type': 'application/x-www-form-urlencoded',
    'User-Agent': USER_AGENT,
    'Content-Length': Buffer.byteLength(body),
  };
  if (signed) {
    const n = nonce();
    headers['X-AI-GATEWAY-APP-ID'] = CONFIG.appId;
    headers['X-AI-GATEWAY-TIMESTAMP'] = ts;
    headers['X-AI-GATEWAY-NONCE'] = n;
    headers['X-AI-GATEWAY-SIGNED-HEADERS'] = 'x-ai-gateway-app-id;x-ai-gateway-timestamp;x-ai-gateway-nonce';
    headers['X-AI-GATEWAY-SIGNATURE'] = sign(path, ts, n);
  }
  return new Promise((resolve, reject) => {
    const m = host.match(/^https:\/\/([^/]+)$/);
    if (!m) return reject(new Error(`非法服务器地址: ${host}`));
    const req = https.request(
      {
        method: 'POST',
        hostname: m[1],
        path,
        headers,
        timeout: CONFIG.timeout,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.write(body);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// 输入解析
// ---------------------------------------------------------------------------

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

// 输入 → 待翻译文本列表（文件 / 命令行 / 交互）
async function resolveInputs() {
  const texts = [];
  const addLine = (t) => { const s = (t || '').trim(); if (s) texts.push(s); };

  if (CONFIG.file) {
    for (const line of fs.readFileSync(CONFIG.file, 'utf8').split(/\r?\n/)) addLine(line);
    return texts;
  }
  if (positionals.length > 0) {
    for (const p of positionals) addLine(p);
    return texts;
  }
  console.log('输入要翻译的文本（每行一条，空行结束）:');
  while (true) {
    const ans = await ask('文本 > ');
    if (!ans) break;
    addLine(ans);
  }
  return texts;
}

// ---------------------------------------------------------------------------
// 翻译
// ---------------------------------------------------------------------------

function buildForm(texts) {
  return {
    text: texts.join('\n'),
    from: CONFIG.from,
    to: CONFIG.to,
    requestId: crypto.randomUUID(),
    appId: CONFIG.appId,
    app: 'com.vivo.translator',
    user_id: CONFIG.userId,
    ...deviceParams(),
  };
}

async function translateOnce(texts, signed) {
  const base = signed ? CONFIG.verityUrl : CONFIG.serverUrl;
  return doPost(base, '/translation/query', buildForm(texts), signed);
}

function parseResponse(resp) {
  let json;
  try {
    json = JSON.parse(resp.body);
  } catch (e) {
    throw new Error(`非 JSON 响应: ${resp.body.slice(0, 300)}`);
  }
  if (resp.status === 401) throw new Error(`HTTP 401 云校验失败（签名无效）: ${resp.body.slice(0, 200)}`);
  const badCode = json.retcode === 10000 || (json.code != null && json.code !== 0);
  if (badCode) {
    throw new Error(`服务端错误 code=${json.code} retcode=${json.retcode} msg=${json.msg || json.message || ''}`);
  }
  return json;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main() {
  console.log('== vivo 翻译机文本翻译（逆向） ==');
  console.log(`方向: ${CONFIG.from} → ${CONFIG.to} | 服务器: ${CONFIG.forceSign ? CONFIG.verityUrl : CONFIG.serverUrl}`);
  if (CONFIG.forceSign) console.log('提示: --sign 强制云校验签名。');

  const texts = await resolveInputs();
  if (texts.length === 0) {
    console.error('没有输入任何文本。');
    process.exit(1);
  }
  console.log(`\n待翻译 ${texts.length} 条（一个请求批量发送）:\n` + texts.map((t, i) => `  ${i + 1}. ${t}`).join('\n') + '\n');

  let resp = await translateOnce(texts, CONFIG.forceSign);
  if (!CONFIG.forceSign && resp.status === 401) {
    if (!CONFIG.appKey) {
      console.error('V2 未签名被拒(401)，且没有 APP_KEY，无法走 V3 签名。设置 APP_KEY 后重试。');
      process.exit(2);
    }
    console.log('V2 未签名被拒(401)，改用 V3 云校验签名重试…');
    resp = await translateOnce(texts, true);
  }

  const json = parseResponse(resp);
  const joined = (json.data && json.data.translation) || '';
  const out = joined ? joined.split('\n') : [];
  const freq = (json.data && json.data.freq) || null;

  if (CONFIG.json) {
    console.log(JSON.stringify(json, null, 2));
    return;
  }

  console.log(`\n======== 翻译结果（${out.length} 条） ========`);
  if (out.length === texts.length) {
    for (let i = 0; i < texts.length; i++) {
      if (CONFIG.plain) console.log(out[i]);
      else { console.log(`[${i + 1}/${texts.length}] 原文: ${texts[i]}`); console.log(`    译文: ${out[i]}`); }
    }
  } else {
    for (const t of out) console.log(t);
    if (out.length < texts.length) console.error(`\n[提示] 返回 ${out.length} 条，少于输入 ${texts.length} 条，可能有行被合并/丢弃。`);
  }
  console.log('==========================================');
  if (freq) console.log(`服务端节流: ${freq}ms`);
}

main().catch((e) => {
  console.error('\n[失败] ' + e.message);
  process.exit(1);
});
