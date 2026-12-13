#!/usr/bin/env node
/**
 * 万唯教育（rayschuban / wanweiedu）公众号 H5 · 登录态浏览 / 下载
 *
 * 抓包来源：该站点 H5 的 Chrome / 微信内置浏览器抓包（.har）
 * 逆向来源：站点入口 bundle /res/4b49de2dc1a705f5f38c.chunk.js（axios 请求拦截器 + 工具模块）
 *
 * 一条链路的端点（老师扫码进来的那一层 → 应用 → 资源 → 直链）：
 *   场景       GET  /channelcenter/v1.0/qrcodeScene/getBase4WechatSimple?sceneId=      → data.messages[]: 每个应用入口 {fromId=appId, fromType, title}
 *   书         GET  /book/v1.0/bookGroup/getBookBase4Applet?sceneId=                   → 书名 / templateId / adviserId / channelId
 *   应用详情   GET  /appcenter/v1.0/app/getDetailById4Wechat?appId=                    → typeCode（PDF / ARTICLE_READING …）
 *   PDF 应用   GET  /appcenter/v1.0/appResource/listByApp4Wechat?appId=                → data[]: fileUrl(PDF) + resourcePdfItems[](逐页 jpg)
 *   诵读应用   GET  /scenarizedapp/v1.0/scenarizedAppResource/getResourceList4Wechat?appId= → data[]: resourceUrl(mp3) + lyricUrl(lrc) + lyricText
 *   单资源     GET  /contentcenter/v1.0/resource/getDetailById4Wechat?resourceId=      → 同上一条资源的 fileUrl + resourcePdfItems
 *   直链下载   GET  oss.wanweiedu.com / oss.5rs.me 上的 pdf / jpg / mp3 / lrc（对象存储公开直链，支持 Range）
 *
 * 鉴权（复刻 bundle：`createEncryption` + axios 请求拦截器）：
 *   1. 每个 GET 都带查询参数 t=<8 位 nonce>；请求头 signature=<md5hex>-<nonce>-<毫秒时间戳>，
 *      其中 md5 的原文是 `<nonce>-<毫秒时间戳>` 再拼死字符串 `RAYS5.0yfzx`（拼接符无），
 *      nonce 里若有 `-` 会先被替换成 `h`。md5 明文里没有密钥，所以脚本可以完全复刻。
 *      nonce 是 H5 自己的时间编码器：字母表 `0-9a-zA-Z_-` 随机洗出 16 个字符做 base16 映射，
 *      编码「今年 1 月 1 日 UTC+8 起的秒数」+「同秒自增计数」，共 8 位。
 *   2. 身份靠 cookie `userInfo`（值是 `wechatUserId=xxx` 这种 params 串，URL 编码后整串放进 cookie）。
 *      内容类接口在请求拦截器里被强制要求 cookie（bundle 的 userInfoCanNull 白名单之外的接口没 cookie 直接报错）。
 *
 * 关于登录态：**本脚本默认不需要你登录**。H5 有一条游客通道 ——
 *   GET /wechat/authorize/getTempUserByLocalCode?localCode=<32 位 md5>
 * 会发一个游客 wechatUserId，用它拼 cookie `userInfo=wechatUserId%3D<id>` 就能读全部公开内容
 * （appResource / scenarizedAppResource / resourceDetail 实测都返回 errCode 0）。
 * 想读「我的」数据（阅读记录、账号余额等）才需要真 cookie。
 *
 * 用法：
 *   node wanweiedu.js                                  # 交互：从 --scene / 剪贴板或 --url 的入口开始，选应用 → 选资源 → 下载
 *   node wanweiedu.js --scene 52151                    # 指定扫码场景号（H5 地址栏 sceneId）
 *   node wanweiedu.js --url "<浏览器里复制的整条地址>"   # 从地址里自动拆出 host/channel/sceneId/bookId/appId
 *   node wanweiedu.js "<整条地址>"                      # 地址也能当位置参数直接粘（--url 等价）
 *                                                      # 什么都不带就抓剪贴板里的地址（刚复制过就不用敲参数）
 *   node wanweiedu.js --app 2159639                    # 直接进某个应用（可给多个）
 *   node wanweiedu.js --resource 147856                # 直接下某个资源号（地址形如 /content/pdf/app/147856）
 *   node wanweiedu.js --scene 52151 --all              # 不问，整场景全下
 *   node wanweiedu.js --app 2159639 --all --out D:\万唯
 *   node wanweiedu.js --app 2159639 --kind pdf,jpg     # 只要 PDF 原件 + 逐页图（默认 pdf,file,mp3,lrc）
 *   node wanweiedu.js --scene 52151 --json             # 场景/资源清单打成 JSON，不下载
 *   node wanweiedu.js --scan-scenes 70800-99000 --concurrency 40 --proxy  # 扫一段场景号建目录索引（可断点续扫）
 *   node wanweiedu.js --scan-books 1-3000              # 扫一段书号建目录索引
 *   node wanweiedu.js --books [--grep 文言文]           # 看索引里扫到的书
 *   node wanweiedu.js --book 483                       # 进「另一本书」：列它配套的应用 → 选资源 → 下载
 *   node wanweiedu.js --book 483 --all --kind pdf      # 另一本书的全部 PDF
 *   node wanweiedu.js --list-apis                      # 打印抓包里整理出的全部接口
 *   node wanweiedu.js --api appResources appId=2159639 # 直接打某一个接口（输出原始报文）
 *
 * 能不能看“其它书”？能。三个全局句柄实测都不需要绑定你的书/账号：
 *   sceneId  GET /channelcenter/v1.0/channelSceneUrl/getBySceneId?sceneId=  → {bookId, bookName}
 *            GET /channelcenter/v1.0/qrcodeScene/getBase4WechatSimple?sceneId= → 该场景挂的应用
 *   bookId   GET /book/v1.0/book/getBaseById?bookId=  → 书名 / 年级学科标签 / 顾问+渠道
 *            GET /book/v1.0/bookAdviser/getAnswerServesByBook?bookId=&channelId=&adviserId= → 配套应用
 *   appId    GET /appcenter/v1.0/appResource/listByApp4Wechat?appId=（或 scenarizedAppResource）→ 资源
 * 应用 id 与域名/公众号无关：weixin65749 的 app 用 weixin65747 的域名照样能读。
 * 所以“扫场景号/书号 → 书 → 应用 → 资源 → 直链”整条链路都通；
 * 唯一例外是 typeCode=VIDEO 的应用（它的视频不在资源列表里，本脚本不处理）。
 *
 * 非交互终端（管道、重定向）下不给 --all 就只打印列表，不下载。
 *
 * 交互命令（应用层是「夹」，资源层是「文」，两层共用同一套按键）：
 *   <序号>          进应用 / 选资源
 *   <序号>,<序号>   一次选多项（夹和文都可以）；1-3 表示区间
 *   a               选中当前全部   c 清空选择
 *   d               下载已选（应用会展开成它下面的资源）
 *   u 或 ..         返回上一层       n / p 翻页
 *   q               退出
 *
 * 参数（CLI > 环境变量 > 默认值）：
 *   --scene      WANWEI_SCENE       扫码场景号（地址栏 sceneId），交互浏览的入口
 *   --book       WANWEI_BOOK        bookId，进这本书（可多给）；对应 --books 看索引
 *   --books                         列出索引里扫到的书（配合 --grep 筛）
 *   --scan-scenes WANWEI_SCAN_SCENES 扫场景号建索引，如 52000-52600（可重跑续扫）
 *   --scan-books  WANWEI_SCAN_BOOKS  扫书号建索引，如 1-3000
 *   --grep       WANWEI_GREP        配合 --books 按书名/书号筛
 *   --limit      WANWEI_LIMIT       一次扫描最多请求多少个号（测试/控量用）
 *   --channel    WANWEI_CHANNEL     channelId，写进 cookie（书类接口靠它认渠道），默认 42
 *   --adviser    WANWEI_ADVISER     adviserId，默认 52
 *   --app        WANWEI_APP         appId，可多给，跳过交互直接进应用
 *   --resource   WANWEI_RESOURCE    resourceId，可多给，直接下指定资源
 *   --url        WANWEI_URL         整条 H5 地址，自动拆出上面这些
 *   --base       WANWEI_BASE       站点根，默认 https://weixin65747.wanweiedu.com
 *   --out        WANWEI_OUT        保存目录，默认当前目录
 *   --kind       WANWEI_KIND       下哪些：pdf,jpg,file,mp3,lrc 任意组合（file=其它单文件原件 doc/ppt/zip…），或 all；默认 pdf,file,mp3,lrc
 *   --all        WANWEI_ALL=1       不问，全部下载（非交互终端下必须给）
 *   --concurrency CONCURRENCY      同时下多少路（1-100，默认 4）；扫描默认 8 路
 *                                  扫元数据可以拉到 32-100；下载开太大容易被上游限速，40-60 比较稳
 *   --proxy      WANWEI_PROXY      走代理，默认自动试 http://127.0.0.1:7890（本机通就走，不通退回直连）
 *   --no-proxy                     不走代理（等效 WANWEI_PROXY=none）
 *   --cookies    WANWEI_COOKIES    cookie 文件（默认脚本目录 .wanweiedu-cookie；- 表示不落盘）
 *   --cookie     WANWEI_COOKIE     直接给 cookie 串（优先级最高，不落盘）
 *   --refresh-cookies              丢掉缓存 cookie，重新从剪贴板读 / 重新申请游客号
 *   --guest                        强制重新申请游客号，不用缓存
 *   --write                        允许调用打点/写入类接口（默认拒绝，见 --list-apis 里标 [写] 的）
 *   --json                         把「要下什么」打成 JSON（场景→应用 / 应用→资源清单），便于接别的脚本
 *   --verbose / VERBOSE=1          打印每次请求的 URL 与结果
 *
 * cookie 怎么拿（只有要看「我的」数据时才需要）：
 *   在已登录的 weixin*.wanweiedu.com 页面按 F12 → Console → 执行 copy(document.cookie) 后直接跑本脚本，
 *   或 Network → 任意请求 → 右键 Copy as cURL 整段粘贴（脚本只取其中的 cookie）。
 *   缓存在 .wanweiedu-cookie 里，约定和 quark-download.js 一样；过期加 --refresh-cookies。
 *   这个文件只是会话缓存（游客号时就是一行 userInfo），别提交。
 *
 * 断点续传：已下完的文件按直链 URL 记在 <out>/.wanweiedu.json，重跑跳过；
 *   没下完的留在同名 .part 里，下次用 Range 从断点继续。空目录/换目录不会互相污染。
 * 扫描缓存：--scan-scenes / --scan-books 的结果记在 <out>/.wanweiedu-index.json，
 *   已扫过的号不再请求（含明确不存在的），所以可以分段反复跑，索引逐次变大；
 *   网络类失败的号**不写缓存**，重跑会重试（写进去的 partial 条目也会被重扫）。
 * 并发：都是同进程内的异步并发 worker 池（HTTP 请求是 IO 等待，不需要真开线程），
 *   扫描用 --scan-concurrency（默认 8，范围 1-100），下载用 --concurrency（默认 4，范围 1-100）。
 *   上限 100 是「别把本机/代理打爆」的经验值。实测走本机 7890、100 路：
 *     书号扫描 ~105 个/秒（501 个 4.8s，0 失败），场景号 ~35 个/秒（每个 2 次请求，201 个 5.7s，0 失败），
 *     下载 74 个小文件 2.5s（0 失败）；4 路只有 ~11 个/秒，32 路 ~50 个/秒。
 *   真开太高时上游偶发 502 会变多，但脚本有 3 次退避重试，失败的号不写缓存，重跑会补。
 * 代理：undici 只在进程启动时读 NODE_USE_ENV_PROXY/HTTPS_PROXY，脚本里现设无效，
 *   所以给了代理时会带环境变量重新 exec 一次自己（stdio 继承，交互/TTY 不受影响）。
 *
 * 说明：
 *   - typeCode=VIDEO 的应用（例如《高一基础题与高考考法》里的“视频讲解 P102 T5”）拿不到文件：
 *     实测 appDetail.resourceFileNum=0，listByApp / listByAppNew / listResourceByApp / getResourcesByCondition4Mobile /
 *     appResourceRar 全部空，appDetail 与 getServerInfo 里也没有任何 URL 字段，
 *     而它二维码的 scene.url 是 weixin.qq.com/q/... 或 qrcode.wanweiedu.com/... 的小程序/短链入口
 *     （阅读器 bundle 里也带着 openTagList:["wx-open-launch-weapp"]）。视频在小程序里，H5 接口不下文件，
 *     脚本会直接标出这类应用并跳过，不再白刷一遍资源接口。
 *   - oss 直链是公开的（无需 cookie、无签名），但图片走 CDN 时会被压一道（如原图 363933B → 实际 252240B）。
 *     要无损就下 PDF 原件：--kind pdf。
 *   - 同一批字节的 Range 请求实测稳定（同 URL 两次全量 md5 一致、首片字节一致），所以分片续传安全。
 *   - /appcenter/v1.0/appResource/listByApp4Wechat 其实不是「PDF 接口」：它按记录自己的
 *     fileCategory（PDF / AUDIO）返，诵读类应用这里回的是 mp3。脚本不看接口名，只看记录字段。
 *   - 音频列表里那列大小是接口给的**源文件**大小，转码后的 mp3 普遍小很多（例：源 1776186B → 实际 590253B），
 *     所以音频不报预估大小，以响应头定长短。
 *   - 打点接口（/commoncenter/v1.0/user/track/report、/analysisengine/**）脚本绝不主动调用，
 *     只在 --list-apis 里列出来（标 [写]），需要 --write 才放行。
 *   - 本机代理是 TUN/fake-IP 且直连不通时，Node 的 fetch 不认 HTTP_PROXY，可在跑之前设
 *     NODE_USE_ENV_PROXY=1（Node 24+ 支持）；本机默认直连可达，不需要。
 */
