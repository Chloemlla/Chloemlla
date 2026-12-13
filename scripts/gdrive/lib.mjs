import fs from 'node:fs';
import crypto from 'node:crypto';

function cliValue(name) {
  const i = process.argv.indexOf(name);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

// 浏览器导出的 Netscape cookies 文件；本机路径不入库，必须由环境变量或 --cookie 指定。
export const COOKIE_JAR = process.env.GD_COOKIE || cliValue('--cookie') || '';
if (!COOKIE_JAR) {
  console.error('缺少 cookies 文件：用 GD_COOKIE=<路径> 或 --cookie <路径> 指定（Netscape 格式）。');
  process.exit(2);
}
if (!fs.existsSync(COOKIE_JAR)) {
  console.error(`cookies 文件不存在: ${COOKIE_JAR}`);
  process.exit(2);
}
const KEY = 'AIzaSyD_InbmSFufIEps5UAt2NmB_3LvBH3Sz_8';
const ORIGIN = 'https://drive.google.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36';

const cookies = fs.readFileSync(COOKIE_JAR,'utf8').split(/\r?\n/)
  .filter(l=>l.trim() && !l.startsWith('# '))
  .map(l=>l.replace(/^#HttpOnly_/,''))
  .map(l=>l.split('\t'))
  .filter(p=>p.length>=7)
  .map(p=>({domain:p[0],path:p[2],secure:p[3]==='TRUE',expires:+p[4],name:p[5],value:p[6]}));
const val = n => (cookies.find(c=>c.name===n)||{}).value;
export const COOKIE_HEADER = cookies.filter(c=>c.domain.includes('google.com')).map(c=>`${c.name}=${c.value}`).join('; ');
const SAPISID = val('SAPISID');
if (!SAPISID) throw new Error('SAPISID cookie not found in jar');

function auth(){
  const ts = Math.floor(Date.now()/1000);
  const h = crypto.createHash('sha1').update(`${ts} ${SAPISID} ${ORIGIN}`).digest('hex');
  return `SAPISIDHASH ${ts}_${h}`;
}

// 浏览器多账号时的序号（URL 里的 /u/<n>/）；单账号默认 0。
export const AUTHUSER = process.env.GD_AUTHUSER || cliValue('--authuser') || '0';

export async function api(pathAndQuery, {method='GET', body, extraHeaders={}, raw=false} = {}){
  const url = pathAndQuery.startsWith('http') ? pathAndQuery
    : `https://clients6.google.com${pathAndQuery}${pathAndQuery.includes('?')?'&':'?'}key=${KEY}`;
  const headers = {
    'user-agent': UA,
    origin: ORIGIN,
    referer: 'https://drive.google.com/',
    'x-goog-authuser': AUTHUSER,
    'X-Goog-Drive-Client-Version': 'drive.web-frontend_20261207.14_p1',
    cookie: COOKIE_HEADER,
    authorization: auth(),
    ...extraHeaders,
  };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(url, {method, headers, body: body===undefined?undefined:(typeof body==='string'?body:JSON.stringify(body))});
  const text = await res.text();
  if (raw) return {status:res.status, text, headers:res.headers};
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return {status:res.status, json, text};
}

export async function apiRetry(pathAndQuery, opts={}, tries=5){
  let delay = 800;
  for (let i=0;i<tries;i++){
    let r;
    try { r = await api(pathAndQuery, opts); }
    catch(e){ if (i===tries-1) throw e; await new Promise(s=>setTimeout(s,delay)); delay*=2; continue; }
    if (r.status>=200 && r.status<300) return r;
    if ([429,500,502,503,504].includes(r.status) && i<tries-1){
      await new Promise(s=>setTimeout(s,delay)); delay*=2; continue;
    }
    return r;
  }
}