'use strict';

const { execFileSync, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const readline = require('readline');

// ---------------------------------------------------------------------------
// 参数
// ---------------------------------------------------------------------------
const args = process.argv.slice(2);
const hasFlag = (name) => args.includes(name);
function flagValue(name, fallback) {
  const i = args.indexOf(name);
  if (i === -1 || i + 1 >= args.length) return fallback;
  return args[i + 1];
}

const VALUE_OPTS = new Set([
  '--scene', '--book', '--channel', '--adviser', '--app', '--resource', '--url', '--base',
  '--out', '--kind', '--concurrency', '--cookies', '--cookie', '--api',
  '--scan-scenes', '--scan-books', '--grep', '--limit', '--body', '--proxy',
]);const consumed = new Set();
args.forEach((a, i) => { if (VALUE_OPTS.has(a)) { consumed.add(i); consumed.add(i + 1); } });

// --app / --resource 后面可以连跟多个数字：--app 1 2 3 或 --app 1 --app 2
function multi(flag, envName) {
  const out = [];
  args.forEach((a, i) => {
    if (a !== flag) return;
    for (let j = i + 1; j < args.length && /^\d+$/.test(args[j]); j++) out.push(args[j]);
  });
  const single = flagValue(flag, '');
  if (/^\d+$/.test(single.trim())) out.push(single.trim());
  if (out.length === 0 && envName && process.env[envName]) {
    out.push(...String(process.env[envName]).split(/[,，\s]+/).map((s) => s.trim()).filter((s) => /^\d+$/.test(s)));
  }
  return [...new Set(out)];
}

const ALL_KINDS = ['pdf', 'jpg', 'file', 'mp3', 'lrc'];
function parseKinds(raw) {
  const text = String(raw || '').trim();
  // 默认就把「其它单文件原件」（doc/ppt/zip/mp4…）带上，否则 TEACH_RESOURCE 类试卷会静默漏掉
  const list = (!text || text === 'all') ? (text === 'all' ? ALL_KINDS : ['pdf', 'file', 'mp3', 'lrc'])
    : text.split(/[,，\s]+/).filter(Boolean);
  const bad = list.filter((k) => !ALL_KINDS.includes(k));
  if (bad.length) throw new Error(`--kind 不认识：${bad.join(',')}（可选 ${ALL_KINDS.join('/')} / all）`);
  return new Set(list);
}

// `52000-52600` / `52000` / `52000,52600` 都收，返回 [{from,to}]
function parseRanges(raw) {
  const out = [];
  for (const part of String(raw || '').split(/[,\s]+/).filter(Boolean)) {
    const m = /^(\d+)(?:\s*[-~]\s*(\d+))?$/.exec(part.trim());
    if (!m) throw new Error(`范围看不懂：${part}（写成 from-to 或单个数字）`);
    const from = parseInt(m[1], 10);
    const to = m[2] ? parseInt(m[2], 10) : from;
    out.push({ from: Math.min(from, to), to: Math.max(from, to) });
  }
  if (out.length === 0) throw new Error('范围是空的');
  return out;
}

const CONCURRENCY_RAW = flagValue('--concurrency', process.env.CONCURRENCY || '');
const CONFIG = {
  base: (flagValue('--base', process.env.WANWEI_BASE || '') || 'https://weixin65747.wanweiedu.com').replace(/\/+$/, ''),
  sceneId: flagValue('--scene', process.env.WANWEI_SCENE || ''),
  channelId: flagValue('--channel', process.env.WANWEI_CHANNEL || '42'),
  adviserId: flagValue('--adviser', process.env.WANWEI_ADVISER || '52'),
  appIds: multi('--app', 'WANWEI_APP'),
  resourceIds: multi('--resource', 'WANWEI_RESOURCE'),
  bookIds: multi('--book', 'WANWEI_BOOK_IDS'),
  scanScenes: (() => { const v = flagValue('--scan-scenes', process.env.WANWEI_SCAN_SCENES || ''); return v ? parseRanges(v) : null; })(),
  scanBooks: (() => { const v = flagValue('--scan-books', process.env.WANWEI_SCAN_BOOKS || ''); return v ? parseRanges(v) : null; })(),
  listBooks: hasFlag('--books'),
  grep: flagValue('--grep', process.env.WANWEI_GREP || ''),
  limit: parseInt(flagValue('--limit', process.env.WANWEI_LIMIT || '0'), 10) || 0,
  url: flagValue('--url', process.env.WANWEI_URL || ''),
  out: path.resolve(flagValue('--out', process.env.WANWEI_OUT || '.')),
  kinds: parseKinds(flagValue('--kind', process.env.WANWEI_KIND || '')),
  concurrency: Math.max(1, Math.min(100, parseInt(CONCURRENCY_RAW || '4', 10) || 4)),
  // 扫描的请求都是几十字节的元数据，默认比下载开得大；显式给了 --concurrency 就听用户的
  scanConcurrency: CONCURRENCY_RAW
    ? Math.max(1, Math.min(100, parseInt(CONCURRENCY_RAW, 10) || 4))
    : Math.max(4, Math.min(16, parseInt(CONCURRENCY_RAW || '8', 10) || 8)),
  proxy: (() => {
    if (hasFlag('--no-proxy')) return '';
    const v = String(flagValue('--proxy', process.env.WANWEI_PROXY || '')).trim();
    if (/^(-|none|null|no|direct|off)$/i.test(v)) return '';
    return v || 'auto'; // 没给就试本机 7890（探测不通就退回直连）
  })(),
  all: hasFlag('--all') || process.env.WANWEI_ALL === '1',
  apiName: flagValue('--api', ''),
  json: hasFlag('--json'),
  verbose: hasFlag('--verbose') || process.env.VERBOSE === '1',
  write: hasFlag('--write'),
  refreshCookies: hasFlag('--refresh-cookies'),
  guest: hasFlag('--guest'),
  cookiesFile: (() => {
    const v = flagValue('--cookies', process.env.WANWEI_COOKIES || '');
    if (v.trim() === '') return path.join(__dirname, '.wanweiedu-cookie');
    if (/^(-|none|null|no)$/i.test(v.trim())) return null;
    return v;
  })(),
  inlineCookie: flagValue('--cookie', process.env.WANWEI_COOKIE || ''),
};

const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) ' +
  'Mobile/15E148 MicroMessenger/8.0.49(0x18003124) NetType/WIFI Language/zh_CN';
const TRACE_ID = crypto.randomBytes(16).toString('hex'); // 对应 bundle 里 localStorage 的 SPIDER_SESSION_TRACE_ID

// ---------------------------------------------------------------------------
// 代理：Node 的 fetch（undici）只在进程启动时读 NODE_USE_ENV_PROXY / HTTPS_PROXY，
// 脚本里再写 process.env 已经太晚（实测不生效），所以自己带环境变量重新 exec 一次自己。
// 子进程用 stdio:'inherit'，交互模式/TTY 不受影响；靠 WANWEI_PROXY_APPLIED 防套娃。
// ---------------------------------------------------------------------------
// 交互判定：重新 exec 成带代理的子进程时，把父进程的 TTY 判定继承下去
const IS_TTY = () => process.env.WANWEI_TTY_FORCE === '1' || Boolean(process.stdin.isTTY && process.stdout.isTTY);

function tcpOpen(host, port, timeout = 400) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (ok) => { try { s.destroy(); } catch (e) { /* ignore */ } resolve(ok); };
    s.setTimeout(timeout);
    s.once('connect', () => done(true));
    s.once('timeout', () => done(false));
    s.once('error', () => done(false));
  });
}

// 返回最终生效的代理地址（''=直连）；需要重新 exec 时不会返回（父进程就退出了）
async function applyProxy() {
  if (process.env.WANWEI_PROXY_APPLIED === '1') {
    // 已经是被套上代理环境变量的子进程，报告一下就走
    if (CONFIG.verbose || process.env.WANWEI_PROXY_ECHO === '1') {
      console.log(`代理已生效：${process.env.HTTPS_PROXY || process.env.ALL_PROXY || '(无)'}`);
    }
    return process.env.HTTPS_PROXY || '';
  }
  if (!CONFIG.proxy) return '';

  let url = CONFIG.proxy;
  if (url === 'auto') {
    url = 'http://127.0.0.1:7890';
    const m = /^https?:\/\/([^:/]+):(\d+)/.exec(url);
    if (!(await tcpOpen(m[1], Number(m[2])))) {
      console.log(`本机 ${m[1]}:${m[2]} 不通，改直连（要换代理给 --proxy <url>，要关探测给 --no-proxy）`);
      return '';
    }
  }
  if (!/^https?:\/\//.test(url)) url = `http://${url}`;
  if (CONFIG.verbose) console.log(`走代理 ${url}（重启子进程让它生效）`);
  const r = spawnSync(process.execPath, [__filename, ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: {
      ...process.env,
      NODE_USE_ENV_PROXY: '1',
      HTTP_PROXY: url,
      HTTPS_PROXY: url,
      ALL_PROXY: url,
      WANWEI_PROXY_APPLIED: '1',
      WANWEI_TTY_FORCE: IS_TTY() ? '1' : '',
    },
  });
  process.exit(r.status === null ? 1 : r.status);
}

// ---------------------------------------------------------------------------
// 签名：复刻 bundle 的 utils.createEncryption() 与 8 位 nonce 生成器
// ---------------------------------------------------------------------------
const NONCE_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_-';
const SIGN_SALT = 'RAYS5.0yfzx';
const SIGN_LEN = 16; // 字母表洗出 16 个字符再做 base16 映射

let nonceChars = '';
let yearStart = 0;
let lastSec = '';
let counter = 1;
let lastRand = -1;

// 原实现连续两次取到同一个下标就重抽，这里照抄，保证 nonce 里不会出现连号字符
function pick(n) {
  const t = Math.floor(Math.random() * n);
  if (t === lastRand) return pick(n);
  lastRand = t;
  return t;
}

function shuffleAlphabet() {
  const set = new Set();
  while (set.size < SIGN_LEN) set.add(NONCE_ALPHABET[pick(NONCE_ALPHABET.length)]);
  nonceChars = [...set].join('');
}

// 低位在前的 base16，digit 再整体偏移 shift 后查洗过的字母表
function encodeNonce(num, shift = 0) {
  let done;
  let r = 0;
  let out = '';
  while (!done) {
    out += nonceChars[(((num >> (4 * r)) & 15) + shift) % nonceChars.length];
    done = num < Math.pow(SIGN_LEN, r + 1);
    r += 1;
  }
  return out;
}

// 8 位：7 位「今年 1/1 UTC+8 起的秒数」+ 1 位「同一秒内的自增计数」
function nextNonce() {
  if (!nonceChars) {
    const y = new Date().getFullYear();
    yearStart = Date.UTC(y, 0, 1, -8, 0, 0);
    shuffleAlphabet();
  }
  const sec = Math.floor((Date.now() - yearStart) / 1000);
  if (lastSec === sec) counter += 1;
  else { lastSec = sec; counter = 1; }
  const n = pick(SIGN_LEN);
  return encodeNonce(sec, n) + encodeNonce(counter, n);
}

function md5(text) {
  return crypto.createHash('md5').update(text, 'utf8').digest('hex');
}

// fetch 失败时把真正原因和当前代理一并报出来（undici 只给一句 "fetch failed"，很难查）
async function doFetch(url, opts) {
  try {
    return await fetch(url, opts);
  } catch (e) {
    const cause = (e && e.cause && (e.cause.message || e.cause.code)) || e.message || '';
    const via = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';
    let host = url;
    try { host = new URL(url).host; } catch (e2) { /* 原样输出 */ }
    throw new Error(`连不上 ${host}（${cause}）${via ? ` [经代理 ${via}]` : ' [直连]'}`);
  }
}

// signature = md5("<nonce>-<ms>" + "RAYS5.0yfzx") + "-" + "<nonce>-<ms>"（nonce 里的 - 换成 h）
function makeSignature() {
  const n = nextNonce().replace(/-/g, 'h');
  const t = `${n}-${Date.now()}`;
  return `${md5(t + SIGN_SALT)}-${t}`;
}

// ---------------------------------------------------------------------------
// 接口表：抓包里出现的全部接口。[方法, 路径, 参数名[], 说明, 标记]
//   标记 'w' = 打点 / 写入类，默认拒绝调用（需 --write）；★ = 下载主链路
// ---------------------------------------------------------------------------
const API = {
  // ---- 渠道 / 公众号 ----
  channelInfo:      ['GET', '/channelcenter/v1.0/accountSetting/getOpreateManageInfo', ['officialAccountsId'], '公众号运营信息（名称/域名/支付号）'],
  accountMapping:   ['GET', '/channelcenter/v1.0/accountMapping/getTargetAccountSettingId', ['originAccountSettingId', 'channelName'], '渠道号映射（微信/手机）'],
  accountRandom:    ['GET', '/channelcenter/v1.0/accountSetting/getRandom', ['channelId'], '渠道随机串'],
  appParam:         ['GET', '/channelcenter/v1.0/accountSetting/getAppParam', ['url'], '按地址取渠道参数'],

  // ---- 扫码场景 ----
  sceneBase:        ['GET', '/channelcenter/v1.0/qrcodeScene/getBase4WechatSimple', ['sceneId'], '★ 场景详情 + 应用入口列表（data.messages）'],
  sceneDetail:      ['GET', '/channelcenter/v1.0/qrcodeScene/get4Wechat', ['sceneId'], '场景详情（含 messages）'],
  sceneDetailBase:  ['GET', '/channelcenter/v1.0/qrcodeScene/get4WechatBase', ['sceneId'], '场景详情（不含 messages）'],
  sceneBook:        ['GET', '/channelcenter/v1.0/channelSceneUrl/getBySceneId', ['sceneId'], '★ 场景号 → 书（bookId/bookName/jumpUrl）'],
  bookScenes:       ['GET', '/channelcenter/v1.0/qrcodeScene/listQrcode4All', ['bookId', 'adviserId', 'channelId', 'currentPage', 'numPerPage'], '★ 书 → 全部二维码场景（记录里带应用 URL / bookGroupServes）'],
  bookCatalogScenes: ['GET', '/channelcenter/v1.0/qrcodeScene/listQrcode4BookCatalog', ['bookId', 'adviserId', 'channelId', 'currentPage', 'numPerPage'], '★ 书目录二维码（按篇目，一条一个篇目）'],
  sceneQrMessage:   ['GET', '/channelcenter/v1.0/qrcodeScene/getQrMessageBySceneId4Wechat', ['sceneId'], '场景挂的消息/应用'],
  qrMessage:        ['POST', '/channelcenter/v1.0/qrcodeScene/getQrMessage4Wechat', [], '场景消息（POST 版）'],
  bookInfo4url:     ['GET', '/channelcenter/v1.0/qrcodeScene/getBookInfo4url', ['url'], '按页面 URL 反查书'],
  sceneHasCatalog:  ['GET', '/channelcenter/v1.0/qrcodeScene/hasBookCatalog', ['sceneId'], '场景是否带目录'],
  sceneIsKxd:       ['GET', '/channelcenter/v1.0/qrcodeScene/isKXDBySceneId', ['sceneId'], '是否开学典场景'],

  // ---- 书 ----
  bookBase:         ['GET', '/book/v1.0/bookGroup/getBookBase4Applet', ['sceneId'], '★ 书名 / 册次 / 顾问 / 渠道'],
  bookById:         ['GET', '/book/v1.0/book/getBaseById', ['bookId'], '★ 书基本信息（书名/ISBN/年级学科标签/顾问渠道）'],
  bookByIsbn:       ['GET', '/book/v1.0/book/getJournalPageByIsbn', ['isbn'], '按 ISBN 查书'],
  bookServes:       ['GET', '/book/v1.0/bookAdviser/getAnswerServesByBook', ['bookId', 'channelId', 'adviserId'], '★ 书 → 配套应用/答案服务清单'],
  bookPackServe:    ['GET', '/channelcenter/v1.0/bookPackServe/listBookServe4Wechat', ['bookId', 'adviserId'], '书包服务开关'],
  bookAppList:      ['GET', '/book/v1.0/bookApp/listById', ['bookId', 'adviserId'], '书的直接应用（渠道从 cookie 的 channelId 取）'],
  bookResourceList: ['GET', '/book/v1.0/bookResource/listById', ['bookId', 'adviserId'], '书的资源文件（渠道从 cookie 取）'],
  bookGroupBase:    ['GET', '/book/v1.0/bookGroup/getBookBaseInfo4Applet', ['bookId', 'sceneId'], '书组信息'],
  bookGroupNews:    ['GET', '/book/v1.0/bookGroup/getGroupNewsMaterialById', ['bookGroupId', 'useType', 'classifyId'], '书组素材'],
  bookResourcePage: ['GET', '/book/v1.0/resourcePage/getResourcePageByBookGroupId4Wechat', ['bookGroupId', 'currentPage', 'numPerPage'], '资源页（书信息 + 导航 + 书城列表）'],
  bookRights:       ['GET', '/book/v1.0/rightsSetting/getRightsItemGroupsByBookGroup', ['bookGroupId'], '按书组取权益/资源分组'],
  bookLabels:       ['GET', '/book/v1.0/bookLabel/getBookLabelTrimList', [], '书的年级/学科/版本标签表（173 条）'],
  bookSearch:       ['GET', '/book/v1.0/book/listPage4Wechat', ['currentPage', 'numPerPage'], '我的书分页（需登录，游客恒为空）'],
  hotBooks:         ['GET', '/book/v1.0/search/getHotBookList4H5', [], '热门书'],
  bookJumpState:    ['GET', '/book/v1.0/bookAdviser/getJumpBookState', ['bookId', 'channelId', 'adviserId'], '跳书状态'],
  bookPhoneAuth:    ['GET', '/book/v1.0/bookAdviser/getBookPhoneAuth', ['bookId', 'sceneId', 'adviserId'], '是否开手机号授权'],
  bookAuthUser:     ['GET', '/book/v1.0/bookAuthUser/checkIsHaveAuthWithServer', ['serveId'], '这本书是否已授权'],
  bookAuthCode:     ['POST', '/book/v1.0/bookAuthCode/checkServe', [], '校验授权码', 'w'],
  bookRecommend:    ['GET', '/book/v1.0/resourcePage/getServeRecommendList', ['sceneId', 'bookId', 'channelId', 'adviserId', 'serveId', 'serveType'], '相关推荐'],
  bookCollectState: ['GET', '/book/v1.0/serveCollect/getCollectState', ['serverId', 'serveType'], '收藏状态'],
  bookAdvertising:  ['GET', '/book/v1.0/advertising/get4Wechat', ['adPositionDetail'], '广告位'],
  bookSubscribe:    ['POST', '/book/v1.0/appletHome/getSubscribeState', [], '小程序订阅状态', 'w'],
  bookAppletRecord: ['POST', '/book/v1.0/appletRecord/insert', [], '小程序浏览记录', 'w'],

  // ---- 应用 ----
  appDetail:        ['GET', '/appcenter/v1.0/app/getDetailById4Wechat', ['appId'], '★ 应用详情（typeCode / 标题 / 价格）'],
  appServerInfo:    ['GET', '/appcenter/v1.0/app/getServerInfo', ['serviceId'], '应用服务信息'],
  appTitle:         ['GET', '/appcenter/v1.0/appExtend/getTitleByApp4Wechat', ['appId'], '应用扩展标题'],
  appPrecheck:      ['GET', '/appcenter/v1.0/appPreconditions/checkUser4Wechat', ['appId'], '使用前置条件（是否已填资料）'],
  appPreOptions:    ['GET', '/appcenter/v1.0/appPreconditions/getOptionList4Wechat', ['appId'], '前置条件选项'],
  appProducts:      ['GET', '/appcenter/v1.0/appProduct/listByApp4Wechat', ['appId'], '应用商品'],
  appResources:     ['GET', '/appcenter/v1.0/appResource/listByApp4Wechat', ['appId'], '★ PDF 类应用资源列表（fileUrl + 逐页图）'],
  appShare:         ['GET', '/appcenter/v1.0/appShare/getByApp4Wechat', ['appId'], '分享文案'],
  appShareHigh:     ['GET', '/appcenter/v1.0/appShareHigh/getByApp4Wechat', ['appId'], '分享海报信息'],
  appCatalogs:      ['GET', '/appcenter/v1.0/catalog/getCatalogsByAppId4Mobile', ['appId'], '移动端目录树'],
  appFissionPoster: ['GET', '/appcenter/v1.0/fissionPosterTools/getAppFissionPoster4Wechat', ['appId'], '裂变海报'],
  appInfoCollect:   ['GET', '/appcenter/v1.0/informationCollectTools/getAppOptions4Wechat', ['appId'], '信息收集表单'],
  appJumpBook:      ['GET', '/appcenter/v1.0/jumpBook/getByFromId4Wechat', ['fromId', 'fromType'], '是否跳转到别处'],
  appRelatedInfo:   ['GET', '/appcenter/v1.0/officialAccountTools/getAppRelatedInfo4Wechat', ['appId'], '关联公众号'],
  appPhoneAuth:     ['GET', '/appcenter/v1.0/phoneAuth/getByFromId4Wechat', ['fromId'], '手机号授权配置'],
  appPushEvent:     ['GET', '/appcenter/v1.0/pushEvent/get4BrowseApp', ['appId'], '浏览推送事件'],
  appSafetyChain:   ['GET', '/appcenter/v1.0/safetyChainTools/getSafetyChain4Wechat', ['appId', 'productId'], '防截图 / 水印等限制'],
  appResourceIndex: ['GET', '/appcenter/v1.0/appResource/getIndexInList', ['appId', 'resourceId'], '资源在该应用里的序号'],
  appAddDownload:   ['POST', '/appcenter/v1.0/app/addAppDownload', [], '下载次数上报', 'w'],

  // ---- 诵读 / 图文阅读（scenarizedapp）----
  attachInfo:       ['GET', '/scenarizedapp/v1.0/appAttachInfo/getAppAttachInfo4Mobile', ['appId'], '★ 应用挂载信息（标题 / 产品 / 是否已购）'],
  audioResources:   ['GET', '/scenarizedapp/v1.0/scenarizedAppResource/getResourceList4Wechat', ['appId'], '★ 诵读类资源列表（mp3 + lrc + 歌词）'],
  readCatalogs:     ['GET', '/scenarizedapp/v1.0/catalogFacade/getCatalogsByAppId4Wechat', ['appId'], '★ 诵读目录（教材篇目 / 课标篇目…）'],
  bookRead:         ['GET', '/scenarizedapp/v1.0/bookRead/getBookReadByAppId4Wechat', ['appId', 'resourceId', 'pageId'], '阅读进度'],
  bookPurchase:     ['GET', '/scenarizedapp/v1.0/bookRead/getPurchaseInfoByAppId', ['appId'], '购买信息'],
  recordingList:    ['GET', '/scenarizedapp/v1.0/scenarizedAppRecording/getUserRecordingList', ['currentPage', 'numPerPage', 'appId'], '我的朗读记录'],
  sceneResource:    ['GET', '/scenarizedapp/v1.0/scenarizedAppResource/getResourceList4Wechat', ['appId'], '诵读类资源（分页版 getResourceListPage4Wechat）'],
  sceneResourcePage: ['GET', '/scenarizedapp/v1.0/scenarizedAppResource/getResourceListPage4Wechat', ['appId', 'currentPage', 'numPerPage'], '诵读类资源（分页）'],
  sceneResourceDetail: ['GET', '/scenarizedapp/v1.0/scenarizedAppResource/getResourceDetail', ['appId', 'resourceId'], '场景化应用单条资源'],
  addPlayRecord:    ['POST', '/scenarizedapp/v1.0/audioPlayRecordFacade/addUserPlayRecord', [], '播放记录上报', 'w'],

  // ---- 内容 / 资源 ----
  resourceDetail:   ['GET', '/contentcenter/v1.0/resource/getDetailById4Wechat', ['resourceId'], '★ 单个资源详情（PDF 原件 + 逐页图）'],
  templateDisplay:  ['GET', '/resourcecenter/v1.0/product/getServerTemplateIsDisplay', ['serviceId', 'type'], '模板是否展示'],
  freeCodeExist:    ['GET', '/resourcecenter/v1.0/productFreeCode/checkFreeCodeExist', ['productId'], '有无免费码'],
  freeCodeCount:    ['GET', '/resourcecenter/v1.0/productFreeCode/getFreeCodeCountByProId', ['productId'], '免费码数量'],
  pluginServeList:  ['GET', '/resourcecenter/v1.0/pluginColumn/getServeItemListByProductId4Wechat', ['productId'], '按产品取服务项'],
  rshareShow:       ['POST', '/resourcecenter/v1.0/rshare/isShow', [], '是否展示分享', 'w'],

  // ---- 用户 / 阅读器 ----
  userInfo:         ['GET', '/readercenter/v1.0/wechatUser/getUserInfoForClient', [], '当前微信用户（游客号会报 20040003）'],
  userPhone:        ['GET', '/readercenter/v1.0/wechatUser/getUserPhoneNumber', ['officialAccountsId'], '绑定手机号'],
  userAccount:      ['GET', '/readercenter/v1.0/account/getUserAccountDetail', [], '账号余额'],
  activeItems:      ['GET', '/readercenter/v1.0/active/getActiveItemList', [], '充值活动列表'],
  activePop:        ['GET', '/readercenter/v1.0/active/getActivePopInfo', ['activeType'], '活动弹窗'],
  updateWechatUrl:  ['GET', '/readercenter/v1.0/wechatUser/updateWechatUrl', ['needVerify'], '更新微信头像昵称', 'w'],
  tempUser:         ['GET', '/wechat/authorize/getTempUserByLocalCode', ['localCode'], '★ 游客号（无需登录）'],
  balanceState:     ['GET', '/usercenter/v1.0/channel/getBalanceActivityState', ['channelId'], '渠道充值活动开关'],
  phoneAreaMap:     ['GET', '/usercenter/v1.0/common/getPhoneAreaMap', [], '手机区号表'],
  wxworkQrcode:     ['GET', '/wxwork/v1.0/contact/getWxQrcode4Config', ['targetId', 'type'], '企业微信二维码配置'],
  groupCopyright:   ['GET', '/groupapp/v1.0/groupCopyrightCode/getByAppId4Wechat', ['appId'], '是否开启版权码'],
  audioExpired:     ['GET', '/audioapp/v1.0/buyRecord/checkExpired', ['appId'], '音频购买是否过期'],
  discount:         ['GET', '/promotion/v1.0/discount/getDiscountContent4Wechat', ['typeCode', 'objId', 'fromCode'], '优惠信息'],
  dlApp:            ['GET', '/function/v1.0/dlBook/checkIsDlApp', ['appId'], '是否可通过客户端下载'],
  pushInfo:         ['GET', '/function/v1.0/push/getPushInfo', ['bookId', 'sceneId'], '推送配置'],
  festivalDraw:     ['GET', '/drawapp/v1.0/prize/getFestivalDrawOpen', ['sceneId', 'channelId', 'appId'], '节日抽奖开关'],
  downloadStatement: ['GET', '/commoncenter/v1.0/statement/getDownloadStatementWechat', ['adviserId'], '下载声明'],

  // ---- 打点（脚本不主动调用）----
  trackReport:      ['POST', '/commoncenter/v1.0/user/track/report', [], '埋点上报', 'w'],
  appRecordCreate:  ['POST', '/analysisengine/v1.0/appRecord/create', [], '浏览记录上报', 'w'],
  wechatTrack:      ['POST', '/analysisengine/v1.0/weChatRecord/track', [], '微信埋点上报', 'w'],
};

for (const [name, spec] of Object.entries(API)) {
  if (spec[1].startsWith('//')) spec[1] = spec[1].slice(1);
  if (spec[3] && spec[3].startsWith('★')) spec.push('★');
}

// ---------------------------------------------------------------------------
// 会话：cookie / 游客号
// ---------------------------------------------------------------------------
let SESSION = { header: '', source: '' };

function readClipboard() {
  const buf = execFileSync('powershell', ['-NoProfile', '-Command',
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Clipboard -Raw'], { encoding: 'buffer' });
  return buf.toString('utf8').replace(/^\uFEFF/, '').trim();
}

// 剪贴板只读一次：它既可能是 cookie，也可能是刚复制的 H5 整条地址
let _clipboard = null;
function clipboard() {
  if (_clipboard === null) {
    try { _clipboard = readClipboard(); } catch { _clipboard = ''; }
  }
  return _clipboard;
}

// 剪贴板里可能是：裸 cookie 串 / Chrome Copy as cURL 整段 / 导出的 cookies JSON
function extractCookie(text) {
  const s = String(text || '').trim();
  if (!s || s[0] === '[' || s[0] === '{') return s;
  if (!/^curl\b/i.test(s)) return s.replace(/^cookie:\s*/i, '');
  const tokens = tokenizeCurl(s);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const inline = /^(?:-b|--cookie)=([\s\S]+)$/.exec(t);
    if (inline) return inline[1];
    if (/^(-b|--cookie)$/.test(t) && tokens[i + 1]) return tokens[i + 1];
    const h = /^(?:-H|--header)$/.test(t) ? tokens[i + 1] : (/^(?:-H|--header)=/.test(t) ? t.replace(/^(?:-H|--header)=/, '') : null);
    if (h) {
      const m = /^cookie:\s*([\s\S]+)$/i.exec(h);
      if (m) return m[1].trim();
    }
  }
  throw new Error('这段 curl 里没有 -b / --cookie，也没有 Cookie 请求头。');
}

function tokenizeCurl(s) {
  const out = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) { if (c === quote) quote = ''; else cur += c; continue; }
    if (c === '\\' && /\s/.test(s[i + 1] || '')) { i += 1; continue; }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (/\s/.test(c)) { if (cur) { out.push(cur); cur = ''; } continue; }
    cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

// 只要 cookie 里带 userInfo= 就认（其余键原样透传）
function normalizeCookieText(raw) {
  let s = extractCookie(raw);
  if (!s) return '';
  if (s[0] === '{' || s[0] === '[') {
    let arr;
    try { arr = JSON.parse(s); } catch { return ''; }
    const list = Array.isArray(arr) ? arr : (Array.isArray(arr.cookies) ? arr.cookies : []);
    const pairs = list.filter((c) => c && c.name).map((c) => `${c.name}=${c.value}`);
    if (pairs.length === 0) return '';
    s = pairs.join('; ');
  }
  const has = s.split(/;\s*/).some((p) => /^userInfo=/.test(p.trim()));
  return has ? s : '';
}

const COOKIE_HELP = [
  '拿不到可用 cookie（缺 userInfo）。三条路：',
  '  1) 不登录也行：脚本会自动申请游客号（加 --guest 强制重来）；',
  '  2) 在已登录的 weixin*.wanweiedu.com 页面 F12 → Console 执行 copy(document.cookie)，再跑本脚本从剪贴板读；',
  '  3) F12 → Network → 任选一条请求 → 右键 Copy as cURL，整段复制后跑本脚本。',
].join('\n');

async function requestRaw(name, params = {}, { body = null, cookieOverride = null, retry = true, allowWrite = false } = {}) {
  const spec = API[name];
  if (!spec) throw new Error(`没有这个接口：${name}（--list-apis 看全部）`);
  if (spec[4] === 'w' && !allowWrite && !CONFIG.write) {
    throw new Error(`${name} 是打点/写入类接口，默认不调用；确要调用加 --write`);
  }
  const method = spec[0];
  const reqPath = spec[1];
  const query = { ...params };
  if (method === 'GET' && query.t === undefined) query.t = nextNonce();
  const qs = new URLSearchParams(query).toString();
  const headers = {
    accept: 'application/json, text/plain, */*',
    'accept-language': 'zh-CN,zh;q=0.9',
    'user-agent': UA,
    origin: CONFIG.base,
    referer: `${CONFIG.base}/`,
    signature: makeSignature(),
    traceid: TRACE_ID,
  };
  const cookie = cookieOverride !== null ? cookieOverride : SESSION.header;
  if (cookie) headers.cookie = cookie;
  let payload = null;
  if (body !== null && body !== undefined) {
    headers['content-type'] = 'application/json;charset=UTF-8';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const url = `${CONFIG.base}${reqPath}${qs ? `?${qs}` : ''}`;
  if (CONFIG.verbose) console.log(`${method} ${url}${payload ? `\n  body: ${payload}` : ''}`);
  const res = await doFetch(url, { method, headers, body: payload });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { throw new Error(`HTTP ${res.status} 非 JSON：${text.slice(0, 200)}`); }
  if (CONFIG.verbose) console.log(`  → HTTP ${res.status} ${JSON.stringify(json).slice(0, 400)}`);

  // 登录态失效（游客号会被回收，真 cookie 会过期）→ 重取一次再试
  const notLoggedIn = [401, 403].includes(res.status)
    || [602, 90040005].includes(json.errCode)
    || (res.status === 400 && /cookie|未登录/i.test(json.message || ''));
  if (notLoggedIn && retry && SESSION.source !== 'inline') {
    if (CONFIG.verbose) console.log('  登录态失效，重新申请游客号后重试一次');
    await bootstrapGuest({ force: true });
    return requestRaw(name, params, { body, retry: false, allowWrite });
  }
  if (json.errCode !== 0) {
    const err = new Error(`${name} 失败：errCode=${json.errCode} ${json.message || ''}（HTTP ${res.status}）`);
    err.errCode = json.errCode;
    err.payload = json;
    throw err;
  }
  return json;
}

// 业务层统一出口：返回 data（大多数接口），拿不到 data 就返回整个报文
async function api(name, params = {}, opts = {}) {
  const json = await requestRaw(name, params, opts);
  return json && Object.prototype.hasOwnProperty.call(json, 'data') ? json.data : json;
}

async function apiOrNull(name, params) {
  try { return await api(name, params); } catch { return null; }
}

// 游客号：无需登录即可读全部公开内容。
// cookie 里多带一个 channelId 是跟 H5 的 saveCookieUser 对齐的：
// 书类接口（bookApp/bookResource/listById）把「渠道标识」也从 userInfo 里取，不带就报「渠道标识不能为空」。
async function bootstrapGuest({ force = false } = {}) {
  if (SESSION.guestId && !force) {
    SESSION.header = guestCookieHeader(SESSION.guestId);
    SESSION.source = 'guest';
    return;
  }
  const localCode = md5(`${UA}${Math.random()}${Math.random()}${Date.now()}`);
  const json = await requestRaw('tempUser', { localCode }, { cookieOverride: '', retry: false });
  const id = json.data && json.data.wechatUserId;
  if (!id) throw new Error(`申请游客号失败：${JSON.stringify(json)}`);
  SESSION.guestId = id;
  SESSION.header = guestCookieHeader(id);
  SESSION.source = 'guest';
  if (CONFIG.verbose) console.log(`游客号 wechatUserId=${id}（officialAccountsId=${json.data.officialAccountsId}，channelId=${CONFIG.channelId}）`);
}

function guestCookieHeader(id) {
  return `userInfo=${encodeURIComponent(`wechatUserId=${id}&channelId=${CONFIG.channelId}`)}`;
}

function saveGuestCookie() {
  if (!CONFIG.cookiesFile || !SESSION.guestId) return;
  try {
    // 别把用户的真 cookie 覆盖成游客号（--guest 是想临时用游客态，不是想丢登录态）
    if (fs.existsSync(CONFIG.cookiesFile)) {
      const old = normalizeCookieText(fs.readFileSync(CONFIG.cookiesFile, 'utf8'));
      const m = old ? /(?:^|;\s*)userInfo=([^;]*)/.exec(old) : null;
      const isGuest = m && /^wechatUserId=\d+(?:&channelId=\d+)?$/.test(decodeURIComponent(m[1]).trim());
      if (old && !isGuest) return;
    }
    fs.writeFileSync(CONFIG.cookiesFile, `${SESSION.header}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch (e) { /* 缓存写不进去不影响使用 */ }
}

async function initSession() {
  if (CONFIG.inlineCookie) {
    const text = normalizeCookieText(CONFIG.inlineCookie);
    if (!text) throw new Error('--cookie 里没有 userInfo。\n' + COOKIE_HELP);
    SESSION = { header: text, source: 'inline' };
    return;
  }
  if (!CONFIG.guest && !CONFIG.refreshCookies && CONFIG.cookiesFile && fs.existsSync(CONFIG.cookiesFile)) {
    const text = normalizeCookieText(fs.readFileSync(CONFIG.cookiesFile, 'utf8'));
    if (text) {
      SESSION = { header: text, source: 'file' };
      const m = /(?:^|;\s*)userInfo=([^;]*)/.exec(text);
      // 只有恰好是 `wechatUserId=<数字>` 才算游客号；真登录的 userInfo 里还有别的键，
      // 否则真 cookie 过期后会被默默降级成游客号，个人数据接口白白失败。
      const gm = m ? /^wechatUserId=(\d+)(?:&channelId=\d+)?$/.exec(decodeURIComponent(m[1]).trim()) : null;
      SESSION.source = gm ? 'guest' : 'user';
      if (gm) SESSION.guestId = gm[1];
      const ch = m && /(?:^|&)channelId=(\d+)/.exec(decodeURIComponent(m[1]));
      if (gm && ch) CONFIG.channelId = ch[1];
      return;
    }
    if (CONFIG.verbose) console.log(`缓存 cookie 不可用，改走游客号：${CONFIG.cookiesFile}`);
  }
  if (CONFIG.refreshCookies && CONFIG.cookiesFile && fs.existsSync(CONFIG.cookiesFile)) fs.rmSync(CONFIG.cookiesFile);
  // 剪贴板里有 cookie 就用（用户刚 F12 复制的场景），否则直接申请游客号
  if (IS_TTY() && !CONFIG.guest) {
    const clip = normalizeCookieText(clipboard());
    if (clip) {
      SESSION = { header: clip, source: 'clipboard' };
      if (CONFIG.cookiesFile) fs.writeFileSync(CONFIG.cookiesFile, `${clip}\n`, { encoding: 'utf8', mode: 0o600 });
      console.log(`已从剪贴板取到 cookie 并缓存到 ${CONFIG.cookiesFile}`);
      return;
    }
  }
  await bootstrapGuest({ force: true });
  saveGuestCookie();
}

// ---------------------------------------------------------------------------
// 业务：场景 → 应用 → 资源
// ---------------------------------------------------------------------------
function parseEntryUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  // 先看像不像本站地址，免得把 cookie 串 / 任意文本猜成一个“网址”
  if (!/wanweiedu\.com/i.test(s) && !/\/W?\d+\/C\d+\//.test(s)) return null;
  let u;
  try { u = new URL(/^https?:\/\//.test(s) ? s : `https://${s}`); } catch { return null; }
  const out = { base: u.origin };
  const host = /^weixin(\d+)\./.exec(u.hostname);
  if (host) out.accountId = host[1];
  const pathMatch = /^\/(?:ar\/)?W?(\d+)\/C(\d+)(?:\/.*)?$/.exec(u.pathname);
  if (pathMatch) { out.accountId = out.accountId || pathMatch[1]; out.channelId = pathMatch[2]; }
  const appInPath = /\/A(\d+)\//.exec(u.pathname) || /\/application\/(\d+)\//.exec(u.pathname);
  if (appInPath) out.appId = appInPath[1];
  const resInPath = /\/content\/[a-z]+\/app\/(\d+)/.exec(u.pathname);
  if (resInPath) out.resourceId = resInPath[1];
  const q = u.searchParams;
  if (q.get('sceneId')) out.sceneId = q.get('sceneId');
  if (q.get('bookId')) out.bookId = q.get('bookId');
  if (q.get('channelId')) out.channelId = q.get('channelId');
  if (q.get('adviserId')) out.adviserId = q.get('adviserId');
  if (q.get('appId')) out.appId = q.get('appId');
  if (q.get('resourceId')) out.resourceId = q.get('resourceId');
  // 一个有用的字段都没拆出来就不算入口（比如只有域名的首页地址）
  if (!out.sceneId && !out.appId && !out.resourceId && !out.bookId && !out.channelId) return null;
  return out;
}

// 未消费的位置参数：`--api node=1` 之外的裸参数（可能是被粘错地方的整条地址）
function positionalArgs() {
  return args.filter((a, i) => !consumed.has(i) && !a.startsWith('-') && !/^[A-Za-z_][\w.-]*=/.test(a));
}

// 入口三选一：--url → 位置参数里的地址 → 剪贴板里的地址（什么都没给时才动剪贴板）
function applyEntryUrl() {
  const candidates = [];
  if (CONFIG.url) candidates.push(CONFIG.url);
  else {
    for (const a of positionalArgs()) if (/wanweiedu\.com/i.test(a)) candidates.push(a);
    if (candidates.length === 0 && !CONFIG.sceneId && CONFIG.appIds.length === 0 && CONFIG.resourceIds.length === 0) {
      const c = clipboard();
      if (c) candidates.push(c);
    }
  }
  for (const c of candidates) {
    const parsed = parseEntryUrl(c);
    if (!parsed) continue;
    if (parsed.base) CONFIG.base = parsed.base.replace(/\/+$/, '');
    if (parsed.sceneId) CONFIG.sceneId = parsed.sceneId;
    if (parsed.channelId) CONFIG.channelId = parsed.channelId;
    if (parsed.adviserId) CONFIG.adviserId = parsed.adviserId;
    if (parsed.appId) CONFIG.appIds.push(parsed.appId);
    if (parsed.resourceId) CONFIG.resourceIds.push(parsed.resourceId);
    CONFIG.appIds = [...new Set(CONFIG.appIds)];
    CONFIG.resourceIds = [...new Set(CONFIG.resourceIds)];
    CONFIG.url = c; // 记下来，后面用它区分“粘对了”和“粘错了”
    if (CONFIG.verbose) {
      console.log(`入口：sceneId=${CONFIG.sceneId || '-'} appId=${CONFIG.appIds.join(',') || '-'} resourceId=${CONFIG.resourceIds.join(',') || '-'} channelId=${CONFIG.channelId}`);
    }
    return;
  }
}

// 场景里的应用入口（qrcodeScene/getBase4WechatSimple 的 data.messages）
async function sceneApps(sceneId) {
  const data = await api('sceneBase', { sceneId });
  const list = (data && data.messages) || [];
  const apps = [];
  for (const m of list) {
    const id = String(m.fromId || '');
    if (!/^\d+$/.test(id)) continue;
    apps.push({
      appId: id,
      title: m.title || m.shortTitle || `应用 ${id}`,
      lead: m.serviceLead || '',
      type: m.fromType || m.typeCode || '',
      cover: m.coverImg || m.picUrl || '',
      raw: m,
    });
  }
  return { scene: data, apps };
}

// 资源归类：appResource/listByApp4Wechat 与 scenarizedAppResource/getResourceList4Wechat
// 返回形状不同（前者 fileUrl + resourcePdfItems，后者 resourceUrl + duration + catalogName），
// 统一成 { kind, resourceId, name, … }。kind 完全按记录自己声明的 fileCategory/fileType 判，不看接口名。
const AUDIO_EXTS = ['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.mp4', '.wma', '.amr'];
const DOC_EXTS = ['.doc', '.docx', '.pdf', '.ppt', '.pptx', '.xls', '.xlsx', '.zip', '.rar', '.7z', '.txt', '.csv', '.jpg', '.png'];

function extFromUrl(url, fallback) {
  const m = /\.([a-z0-9]{2,4})(?:\?|#|$)/i.exec(String(url || ''));
  if (!m) return fallback;
  const ext = `.${m[1].toLowerCase()}`;
  return (AUDIO_EXTS.includes(ext) || DOC_EXTS.includes(ext)) ? ext : fallback;
}

function normalizeResource(r) {
  const fileType = String(r.fileType || '').toLowerCase();
  const fileCategory = String(r.fileCategory || '').toUpperCase();
  const url = r.fileUrl || r.resourceUrl || '';
  const pages = Array.isArray(r.resourcePdfItems) ? r.resourcePdfItems : [];
  const base = {
    appId: String(r.appId || ''),
    resourceId: String(r.resourceId || ''),
    name: r.resourceName || r.fileName || `resource-${r.resourceId}`,
    size: r.fileSize || 0,
    catalogName: r.catalogName || '',
    raw: r,
  };
  const isPdf = pages.length > 0 || fileCategory === 'PDF' || fileType === 'pdf' || /\.pdf(\?|$)/i.test(url);
  if (isPdf) {
    return {
      ...base,
      kind: 'pdf',
      fileUrl: r.fileUrl || '',
      pages: pages.slice().sort((a, b) => (a.seqNum || 0) - (b.seqNum || 0)),
    };
  }
  const isAudio = fileCategory === 'AUDIO' || AUDIO_EXTS.includes(`.${fileType}`) || AUDIO_EXTS.includes(extFromUrl(url, '')) || (!!r.resourceUrl && !r.fileUrl);
  if (isAudio) {
    const audioUrl = r.resourceUrl || r.fileUrl || '';
    return {
      ...base,
      kind: 'audio',
      audioUrl,
      ext: extFromUrl(audioUrl, '.mp3'),
      duration: r.duration || 0,
      lyricUrl: r.lyricUrl || '',
    };
  }
  // 其它单文件原件：WORD / PPT / EXCEL / ZIP / MP4 …（名师资源包里的试卷大多是 doc）
  return {
    ...base,
    kind: 'file',
    fileUrl: url,
    ext: extFromUrl(url, path.extname(String(base.name)).toLowerCase() || '.bin'),
    fileLabel: (fileCategory || fileType || 'FILE').toUpperCase(),
  };
}

// 两份列表用同一个 resourceId 指的是同一条：先出现的那份定位置，后来者只补缺字段
function mergeResourceItems(lists) {
  const map = new Map();
  for (const list of lists) {
    for (const it of list) {
      const key = `${it.kind}:${it.resourceId}`;
      const prev = map.get(key);
      if (!prev) { map.set(key, it); continue; }
      for (const [k, v] of Object.entries(it)) {
        if (k === 'raw') continue;
        const empty = prev[k] === undefined || prev[k] === '' || prev[k] === 0 || (Array.isArray(prev[k]) && prev[k].length === 0);
        const useful = v !== undefined && v !== '' && v !== 0 && !(Array.isArray(v) && v.length === 0);
        if (empty && useful) prev[k] = v;
      }
    }
  }
  return [...map.values()];
}

// 一个应用下的全部资源：诵读列表在前（它按目录排好了序），PDF 列表在后
// typeHint='VIDEO'（从场景记录/索引里带过来的）直接短路：
//   VIDEO 类应用的 resourceFileNum 就是 0，listByApp / listResourceByApp / getResourcesByCondition /
//   appResourceRar / contentcenter 全部返回空，appDetail 与 getServerInfo 里也没有任何 URL 字段，
//   而它二维码的 scene.url 是 weixin.qq.com/q/... 小程序短链——视频在小程序里，H5 这套接口拿不到文件。
//   旧版不管这个，每个 VIDEO 应用还要白刷 5 个请求再报「0 项资源」，因为把原因误归到 --kind 上。
async function appResources(appId, hintTitle, typeHint) {
  if (String(typeHint || '').toUpperCase() === 'VIDEO') {
    return { appId, title: hintTitle || `app${appId}`, type: 'VIDEO', video: true, items: [], catalogs: [], detail: null };
  }
  const [appList, sceneList, detail, attach, catalogs] = await Promise.all([
    apiOrNull('appResources', { appId }),
    apiOrNull('audioResources', { appId }),
    typeHint ? Promise.resolve(null) : apiOrNull('appDetail', { appId }),
    apiOrNull('attachInfo', { appId }),
    apiOrNull('readCatalogs', { appId }),
  ]);
  const type = (detail && detail.typeCode) || typeHint || '';
  const title = (detail && detail.title) || (attach && attach.title) || hintTitle || `app${appId}`;
  if (String(type).toUpperCase() === 'VIDEO') {
    return { appId, title, type, video: true, items: [], catalogs: [], detail };
  }
  const items = mergeResourceItems([
    (Array.isArray(sceneList) ? sceneList : []).map(normalizeResource),
    (Array.isArray(appList) ? appList : []).map(normalizeResource),
  ]);
  return {
    appId,
    title,
    type,
    video: false,
    items,
    catalogs: Array.isArray(catalogs) ? catalogs : [],
    detail,
  };
}

const VIDEO_NOTE = '视频在微信小程序里，H5 资源接口不返文件（resourceFileNum=0），跳过';

async function resourceById(resourceId) {
  const d = await api('resourceDetail', { resourceId });
  return normalizeResource(d);
}

// ---------------------------------------------------------------------------
// 书 / 场景索引：扫描发现的目录，落在 <out>/.wanweiedu-index.json
//   场景号（sceneId）是全局句柄：channelSceneUrl 能把任意 sceneId 解成 bookId+书名，
//   sceneBase 再给出该场景挂的应用；应用 id 又是全局的（换域名/公众号照样能读）。
//   所以扫一遍场景号就等于把全店目录拓下来。书号（bookId）也一样，bookById 逐个可查。
// ---------------------------------------------------------------------------
const indexPath = () => path.join(CONFIG.out, '.wanweiedu-index.json');
let index = { version: 1, scenes: {}, books: {} };

function loadIndex() {
  try {
    const obj = JSON.parse(fs.readFileSync(indexPath(), 'utf8'));
    if (obj && obj.scenes && obj.books) index = obj;
  } catch (e) { /* 第一次跑没有索引 */ }
}

// 写入前先把手头文件里「别人写进去的」条目并回来，再原子替换。
// 不这么做的话，两个并发扫描会互相覆盖：后写的那个拿着自己启动时的快照，
// 把对方刚扫到的整段目录抹掉（本机实测真的发生：3900 本书的扫描结果被一个并行的场景扫描清空）。
let lastWrittenSize = -1;
function saveIndex() {
  const f = indexPath();
  try {
    fs.mkdirSync(CONFIG.out, { recursive: true });
    try {
      const st = fs.statSync(f);
      if (st.size !== lastWrittenSize) { // 只在自己没写过 / 文件被改过时才读+并
        const cur = JSON.parse(fs.readFileSync(f, 'utf8'));
        for (const k of ['scenes', 'books']) {
          if (!cur || !cur[k]) continue;
          for (const [id, v] of Object.entries(cur[k])) if (!index[k][id]) index[k][id] = v;
        }
      }
    } catch (e) { /* 文件不存在 / 正在被别人替换 */ }
    const body = JSON.stringify(index);
    const tmp = `${f}.tmp`;
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, f); // 原子替换：读的人永远看到完整文件
    lastWrittenSize = Buffer.byteLength(body);
  } catch (e) {
    console.error(`索引写入失败：${e.message}`);
  }
}

function indexApps(messages) {
  return (messages || [])
    .filter((m) => /^\d+$/.test(String(m.fromId || '')))
    .map((m) => [String(m.fromId), String(m.fromType || m.typeCode || ''), String(m.title || '')]);
}

function appsFromIndex(entry) {
  return (entry.a || []).map(([appId, type, title]) => ({ appId, type, title, lead: '', cover: '' }));
}

// 并发扫一批 id；已经记过的（含明确不存在的）不重扫；网络类错误重试且**不落盘**，下次还会再来
async function scanBatch(kind, ids, one) {
  const store = kind === 'scenes' ? index.scenes : index.books;
  const todo = ids.filter((id) => !store[id] || (store[id].partial && !store[id].miss));
  console.log(`${kind === 'scenes' ? '场景号' : '书号'}共 ${ids.length} 个，本次需要请求 ${todo.length} 个` +
    (todo.length !== ids.length ? `（${ids.length - todo.length} 个已在索引里）` : '') +
    `，并发 ${CONFIG.scanConcurrency} 路`);
  if (todo.length === 0) return { hit: 0, miss: 0 };
  let hit = 0;
  let miss = 0;
  let done = 0;
  let cursor = 0;
  let failed = 0;
  const worker = async () => {
    while (cursor < todo.length) {
      const id = todo[cursor];
      cursor += 1;
      let entry;
      let lastErr = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try { entry = await one(id); lastErr = null; break; }
        catch (e) {
          lastErr = e;
          await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
        }
      }
      if (lastErr) {
        failed += 1; // 不写进索引，下次重跑会重试
        if (failed <= 5 || failed % 25 === 0) console.error(`  ${id} 失败（已重试 3 次）：${lastErr.message}`);
        if (failed > 200) throw new Error('失败太多，停下（索引已保存，重跑会继续并重试这些）');
      } else if (entry) {
        store[id] = entry;
        hit += 1;
      } else {
        store[id] = { miss: 1 };
        miss += 1;
      }
      done += 1;
      if (done % 25 === 0 || done === todo.length) {
        saveIndex();
        process.stdout.write(`\r  已扫 ${done}/${todo.length}，命中 ${hit}，不存在 ${miss}，失败 ${failed}   `);
      }
      if (CONFIG.limit && hit + miss >= CONFIG.limit) break;
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONFIG.scanConcurrency, todo.length) }, worker));
  saveIndex();
  process.stdout.write('\n');
  return { hit, miss, failed };
}

async function scanScenes() {
  loadIndex();
  const ids = [];
  for (const { from, to } of CONFIG.scanScenes) {
    if (to - from > 200000) throw new Error(`范围太大：${from}-${to}`);
    for (let i = from; i <= to; i++) ids.push(i);
  }
  const r = await scanBatch('scenes', ids, async (sceneId) => {
    // 50010005 = 二维码不存在，算确定性 miss；其它错误（网络/网关）往上抛，交给重试
    let book;
    try { book = await api('sceneBook', { sceneId }); }
    catch (e) { if (e.errCode === 50010005) return null; throw e; }
    if (!book || !book.bookId) return null;
    const entry = { b: book.bookId, n: book.bookName || '' };
    try {
      const detail = await api('sceneBase', { sceneId });
      const apps = indexApps(detail && detail.messages);
      if (apps.length) entry.a = apps;
    } catch (e) {
      entry.partial = 1; // 书拿到了、应用没拿到，下次重跑补
    }
    return entry;
  });
  console.log(`场景扫描完成：命中 ${r.hit}，不存在 ${r.miss}` + (r.failed ? `，失败待重试 ${r.failed}` : '') + ` → ${indexPath()}`);
  printBooks();
}

async function scanBooks() {
  loadIndex();
  const ids = [];
  for (const { from, to } of CONFIG.scanBooks) {
    if (to - from > 200000) throw new Error(`范围太大：${from}-${to}`);
    for (let i = from; i <= to; i++) ids.push(i);
  }
  const r = await scanBatch('books', ids, async (bookId) => {
    const b = await api('bookById', { bookId }); // errCode 0 但没书名 = 这本书不存在
    if (!b || !b.bookName) return null;
    const adv = b.bookAdviserDto || {};
    return {
      n: b.bookName,
      adv: adv.adviserId || 0,
      ch: adv.channelId || 0,
      t: b.templetId || 0,
      g: b.graLabelId || 0,
      s: b.subLabelId || 0,
      v: b.verLabelId || 0,
      vo: b.volLabelId || 0,
    };
  });
  console.log(`书号扫描完成：命中 ${r.hit}，不存在 ${r.miss}` + (r.failed ? `，失败待重试 ${r.failed}` : '') + ` → ${indexPath()}`);
  printBooks();
}

// 从场景记录里抽出应用 id：记录可能直接给 bookGroupServes[]，也可能只给一个带 /application/<id>/ 或 /A<id>/ 的 URL
function appsFromSceneRecord(r, via) {
  const out = [];
  for (const s of r.bookGroupServes || []) {
    out.push({ appId: String(s.serveId), type: s.typeCode || s.serveType || '', title: s.serveName || '', lead: '', cover: s.picUrl || '', via });
  }
  const m = /\/application\/(\d+)\//.exec(r.url || '') || /\/A(\d+)\//.exec(r.url || '');
  if (m) out.push({ appId: m[1], type: r.fromType || r.typeCode || '', title: r.sceneName || '', lead: '', cover: '', via });
  return out;
}

// 书 → 应用入口：四个来源合并（本地场景索引 → 书的二维码 → 书目录二维码 → 配套服务）
async function bookApps(bookId) {
  loadIndex();
  const cached = index.books[bookId];
  const rec = await apiOrNull('bookById', { bookId });
  if (!rec || !rec.bookName) throw new Error(`bookId ${bookId} 没有这本书（bookBase 空）`);
  const adv = rec.bookAdviserDto || {};
  const adviserId = adv.adviserId || (cached && cached.adv) || 0;
  const channelId = adv.channelId || (cached && cached.ch) || CONFIG.channelId;
  index.books[bookId] = {
    n: rec.bookName, adv: adviserId, ch: channelId, t: rec.templetId || 0,
    g: rec.graLabelId || 0, s: rec.subLabelId || 0, v: rec.verLabelId || 0, vo: rec.volLabelId || 0,
  };
  const apps = [];
  const seen = new Set();
  const add = (appId, type, title, lead, cover, via) => {
    const id = String(appId);
    if (!/^\d+$/.test(id) || seen.has(id)) return;
    seen.add(id);
    apps.push({ appId: id, type, title, lead, cover, via });
  };

  // 1) 本地场景索引（扫过就不用再请求）
  const indexed = Object.entries(index.scenes).filter(([, v]) => String(v.b) === String(bookId));
  for (const [sceneId, v] of indexed) {
    for (const a of appsFromIndex(v)) add(a.appId, a.type, a.title, '', '', `scene${sceneId}`);
  }

  // 2) 书的二维码场景（分页拉完；记录里常常直接带应用 URL）
  const sceneIds = new Set();
  for (const name of ['bookScenes', 'bookCatalogScenes']) {
    if (!adviserId) break;
    let page = 0;
    for (;;) {
      const d = await apiOrNull(name, { bookId, adviserId, channelId, currentPage: page, numPerPage: 200 });
      const list = (d && d.recordList) || [];
      for (const r of list) {
        if (r.sceneId) sceneIds.add(String(r.sceneId));
        for (const a of appsFromSceneRecord(r, `${name}:${r.sceneId || ''}`)) add(a.appId, a.type, a.title, a.lead, a.cover, a.via);
      }
      page += 1;
      if (list.length === 0 || !d || page >= (d.pageCount || 0)) break;
    }
  }

  // 3) 配套服务（答案类）
  if (adviserId) {
    const serves = await apiOrNull('bookServes', { bookId, channelId, adviserId });
    for (const s of Array.isArray(serves) ? serves : []) {
      add(s.serveId, s.fromType || s.serveType, s.serveName, s.fromTypeName, s.coverImg, 'serve');
    }
  }

  // 4) 既没在索引里、记录里也没解析出应用的场景，回头问一句 sceneBase（封顶 100 个，免得不小心打上千次）
  const unknown = [...sceneIds].filter((s) => !index.scenes[s]);
  const capped = unknown.slice(0, 100);
  for (const sceneId of capped) {
    const d = await apiOrNull('sceneBase', { sceneId });
    for (const a of appsFromIndex(d ? { a: indexApps(d.messages) } : null)) add(a.appId, a.type, a.title, '', '', `scene${sceneId}`);
  }
  saveIndex();
  return {
    bookId: String(bookId),
    title: rec.bookName,
    adviserId,
    channelId,
    cover: rec.coverImg || '',
    scenes: [...sceneIds],
    skippedScenes: unknown.length - capped.length,
    apps,
  };
}

function printBooks() {
  const rows = [];
  for (const [id, v] of Object.entries(index.books)) {
    if (v.miss || !v.n) continue;
    rows.push({
      bookId: id, name: v.n, adv: v.adv || 0, ch: v.ch || 0, t: v.t || 0, scenes: 0, apps: 0,
      labels: [v.g, v.s, v.v, v.vo].filter(Boolean).join('/'),
    });
  }
  const byId = new Map(rows.map((r) => [r.bookId, r]));
  for (const [sceneId, v] of Object.entries(index.scenes)) {
    if (v.miss || !v.b) continue;
    let row = byId.get(String(v.b));
    if (!row) {
      // 只在场景索引里出现过的书（没扫书号，或者扫的时候碰巧不存）
      const bk = index.books[String(v.b)] || {};
      row = { bookId: String(v.b), name: v.n || '(未扫书号)', adv: bk.adv || 0, ch: bk.ch || 0, t: bk.t || 0, labels: [bk.g, bk.s, bk.v, bk.vo].filter(Boolean).join('/'), scenes: 0, apps: 0 };
      byId.set(row.bookId, row);
    }
    row.scenes += 1;
    row.apps += (v.a || []).length;
    if (!row.scenes1) row.scenes1 = sceneId;
  }
  const list = [...byId.values()].sort((a, b) => Number(a.bookId) - Number(b.bookId));
  const shown = list.filter(grepMatch);
  console.log(`\n索引里的书：${list.length} 本` + (CONFIG.grep ? `，匹配「${CONFIG.grep}」${shown.length} 本` : '') + `   （索引：${indexPath()}）`);
  for (const r of shown.slice(0, 200)) {
    console.log(`  book ${String(r.bookId).padStart(6)} ${String(r.name).slice(0, 42).padEnd(44)} 场景${String(r.scenes).padStart(4)} 应用${String(r.apps).padStart(4)}` +
      (r.scenes1 ? `  例：--scene ${r.scenes1}` : '') + (r.adv ? `  adv=${r.adv}/ch=${r.ch}` : '') + (r.labels ? `  L=${r.labels}` : ''));
  }
  if (shown.length > 200) console.log(`  …还有 ${shown.length - 200} 本，用 --grep 筛`);
  if (list.length === 0) console.log('  （索引是空的：先跑 --scan-scenes 52000-52600 或 --scan-books 1-3000）');
  if (shown.length) console.log(`\n进某一本：node wanweiedu.js --book <bookId>   /   进某个场景：--scene <sceneId>`);
}

// --grep 收多个关键词（逗号/空格分隔，全部命中才算，忽略大小写）；直接写书号也算命中
function grepMatch(row) {
  const kws = String(CONFIG.grep || '').split(/[,，\s]+/).filter(Boolean);
  if (kws.length === 0) return true;
  if (kws.includes(row.bookId)) return true;
  const name = String(row.name || '').toLowerCase();
  return kws.every((k) => name.includes(k.toLowerCase()));
}

// ---------------------------------------------------------------------------
// 下载：直链 → <out>/<应用名>/…，.part + Range 续传，状态文件去重
// ---------------------------------------------------------------------------
const stateFile = () => path.join(CONFIG.out, '.wanweiedu.json');
let state = { version: 1, completed: {} };

function loadState() {
  try {
    const obj = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    if (obj && obj.completed && typeof obj.completed === 'object') state = obj;
  } catch (e) { /* 第一次跑没有状态文件 */ }
}

function saveState() {
  try {
    fs.mkdirSync(CONFIG.out, { recursive: true });
    fs.writeFileSync(stateFile(), JSON.stringify(state, null, 2), 'utf8');
  } catch (e) {
    console.error(`状态文件写入失败：${e.message}`);
  }
}

function safeName(name) {
  return String(name).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '') || 'unnamed';
}

function fmtSize(n) {
  if (!n) return '-';
  if (n < 1024) return `${n} B`;
  const u = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${u[i]}`;
}

function fmtDuration(sec) {
  const s = Math.round(Number(sec) || 0);
  if (!s) return '';
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function withExt(name, ext) {
  const base = safeName(name);
  return base.toLowerCase().endsWith(ext) ? base : base + ext;
}

// 一个资源项 → 具体要下的文件（按 --kind 过滤）
function itemTargets(item, dir, usedDest) {
  const out = [];
  const push = (url, dest, size) => {
    if (!url) return;
    let final = dest;
    let n = 2;
    while (usedDest.has(final)) {
      const ext = path.extname(dest);
      final = dest.slice(0, dest.length - ext.length) + ` (${n})` + ext;
      n += 1;
    }
    usedDest.add(final);
    out.push({ url, dest: final, size: size || 0, name: item.name, kind: item.kind });
  };

  if (item.kind === 'pdf') {
    if (CONFIG.kinds.has('pdf')) push(item.fileUrl, path.join(dir, withExt(item.name, '.pdf')), item.size);
    if (CONFIG.kinds.has('jpg') && item.pages.length) {
      const sub = path.join(dir, withExt(item.name, '.pdf').replace(/\.pdf$/i, ''));
      for (const p of item.pages) {
        const leaf = `${p.fileName || String(p.seqNum || 0).padStart(3, '0')}.jpg`;
        push(p.fileUrl, path.join(sub, safeName(leaf)), p.fileSize);
      }
    }
  } else if (item.kind === 'audio') {
    // 音频不报大小：接口的 fileSize 是源文件，实际转码后的 mp3 往往小很多，交给响应头定长短
    if (CONFIG.kinds.has('mp3')) push(item.audioUrl, path.join(dir, withExt(item.name, item.ext || '.mp3')), 0);
    if (CONFIG.kinds.has('lrc')) push(item.lyricUrl, path.join(dir, withExt(item.name, '.lrc')), 0);
  } else if (item.kind === 'file') {
    if (CONFIG.kinds.has('file')) push(item.fileUrl, path.join(dir, withExt(item.name, item.ext || '.bin')), item.size);
  }
  return out;
}

function alreadyDone(target) {
  const rec = state.completed[target.url];
  if (!rec) return false;
  if (rec.saved !== target.dest) return false;
  try { return fs.statSync(target.dest).size === rec.size; } catch { return false; }
}

const PART_SIZE = 8 * 1024 * 1024;

// 每片都带 Range：OBS 与图片 CDN 都返回 206 + Content-Range（实测同一 URL 的字节完全稳定），
// 于是「首片就拿到总长度」且「断点续传用同一套逻辑」。服务端若忽略 Range 回 200，就整段重来。
async function downloadOne(target) {
  const dest = target.dest;
  const part = `${dest}.part`;
  fs.mkdirSync(path.dirname(dest), { recursive: true });

  let written = fs.existsSync(part) ? fs.statSync(part).size : 0;
  let total = 0;
  const fd = fs.openSync(part, written > 0 ? 'r+' : 'w');
  if (written === 0) fs.ftruncateSync(fd, 0);

  let reported = 0;
  try {
    for (let guard = 0; total === 0 || written < total; guard += 1) {
      if (guard > 100000) throw new Error('分片次数异常，中止');
      const from = written;
      const to = total > 0 ? Math.min(from + PART_SIZE, total) - 1 : from + PART_SIZE - 1;
      const res = await doFetch(target.url, {
        headers: {
          'user-agent': UA,
          referer: `${CONFIG.base}/`,
          accept: '*/*',
          range: `bytes=${from}-${to}`,
        },
      });
      if (res.status === 200 && from > 0) {
        // 服务端忽略 Range：以本次完整响应为准，从 0 重写
        if (CONFIG.verbose) console.log(`  ${path.basename(dest)}：服务端不支持 Range，从 0 重来`);
        written = 0;
        fs.ftruncateSync(fd, 0);
      } else if (res.status !== 200 && res.status !== 206) {
        throw new Error(`HTTP ${res.status} ${target.url.slice(0, 90)}`);
      }

      const cr = /bytes\s+\d+-\d+\/(\d+)/.exec(res.headers.get('content-range') || '');
      const len = Number(res.headers.get('content-length') || 0);
      if (cr) total = parseInt(cr[1], 10);
      else if (from === 0 || res.status === 200) total = len;
      else total = written + len;

      const buf = Buffer.from(await res.arrayBuffer());
      if (from === 0 && res.status === 200) fs.ftruncateSync(fd, 0);
      fs.writeSync(fd, buf, 0, buf.length, written);
      written += buf.length;
      if (buf.length === 0) break; // 空响应，防死循环

      if (total > 4 * 1024 * 1024 && written - reported >= Math.max(PART_SIZE, total / 10)) {
        reported = written;
        if (CONFIG.concurrency <= 1) {
          process.stdout.write(`\r      ${Math.min(99, Math.floor((written / total) * 100))}%  ${fmtSize(written)} / ${fmtSize(total)}   `);
        }
      }
    }
    if (CONFIG.concurrency <= 1 && total > 4 * 1024 * 1024) process.stdout.write('\r');
  } finally {
    fs.closeSync(fd);
  }

  const landed = fs.statSync(part).size;
  if (total > 0 && landed !== total) throw new Error(`大小不符：应为 ${total} 实为 ${landed}，保留 ${part}`);
  fs.renameSync(part, dest);
  state.completed[target.url] = { saved: dest, size: landed, ts: Date.now() };
  saveState();
  return landed;
}

async function downloadTargets(targets) {
  if (targets.length === 0) {
    console.log('没有可下载的文件（可能是 --kind 把这类资源排除了，或这个应用没有资源）。');
    return { ok: 0, fail: 0, skip: 0, bytes: 0 };
  }
  loadState();
  const pending = targets.filter((t) => !alreadyDone(t));
  const skipped = targets.length - pending.length;
  const totalBytes = pending.reduce((a, t) => a + (t.size || 0), 0);
  console.log(`共 ${targets.length} 个文件 → ${CONFIG.out}` +
    (skipped ? `，跳过已完成 ${skipped} 个` : '') +
    (totalBytes ? `，约 ${fmtSize(totalBytes)}` : '') +
    (pending.length > 1 ? `，同时下 ${Math.min(CONFIG.concurrency, pending.length)} 个` : ''));

  let ok = skipped;
  let fail = 0;
  let bytes = 0;
  let cursor = 0;
  const worker = async () => {
    while (cursor < pending.length) {
      const t = pending[cursor];
      const n = cursor + 1;
      cursor += 1;
      try {
        console.log(`[${n}/${pending.length}] ${fmtSize(t.size).padStart(8)}  ${path.basename(t.dest)}`);
        const written = await downloadOne(t); // 先 await 再累加：`bytes += await …` 的读发生在 await 前，并发下会丢账
        bytes += written;
        ok += 1;
      } catch (e) {
        fail += 1;
        console.error(`[${n}/${pending.length}] 失败 ${path.basename(t.dest)}：${e.message}`);
      }
    }
  };
  const limit = Math.min(CONFIG.concurrency, Math.max(1, pending.length));
  await Promise.all(Array.from({ length: limit }, worker));
  console.log(`\n完成 ${ok}/${targets.length}` + (fail ? `，失败 ${fail} 个。重跑会跳过已完成，未下完的从 .part 续传` : '') +
    (bytes ? `，落盘 ${fmtSize(bytes)}` : ''));
  return { ok, fail, skip: skipped, bytes };
}

// 应用 → 目标文件（应用层直接下时的展开）
function appTargets(app, items) {
  const dir = path.join(CONFIG.out, safeName(app.title));
  const used = new Set(Object.values(state.completed).map((r) => r.saved));
  const targets = [];
  for (const it of items) targets.push(...itemTargets(it, dir, used));
  return targets;
}

// ---------------------------------------------------------------------------
// 交互浏览：第 0 层 = 应用，第 1 层 = 资源
// ---------------------------------------------------------------------------
let rl = null;
let pendingAsk = null;
function ask(prompt) {
  if (!rl) {
    rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    // stdin 关了（Ctrl-D / 管道）不能让 Promise 悬着，当“退出”处理
    rl.on('close', () => { if (pendingAsk) { const f = pendingAsk; pendingAsk = null; f('q'); } });
  }
  return new Promise((resolve) => {
    pendingAsk = (ans) => resolve(ans);
    try {
      rl.question(prompt, (a) => { pendingAsk = null; resolve(a); });
    } catch (e) {
      pendingAsk = null;
      resolve('q');
    }
  });
}

function parseIndexes(raw, n) {
  const out = [];
  for (const part of raw.split(/[,，\s]+/)) {
    if (!part) continue;
    const range = part.split('-').map((s) => parseInt(s, 10));
    if (range.some((x) => !Number.isFinite(x))) return null;
    const [a, b] = range.length === 2 ? range : [range[0], range[0]];
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) {
      if (i < 1 || i > n) return null;
      out.push(i - 1);
    }
  }
  return out;
}

function resourceLabel(it) {
  if (it.kind === 'pdf') {
    const pages = it.pages.length ? `${it.pages.length}页` : '';
    return `PDF ${fmtSize(it.size).padStart(8)} ${pages.padStart(5)}  ${it.name}`;
  }
  if (it.kind === 'file') {
    return `${String(it.fileLabel || 'FILE').slice(0, 6).padEnd(6)} ${fmtSize(it.size).padStart(8)} ${''.padStart(5)}  ${it.name}`;
  }
  const d = fmtDuration(it.duration);
  return `音频 ${(d || '-').padStart(5)} ${it.catalogName ? `[${it.catalogName}]` : ''}  ${it.name}`;
}

function printApps(where, apps, selected, kit) {
  console.log(`\n== ${where} ==  共 ${apps.length} 个应用，已选 ${selected.size}`);
  apps.forEach((a, i) => {
    const mark = selected.has(a.appId) ? '*' : ' ';
    console.log(`${mark}${String(i + 1).padStart(3)}  ${String(a.type || '?').padEnd(16)} ${a.title}${a.lead ? `  — ${a.lead}` : ''}`);
  });
  console.log(`  序号进应用   1,3 或 1-3 多选（再输一次取消）   a 全选   d 下载已选   c 清空   q 退出` +
    (kit ? `   （当前下载类型：${[...CONFIG.kinds].join(',')}）` : ''));
}

function printItems(app, items, selected, page, pageSize) {
  const pages = Math.max(1, Math.ceil(items.length / pageSize));
  const from = (page - 1) * pageSize;
  const slice = items.slice(from, from + pageSize);
  console.log(`\n== ${app.title}（appId=${app.appId}） ==  第 ${page}/${pages} 页，共 ${items.length} 项，已选 ${selected.size}`);
  slice.forEach((it, i) => {
    const idx = from + i + 1;
    const mark = selected.has(it.resourceId) ? '*' : ' ';
    console.log(`${mark}${String(idx).padStart(3)}  ${resourceLabel(it)}`);
  });
  console.log(`  序号选中/取消   1,3 或 1-3 多选   a 全选   c 清空   d 下载已选   n/p 翻页   u 返回应用列表   q 退出`);
}

async function browseApps(where, apps) {
  if (!apps) {
    try {
      apps = (await sceneApps(CONFIG.sceneId)).apps;
    } catch (e) {
      console.error(`取场景失败：${e.message}`);
      return false;
    }
  }
  if (apps.length === 0) {
    console.log(`没找到应用入口。换个 sceneId / bookId，或用 --app <appId> 直接指定。`);
    return false;
  }
  const selected = new Set();
  for (;;) {
    printApps(where, apps, selected, true);
    const raw = (await ask('> ')).trim();
    if (!raw) continue;
    if (raw === 'q') return true;
    if (raw === 'c') { selected.clear(); continue; }
    if (raw === 'a') { for (const a of apps) selected.add(a.appId); continue; }
    if (raw === 'd') {
      if (selected.size === 0) { console.log('还没选。序号或 a 先选中，再 d。'); continue; }
      for (const app of apps.filter((a) => selected.has(a.appId))) {
        const info = await appResources(app.appId, app.title, app.type);
        if (info.video) { console.log(`\n— ${info.title}（appId=${info.appId}）：${VIDEO_NOTE}`); continue; }
        console.log(`\n— ${info.title}：${info.items.length} 项资源`);
        const targets = appTargets(info, info.items);
        await downloadTargets(targets);
      }
      continue;
    }
    const pick = parseIndexes(raw, apps.length);
    if (!pick) { console.log('看不懂。单个序号进应用；1,3 或 1-3 多选。'); continue; }
    if (pick.length === 1 && !/[,，\s-]/.test(raw)) {
      const a = apps[pick[0]];
      await browseItems({ appId: a.appId, title: a.title });
      continue;
    }
    for (const i of pick) {
      const a = apps[i];
      if (selected.has(a.appId)) selected.delete(a.appId);
      else selected.add(a.appId);
    }
  }
}

async function browseItems(app) {
  let info;
  try {
    info = await appResources(app.appId, app.title, app.type);
  } catch (e) {
    console.error(`取资源失败：${e.message}`);
    return;
  }
  if (info.video) {
    console.log(`${info.title}（appId=${info.appId}）：${VIDEO_NOTE}`);
    return;
  }
  if (info.items.length === 0) {
    console.log(`${info.title} 里没有列出来的资源（typeCode=${info.type || '?'}）。`);
    return;
  }
  const selected = new Set();
  const pageSize = 20;
  let page = 1;
  for (;;) {
    printItems(info, info.items, selected, page, pageSize);
    const raw = (await ask('> ')).trim();
    if (!raw) continue;
    if (raw === 'q') { return; }
    if (raw === 'u' || raw === '..') return;
    if (raw === 'c') { selected.clear(); continue; }
    if (raw === 'a') { for (const it of info.items) selected.add(it.resourceId); continue; }
    if (raw === 'n' || raw === 'p') {
      const pages = Math.max(1, Math.ceil(info.items.length / pageSize));
      page = raw === 'n' ? Math.min(pages, page + 1) : Math.max(1, page - 1);
      continue;
    }
    if (raw === 'd') {
      if (selected.size === 0) { console.log('还没选。序号或 a 先选中，再 d。'); continue; }
      const chosen = info.items.filter((it) => selected.has(it.resourceId));
      console.log(`\n— ${info.title}：已选 ${chosen.length} 项`);
      await downloadTargets(appTargets(info, chosen));
      continue;
    }
    const pick = parseIndexes(raw, info.items.length);
    if (!pick) { console.log('看不懂。1,3 或 1-3 多选，单个序号也是选中；d 下载。'); continue; }
    for (const i of pick) {
      const it = info.items[i];
      if (selected.has(it.resourceId)) selected.delete(it.resourceId);
      else selected.add(it.resourceId);
    }
  }
}

// ---------------------------------------------------------------------------
// 非交互：--all 直接下，或只打印列表
// ---------------------------------------------------------------------------
async function runNonInteractive() {
  const plans = [];
  if (CONFIG.appIds.length === 0 && CONFIG.resourceIds.length === 0 && CONFIG.bookIds.length === 0 && CONFIG.sceneId) {
    const { apps } = await sceneApps(CONFIG.sceneId);
    const book = await apiOrNull('bookBase', { sceneId: CONFIG.sceneId });
    if (book) console.log(`场景 ${CONFIG.sceneId}：${book.bookName || book.secondTempletName || ''}（bookId=${book.bookId || CONFIG.bookIds[0] || '?'}）`);
    console.log(`场景 ${CONFIG.sceneId} 下 ${apps.length} 个应用：`);
    for (const a of apps) console.log(`  ${String(a.appId).padEnd(9)} ${String(a.type || '?').padEnd(16)} ${a.title}${a.lead ? `  — ${a.lead}` : ''}`);
    if (!CONFIG.all) {
      console.log('\n（只列不下：加 --all 整场景全下，或 --app <appId> 挑一个；下载类型 --kind pdf,jpg,file,mp3,lrc）');
      return;
    }
    CONFIG.appIds = apps.map((a) => a.appId);
  }
  // 书 → 应用：配套服务 + 索引里属于这本书的场景
  for (const bookId of CONFIG.bookIds) {
    const info = await bookApps(bookId);
    console.log(`\n== book ${info.bookId}「${info.title}」 == 顾问${info.adviserId || '-'}/渠道${info.channelId}，应用 ${info.apps.length} 个` +
      (info.scenes.length ? `，已知场景 ${info.scenes.length} 个（${info.scenes.slice(0, 5).join(',')}${info.scenes.length > 5 ? '…' : ''}）` : ''));
    for (const a of info.apps) console.log(`   ${String(a.appId).padEnd(9)} ${String(a.type || '?').padEnd(16)} ${a.title}${a.via ? `  [${a.via}]` : ''}`);
    if (!info.apps.length) {
      console.log('   （这本没查到应用：没顾问信息 / 没配套服务 / 索引里也没它的场景）');
      console.log('    先用 --scan-scenes 扫一段场景号（比如同系列的 52000-52600）再回来；公众号的 appId 也能直接进：--app <appId>');
      continue;
    }
    for (const a of info.apps) plans.push({ ...(await appResources(a.appId, a.title, a.type)), via: a.via });
  }
  for (const appId of CONFIG.appIds) {
    const info = await appResources(appId);
    plans.push(info);
  }
  for (const rid of CONFIG.resourceIds) {
    const item = await resourceById(rid);
    const detail = await apiOrNull('appDetail', { appId: item.appId });
    plans.push({ appId: item.appId, title: (detail && detail.title) || `resource-${rid}`, items: [item] });
  }
  if (plans.length === 0) {
    console.log('没给出要下的东西。用 --scene / --app / --resource，或直接交互（终端里跑）。');
    return;
  }
  const videos = plans.filter((p) => p.video);
  const downloadable = plans.filter((p) => !p.video);
  for (const p of downloadable) {
    console.log(`\n== ${p.title}（${p.appId ? `appId=${p.appId}，` : ''}typeCode=${p.type || '?'}） == ${p.items.length} 项资源`);
    for (const it of p.items) console.log(`   ${resourceLabel(it)}`);
  }
  if (videos.length) {
    console.log(`\nVIDEO 类应用 ${videos.length} 个（${VIDEO_NOTE}）：`);
    for (const p of videos) console.log(`   ${String(p.appId).padEnd(9)} ${p.title}`);
  }
  if (!CONFIG.all) {
    console.log(`\n（非交互模式只看不下。加 --all 下载；当前下载类型 ${[...CONFIG.kinds].join(',')}）`);
    return;
  }
  if (downloadable.length === 0) {
    console.log('\n没有可下载的资源。');
    return;
  }
  let ok = 0;
  let fail = 0;
  let bytes = 0;
  for (const p of downloadable) {
    console.log(`\n— 下载 ${p.title}`);
    const r = await downloadTargets(appTargets(p, p.items));
    ok += r.ok;
    fail += r.fail;
    bytes += r.bytes;
  }
  console.log(`\n全部完成：${ok} 个文件，失败 ${fail} 个，落盘 ${fmtSize(bytes)} → ${CONFIG.out}`);
}

// ---------------------------------------------------------------------------
// --api / --list-apis
// ---------------------------------------------------------------------------
function printApiList() {
  console.log('接口表（抓包整理，共 %d 个）：\n', Object.keys(API).length);
  for (const [name, spec] of Object.entries(API)) {
    const flag = spec[4] === 'w' ? ' [写]' : (spec[4] === '★' ? ' [★]' : '');
    console.log(`  ${name.padEnd(17)} ${spec[0].padEnd(4)} ${spec[1]}`);
    console.log(`  ${' '.repeat(17)} 参数: ${spec[2].length ? spec[2].join(', ') : '（无）'}${flag}  ${spec[3] || ''}`);
  }
  console.log('\n调用单个接口：node wanweiedu.js --api <名字> 参数=值');
  console.log('POST 接口用 --body \'{"k":"v"}\'；标 [写] 的默认拒绝，要 --write。');
}

async function runApi() {
  const spec = API[CONFIG.apiName];
  if (!spec) throw new Error(`没有这个接口：${CONFIG.apiName}（--list-apis 看全部）`);
  const params = {};
  const rest = args.filter((a, i) => !consumed.has(i) && /^[A-Za-z_][\w.-]*=/.test(a));
  for (const kv of rest) {
    const i = kv.indexOf('=');
    params[kv.slice(0, i)] = kv.slice(i + 1);
  }
  const missing = spec[2].filter((k) => params[k] === undefined);
  if (missing.length) {
    console.log(`提示：${CONFIG.apiName} 抓包里的参数是 ${spec[2].join(', ')}，还差 ${missing.join(', ')}`);
  }
  const bodyText = flagValue('--body', null);
  if (spec[0] !== 'GET' && !bodyText) {
    console.log(`提示：${CONFIG.apiName} 是 POST，可用 --body '{"k":"v"}' 带请求体（不给则发空体）`);
  }
  const json = await requestRaw(CONFIG.apiName, params, { body: bodyText, allowWrite: CONFIG.write });
  console.log(JSON.stringify(json, null, 2));
}

// --json：把「要下什么」打成机器可读的 JSON，方便接别的脚本
function slimItem(it) {
  const base = {
    kind: it.kind,
    appId: it.appId,
    resourceId: it.resourceId,
    name: it.name,
    catalogName: it.catalogName || '',
  };
  if (it.kind === 'pdf') {
    return { ...base, size: it.size || 0, pdf: it.fileUrl || '', pageCount: it.pages.length, pages: it.pages.map((p) => p.fileUrl) };
  }
  if (it.kind === 'file') {
    return { ...base, size: it.size || 0, label: it.fileLabel || '', file: it.fileUrl || '', ext: it.ext || '' };
  }
  return { ...base, duration: it.duration || 0, audio: it.audioUrl || '', lyric: it.lyricUrl || '' };
}

async function runJson() {
  const out = { base: CONFIG.base, sceneId: CONFIG.sceneId || null, apps: [], resources: [], books: [] };
  if (CONFIG.appIds.length === 0 && CONFIG.resourceIds.length === 0 && CONFIG.sceneId) {
    const { apps } = await sceneApps(CONFIG.sceneId);
    out.apps = apps.map((a) => ({ appId: a.appId, title: a.title, type: a.type, lead: a.lead }));
  }
  for (const appId of CONFIG.appIds) {
    const info = await appResources(appId);
    out.resources.push({ appId, title: info.title, type: info.type, video: !!info.video, items: info.items.map(slimItem) });
  }
  for (const rid of CONFIG.resourceIds) {
    const item = await resourceById(rid);
    out.resources.push({ appId: '', title: `resource-${rid}`, type: '', items: [slimItem(item)] });
  }
  for (const bookId of CONFIG.bookIds) {
    const info = await bookApps(bookId);
    out.books.push({ bookId: info.bookId, name: info.title, adviserId: info.adviserId, channelId: info.channelId, scenes: info.scenes, apps: info.apps.map((a) => ({ appId: a.appId, type: a.type, title: a.title, via: a.via || '' })) });
  }
  console.log(JSON.stringify(out, null, 2));
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
async function main() {
  if (hasFlag('--help') || hasFlag('-h')) {
    const head = fs.readFileSync(__filename, 'utf8').split('\n');
    const end = head.findIndex((l, i) => i > 3 && l.trim() === '*/');
    console.log(head.slice(2, end < 0 ? head.length : end).map((l) => l.replace(/^ \* ?/, '')).join('\n'));
    return;
  }
  if (hasFlag('--list-apis')) {
    printApiList();
    return;
  }
  if (CONFIG.listBooks) {
    // 只读本地索引，不联网，也就不需要代理
    loadIndex();
    printBooks();
    return;
  }
  await applyProxy(); // 需要网络的都在这之后；可能已 exec 出子进程
  applyEntryUrl();
  // 粘错地方就别默默忽略
  const strays = positionalArgs().filter((s) => s !== CONFIG.url);
  if (strays.length) {
    console.log(`忽略看不懂的位置参数：${strays.join(' ')}（入口用 --scene/--app/--resource/--url）`);
  }
  await initSession();

  if (CONFIG.verbose) {
    console.log(`base=${CONFIG.base} scene=${CONFIG.sceneId || '-'} channel=${CONFIG.channelId} adviser=${CONFIG.adviserId}`);
    console.log(`会话来源=${SESSION.source} cookie=${SESSION.header.slice(0, 40)}…`);
  }

  if (CONFIG.apiName) {
    await runApi();
    return;
  }
  if (CONFIG.json) {
    await runJson();
    return;
  }
  if (CONFIG.scanScenes) {
    await scanScenes();
    return;
  }
  if (CONFIG.scanBooks) {
    await scanBooks();
    return;
  }

  // 场景号不在参数里时，试着从 cookie 里带的场景猜一个（cookie 里常有 qrcodeId/sceneId）
  if (!CONFIG.sceneId) {
    const m = /qrcodeId%3D(\d+)|qrcodeId=(\d+)/.exec(SESSION.header);
    if (m) CONFIG.sceneId = m[1] || m[2];
  }

  // 点名了具体 resourceId 就是要它：直接下，不问
  if (CONFIG.resourceIds.length) {
    CONFIG.all = true; // --resource 语义就是「拿这个」，不需要再给 --all
    await runNonInteractive();
    return;
  }
  const interactive = IS_TTY();
  // --book：列/进这本书的应用
  if (CONFIG.bookIds.length) {
    if (interactive && !CONFIG.all) {
      for (const bookId of CONFIG.bookIds) {
        const info = await bookApps(bookId);
        await browseApps(`book ${info.bookId}「${info.title}」`, info.apps);
      }
    } else {
      await runNonInteractive();
    }
    return;
  }
  if (CONFIG.appIds.length) {
    // 终端里给了 --app：进资源层浏览；非终端或 --all：列出/直接下
    if (interactive && !CONFIG.all) {
      for (const appId of CONFIG.appIds) await browseItems({ appId, title: `app${appId}` });
    } else {
      await runNonInteractive();
    }
    return;
  }
  if (!interactive) {
    await runNonInteractive();
    return;
  }
  if (!CONFIG.sceneId) {
    console.log('没给 --scene / --app / --resource。先要一个入口：');
    console.log('  · 扫码进来的地址里有 sceneId=...，用 --scene 或 --url "<整条地址>" 传进来；');
    console.log('  · 或者直接 --app <appId>（地址里 /A2159640/ 或 /application/2159639/ 那段）；');
    console.log('  · 想看其它书：--scan-scenes 52000-52600 扫一段场景号建索引，再 --books / --book <bookId>；');
    console.log('  · cookie 缓存里如果带了 qrcodeId 也能自动认出来。');
    console.log(`会话来源：${SESSION.source}`);
    return;
  }
  if (CONFIG.kinds.size === 0) {
    console.log('--kind 为空，什么都不会下。可选 pdf,jpg,mp3,lrc 或 all。');
    return;
  }
  const book = await apiOrNull('bookBase', { sceneId: CONFIG.sceneId });
  if (book) console.log(`场景 ${CONFIG.sceneId}：${book.bookName || book.secondTempletName || ''}（bookId=${book.bookId || '?'}）`);
  await browseApps(`场景 ${CONFIG.sceneId}`);
}

main().then(() => {
  if (rl) rl.close();
  setTimeout(() => process.exit(0), 50);
}).catch((e) => {
  console.error(`\n[失败] ${e.message}`);
  if (rl) rl.close();
  setTimeout(() => process.exit(1), 50);
});
