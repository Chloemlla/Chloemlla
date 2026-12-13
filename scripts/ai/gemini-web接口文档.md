# Gemini Web（gemini.google.com，2026 版）· 接口与客户端技术文档

> 配套脚本：[`gemini.js`](gemini.js)（零依赖 Node CLI：读会话 / 复制回答到剪贴板 / 发问）
> 状态标注约定：**【实测】**= 本机用 Node 逐字节跑通/核对过；**【读码】**= 从 HAR 读出但未单独验证；**【推断】**= 从载荷形状猜的，不要据此下结论。
> 全文所有账号/凭据类数据已脱敏，规则见第 10 节。

---

## 1. 抓包来源与覆盖范围

| 来源 | 条目数 | 内容 |
|---|---|---|
| `gemini.google.com.har`（下称 HAR#1） | 112 | 新会话页 `/u/<n>/app` 的完整 app 启动（49 个 batchexecute 调用），**外加发消息侧**：3 个 processSession WebChannel 会话，帧里带用户提问原文 |
| `2gemini.google.com.har`（下称 HAR#2） | 18 | 已存在会话页 `/u/<n>/app/<会话ID>` 的加载，含读取轮次的 `hNvQHb` 调用（10 个 batchexecute 调用） |

- 两份抓包是**同一账号、同一时间窗**：`2026-10-04T03:13:47Z – 03:19:05Z`（本机 +08 为 11:13–11:19）。账号序号（URL 里的 `/u/<n>/`）为 **2**。
- 两包合起来才覆盖「读 + 写」：HAR#1 发消息（写），HAR#2 读会话轮次（读）。
- **两份抓包里的会话是同一个**：HAR#1 后半段有 16 个请求的 `source-path` 已经变成 `/u/<n>/app/<会话ID>`（前半段 33 个还是 `/u/<n>/app`），HAR#2 就是重新打开这个会话。即 HAR#1 发消息把新会话落成了 `c_<会话ID>`，HAR#2 再读它。【实测 16/33 的分布；「由 HAR#1 创建」属推断】
- 抓包的 Cookie 头被工具剥掉（`request.cookies` 为空），所以**认证 cookie 的名字无法从这两份 HAR 还原**，见第 9 节。

---

## 2. 主机与端点总览

| # | 主机 + 路径 | 作用 | 证据 |
|---|---|---|---|
| 1 | `https://gemini.google.com/u/<n>/_/BardChatUi/data/batchexecute` | batchexecute RPC 通道（读会话、配置、资料、上报都走这里） | 【实测】HAR#1 49 次 + HAR#2 10 次 |
| 2 | `https://geminiweb-pa.clients6.google.com/v1/processSession` | WebChannel 长连接，**发消息走这里** | 【实测】HAR#1 15 次（3 会话 × 5 请求） |
| 3 | `https://signaler-pa.clients6.google.com/punctual/v1/chooseServer` | 信令：选服务器，返回后续要用的 `gsessionid` | 【实测】HAR#1 1 次 |
| 4 | `https://signaler-pa.clients6.google.com/punctual/multi-watch/channel` | 信令：开在线状态频道 | 【实测】HAR#1 1 次 |
| 5 | `https://gemini.gstatic.com/_/boq-gemini-web-uiserver/_/r/XytT4kFAhW4.json` | **前端动画资源，不是特性配置**（见下方更正） | 【实测】HAR#1 3 次 |
| 6 | `https://gemini.google.com/u/<n>/_/BardChatUi/jserror` | 前端错误上报（POST，204） | 【实测】HAR#2 1 次 |
| 7 | `https://play.google.com/log`、`https://www.google-analytics.com/g/collect` | 遥测 | 【实测】16 次 / 16 次 |
| 8 | `www.googleadservices.com/pagead/conversion/*`、`googleads.g.doubleclick.net/pagead/viewthroughconversion/*`、`www.google.com/pagead/1p-conversion/*` | 广告转化打点 | 【实测】HAR#1 各 3 次 |

> **更正一条常见误解**：`XytT4kFAhW4.json`（9612 B）的顶层键是 `v / fr / ip / op / w / h / nm / ddd / assets / layers / markers / props`，`v = "5.12.1"`，`nm = "01 - Icons Three Dots - A 28x28"` —— 这是 **Lottie/bodymovin 动画 JSON**（一个 28×28 的三点加载动画），**不是前端特性开关配置**。【实测】

---

## 3. batchexecute 协议

### 3.1 请求

```
POST https://gemini.google.com/u/<n>/_/BardChatUi/data/batchexecute
     ?rpcids=<RPCID>
     &source-path=%2Fu%2F2%2Fapp            # 或 %2Fu%2F2%2Fapp%2F<会话十六进制id>
     &bl=boq_gemini-web-uiserver_20261002.02_p0
     &f.sid=7668268599016089703
     &hl=en&pageId=none&_reqid=3440724&rt=c
Content-Type: application/x-www-form-urlencoded;charset=UTF-8

f.req=<urlencode(JSON)>&at=<AT_TOKEN>
```

| 查询参数 | 取值 | 说明 |
|---|---|---|
| `rpcids` | 见第 5 节清单 | 要调的 RPC 名 |
| `source-path` | `/u/<n>/app`（新会话页）或 `/u/<n>/app/<会话十六进制id>`（已有会话页） | URL 编码后传入；HAR#1 里 33 次是新页、16 次是会话页 |
| `bl` | `boq_gemini-web-uiserver_20261002.02_p0` | 构建标签，**随版本变**，不能硬编码 |
| `f.sid` | 64 位有符号整数 | **每次页面加载一个**。HAR#1 = `-516512669123075494`，HAR#2 = `7668268599016089703` |
| `hl` | `en` | 界面语言 |
| `pageId` | `none` | 固定 |
| `_reqid` | 单调递增整数 | 同一页面加载内**步长恒为 100000**（HAR#1：`240427 → 340427 → … → 5040427`；HAR#2：`2940724 → 3040724 → …`） |
| `rt` | `c` | 固定 |

参数顺序固定为 `rpcids, source-path, bl, f.sid, hl, pageId, _reqid, rt`。【实测】

### 3.2 `f.req` 形状

```json
[[["<rpcid>", "<内层 JSON 的字符串形式>", null, "generic"]]]
```

注意**内层 JSON 是被序列化成字符串再嵌进去的**（所以 `f.req` 里到处是 `\"`）。例（`hNvQHb`）：

```
f.req=[[["hNvQHb","[\"c_<会话ID>\",10,null,1,[0],[4],null,1]",null,"generic"]]]
```

【实测】载荷为空的 RPC 内层就是字面量 `"[]"`，例如 `Ub3MPb` 的 `f.req=[[["Ub3MPb","[]",null,"generic"]]]`。

### 3.3 `at` 令牌

- 格式：`<27 字符不透明令牌>:<毫秒时间戳>`，例 `<AT_TOKEN>:1791083625060`。
- **同一页面加载周期内恒定**：HAR#1 的 49 次调用共用同一个值，HAR#2 的 10 次共用另一个值。【实测】
- 抓包里 `at` 是 URL 编码的（`%3A` 即 `:`）。
- **不是**旧版 Bard 的 `SNlM0e`/`SAPISIDHASH` 形式。
- 生成方式未在抓包中体现；**它是在页面 HTML 里下发的**（【推断】—— 抓包里没有 XHR 去取它，只可能是首屏 HTML 内联）。

### 3.4 响应框架

响应体是 **XSSI 前缀 + 分块流**，不是固定 3 段：

```
)]}'
<空行>
<len1>
<chunk1>
<len2>
<chunk2>
...
<lenN>
[["e",4,null,null,<本次响应总字节数>]]
```

- 前缀第一行恒为 `)]}'`，紧跟一个空行。【实测】
- 之后是「长度数字行 + 数据行」交替；**行数不固定**：抓包里 56 次响应是 7 行、3 次是 9 行（多出来的那行是被单独分块的 `[["di",N],["af.httprm",N,"<有符号整数>",K]]`）。【实测】
- `chunk1` 形如：
  ```json
  [["wrb.fr","<rpcid>","<payload JSON 字符串>",null,null,null,"generic"],["di",233],["af.httprm",233,"8666494246907727938",1]]
  ```
  即 `chunk1[0]` 是 `wrb.fr` 帧；`di`/`af.httprm` 有时跟在同一行，有时被单独分块。
- **取数据的正确步骤**：扫描各 chunk 行，找到含 `"wrb.fr"` 的那行 → `JSON.parse` → 取 `[0]` → 取 `[2]`（仍是一个 JSON **字符串**）→ 再 `JSON.parse` 一次。
- 最后一个 chunk 是 `[["e",4,null,null,<响应字节数>]]`，其中的数字就是整包的字节数（例：`hNvQHb` → `41119`，`ESY5D` → `918`，`cYRIkd` → `14984`，`Te6DCf` → `18266`）。【实测】

响应头（【实测】，`hNvQHb` 条目）：

```
content-type: application/json; charset=utf-8
content-encoding: gzip
content-disposition: attachment; filename="response.bin"; filename*=UTF-8''response.bin
content-security-policy: require-trusted-types-for 'script';report-uri /_/BardChatUi/cspreport
cache-control: no-cache, no-store, max-age=0, must-revalidate
server: ESF
```

### 3.5 HAR 读取的坑

`content.encoding === "base64"` 的条目**必须先 base64 解码再当 UTF-8**。HAR#1 里的 `Te6DCf` 就是这种（`text` 字段 24356 字符 → 解码后 18266 字节）。直接把 `content.text` 当文本解析会炸。

---

## 4. 请求头指纹

### 4.1 batchexecute 必需的非标准头

照抄捕获值，除注明外可固定：

```
accept: */*
accept-language: zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7
origin: https://gemini.google.com
referer: https://gemini.google.com/
content-type: application/x-www-form-urlencoded;charset=UTF-8
x-same-domain: 1
x-browser-channel: stable
x-browser-year: 2026
x-browser-copyright: Copyright 2026 Google LLC. All Rights Reserved.
x-browser-validation: <BROWSER_VALIDATION>
x-client-data: <CLIENT_DATA>
x-goog-ext-525001261-jspb: [1,null,null,null,null,null,null,null,[4,5,6,8,16],null,null,null,null,null,1,1,"<GUID>",null,null,[[null,99999],[<秒>,<纳秒>]]]
x-goog-ext-73010989-jspb: [0]
```

Chrome 客户端提示（捕获值对应 Chrome 151 / Windows 11）：

```
user-agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36
sec-ch-ua: "Not=A?Brand";v="99", "Google Chrome";v="151", "Chromium";v="151"
sec-ch-ua-arch: "x86"
sec-ch-ua-bitness: "64"
sec-ch-ua-form-factors: "Desktop"
sec-ch-ua-full-version: "151.0.7922.174"
sec-ch-ua-full-version-list: "Not=A?Brand";v="99.0.0.0", "Google Chrome";v="151.0.7922.174", "Chromium";v="151.0.7922.174"
sec-ch-ua-mobile: ?0
sec-ch-ua-model: ""
sec-ch-ua-platform: "Windows"
sec-ch-ua-platform-version: "15.0.0"
sec-ch-ua-wow64: ?0
sec-fetch-dest: empty
sec-fetch-mode: cors
sec-fetch-site: same-origin
```

### 4.2 这些头的稳定性（**逐条实测，和直觉不同**）

| 头 | 观察 | 结论 |
|---|---|---|
| `x-browser-validation` | 两个页面加载取值**相同** | 同一时段内可当常量【实测】，但值未在此复现（见第 10 节） |
| `x-goog-ext-73010989-jspb` | 恒为 `[0]` | 可当常量【实测】 |
| `x-client-data` | 同一页面加载内固定，**两次加载取值不同**（HAR#1 与 HAR#2 只差 1 个字符） | **不是全局常量**，别硬编码【实测】 |
| `x-goog-ext-525001261-jspb` | 同一页面加载内 GUID 与尾部的 `[秒,纳秒]` 都固定（HAR#1 / HAR#2 是两个不同的 GUID 与时间戳）。但**同一页面加载内该头也在变**：第 4 个字段在 `null` 与 `"56fdd199312815e2"` 之间跳，第 16/17 位在 `null,null` 与 `1,1` 之间跳，尾部第一个二元组逐请求不同（`[null,544500000]`、`[null,100000]`、`[]`、`[5,591800000]` …），只有**最后一个二元组**（`[秒,纳秒]`）在同一页面加载内恒定 | GUID 与「秒/纳秒」按页面加载变化 = 实例 UUID + 会话内时间戳【推断】；其余字段含义未知 |

### 4.3 processSession 的头（**与 batchexecute 不同**）

processSession 请求带 `origin / referer / user-agent / sec-ch-ua* / sec-fetch-*`，以及 `x-browser-channel / x-browser-year / x-browser-copyright / x-browser-validation / x-client-data`。

**但它不带 `x-same-domain`，也不带任何 `x-goog-ext-*`**。【实测】`sec-fetch-site` 是 `same-site`（batchexecute 是 `same-origin`）。

### 4.4 鉴权（从 bind 请求的 `$httpHeaders` 反推）

bind 请求把一串头塞在一个查询参数里：

```
?VER=8&RID=<n>&CVER=22&X-HTTP-Session-Id=gsessionid
&$httpHeaders=Authorization:SAPISIDHASH <ts>_<sha1> SAPISID1PHASH <ts>_<sha1> SAPISID3PHASH <ts>_<sha1>
              \r\nX-Goog-AuthUser:2
              \r\nX-Goog-Api-Key:<GOOG_API_KEY>
              \r\nX-Server-Token:<SERVER_TOKEN>
```

- 可以确认**用的是 SAPISIDHASH 家族鉴权**，且 `X-Goog-AuthUser` 与 URL 里的 `/u/<n>/` 一致。【实测】
- **`SAPISIDHASH` 的算法本身在抓包中不可见**（只有结果）。要自己实现得参照公开的 `SHA1("<ts> <SAPISID> <origin>")` 形式，但那**没有**被本抓包验证过。【未验证】
- `X-Goog-Api-Key` 是一个固定的 Web 客户端 API key（`AIza` 开头的 Google 公钥形状），`X-Server-Token` 是长不透明串，两者均已在本文档脱敏。

> **cookie 未出现在抓包中**（`request.cookies` 为空、无 `Cookie` 请求头），因此**真实认证 cookie 名无法从这两份 HAR 还原**。

---

## 5. rpcid 清单

HAR#1 出现 21 种 rpcid（共 49 次），HAR#2 出现 7 种（共 10 次）。「语义」列凡标【推断】的都是从载荷形状猜的。

| rpcid | 请求载荷 | 观察到的响应 | 语义 |
|---|---|---|---|
| `ESY5D` | `[null,[2,3,7,…,301]]`（192 个整数位号）；HAR#2 为 `[null,[5]]` | **位置敏感**的值数组：HAR#1 918 B（布尔/`null`/`[["JASMINE"]]`/`"NULL"`… 混杂），HAR#2 为 `[[null,null,null,null,true]]` | 批量读客户端功能开关/配置【推断】 |
| `Ub3MPb` | `[]` | `[]` | 空探针 / 心跳【推断】 |
| `VxUbXb` | `[]` | `[null,null,null,0]` | 轮询【推断】 |
| `MaZiqc` | `[21,null,[1,null,1]]` | `[]` | 设置写入，形如 `[<编号>,null,[…]]`【推断】 |
| `aPya6c` | `[]` | `[false,0,[]]` | 状态查询【推断】 |
| `cYRIkd` | `["en"]` | 14974 B 的 **Gem / 工具目录**：`[0][0]` 形如 `[["notebooklm_mcp"],"Gemini Notebook","https://www.gstatic.com/images/branding/productlogos/gemini_notebook/v2/192px.svg","", "<描述>", …]`，同批还有 `gmail_bard` → `"Gmail"` 等 | **Gem 列表**（含名称、图标 URL、描述） |
| `L5adhe` | 长度 N 的**稀疏数组**，仅末位有值；`[1]` 恒 `null`，`[2]` 为 `[N]` | `[1]` | 展示/打点上报【推断】。实测到的末位取值：`"56fdd199312815e2"`(N=100)、`1`(265)、`2`(87)、`"NULL"`(94)、`"LIKENESS_DISCOVERY_BANNER"`(94)、`[["Flash3p8:2"]]`(177)、`[["Flash3p8"]]`(178) |
| `Bsxleb` | `[[76091940,null,26],null,35,null,null,null,[null,null,"<GUID>"]]` | `[[[null,[1],null,[40]],[null,[1],null,[42]],[null,[1],null,[81]],[null,[2],null,[41]],[null,[1],null,[43]],[null,[3],null,[20]],[null,[3],null,[46]]],[[1],null,[1]],null,[null,null,"<GUID>"]]` | 模型/功能选单读写，请求与响应同形且 GUID 回传【推断】 |
| `GPRiHf` | `[]` | `[]` | — |
| `maGuAc` | `[1]` | `[]` | — |
| `Te6DCf` | `[["en"],[1,2]]` | 18092 B 的**发现/推荐提示词**列表（payload `[null, [ … ]]`；每项形如 `["snappy_cirrus",["Unlock BTS","7777"],"<描述>",[["Find your BTS theme song","<提示词正文>",null,["<图片URL>"],"…"],…]]`） | 发现页推荐提示词 |
| `o30O0e` | `[["me"],[[["person.photo","person.name","person.email"]],null,[1,7]]]` | 用户资料：昵称、邮箱、账号数字 id、头像 URL | **当前账号资料** |
| `K4WWud` | `[[0],["en"]]` | `[["United States","SWML_DESCRIPTION_FROM_YOUR_INTERNET_ADDRESS",false,null,"//www.google.com/maps/vt/data=<地图瓦片data串>"]]` | **按 IP 定位的国家/地区**（附地图瓦片 data 串） |
| `whPPme` | `["en",null,[4]]` | `[]` | — |
| `ozz5Z` | `[[[[null,"1",447],null,1],[[null,"1",448],null,1],…]]`（11 项） | **同形，第三项从 `1` 变 `0`** | 功能标志批量查询：请求带 `1` = 「我已知」，响应 `0` = 「未确认」【推断】 |
| `CNgdBe` | `[2,["en"],0]`；HAR#2 为 `[2,["en"],0,null,[2]]` | HAR#2 payload：`[null,null,null,[[1,"Organize your ideas","Group chats by topic and ground on your sources."],[3,"Study and learn","Get custom lessons and track your progress."]]]` | 新手引导 / onboarding 状态 |
| `I4z33b` | `[]` | `[]` | — |
| `ku4Jyf` | `["en",null,null,null,14,null,null,[32],null,[]]` | `[]` | — |
| `PCck7e` | `["r_983159447852d48c"]` | `[]` | 针对**单条回答**的操作，传入 response id【推断】 |
| `TUa2Cd` | `[0,null,null,null,["c_<会话ID>","r_983159447852d48c","rc_5d4297dd417df3b7"],"<不透明长令牌>"]` | `[]` | 反馈/点赞类操作，携带 会话+回答+分支 id 与反馈令牌【推断】 |
| `NkpXw` | `[["c_<会话ID>","r_643d77d2588268c5"],["<44字符令牌>"]]` | `[]` | 针对某条回答的操作（会话 id + response id + 44 字符令牌）【推断】 |
| `hNvQHb` | 见第 6 节 | 41119 B 的轮次数组 | **读取会话轮次** |

**id 命名**（`c_…` = 会话 id，`r_…` = 回答 id，`rc_…` = 回答分支/内容 id）—— 这些不是凭据，保留原值。

---

## 6. `hNvQHb` —— 读取会话轮次（核心）

### 6.1 请求

```
POST /u/<n>/_/BardChatUi/data/batchexecute?rpcids=hNvQHb
    &source-path=%2Fu%2F2%2Fapp%2F<会话ID>
    &bl=boq_gemini-web-uiserver_20261002.02_p0&f.sid=7668268599016089703
    &hl=en&pageId=none&_reqid=3440724&rt=c

f.req=[[["hNvQHb","[\"c_<会话ID>\",10,null,1,[0],[4],null,1]",null,"generic"]]]&at=<AT_TOKEN>
```

参数编码为 `[会话id, 10, null, 1, [0], [4], null, 1]`。**`10` 很可能是「取多少条 / 窗口上限」，`[0]`/`[4]` 是内容包含项开关** —— 均为【推断】，抓包里没有反例可比。`source-path` 用的是会话页路径。

### 6.2 响应骨架

响应 41119 B（解码后），payload 顶层是**长度 4 的数组**：

```json
[ turns, null, null, [] ]
```

`turns` 是**轮次数组，按时间倒序（最新在前）**，每项 5 元：

| 下标 | 内容 |
|---|---|
| `[0]` | `[会话id, 回答id]` |
| `[1]` | `[会话id, 回答id, 分支id]` 或 `null` —— 指向**更旧**的那一轮 |
| `[2]` | `[[<用户提问原文>], 2, null, 1, "<模型内部 id>", null×5, []]` → **用户输入在 `turns[i][2][0][0]`** |
| `[3]` | 长度 32 的元数据数组，关键下标见下 |
| `[4]` | `[秒, 纳秒]` 时间戳 |

`[3]` 的关键下标：

| 下标 | 含义 |
|---|---|
| `[3][0]` | **候选回答数组**，每项 `[分支id, [回答正文], …]` |
| `[3][3]` | **当前选中的分支 id** |
| `[3][8]` | 区域，例 `"US"` |
| `[3][12]` | 结构化的富内容（思维链 / 引用 / 图片等） |
| `[3][21]` | 模型展示名，例 `"3.8 Flash"` |
| `[3][31]` | 模型 id，例 `"gemini-3.8-flash"` |

**相邻轮次的链式关系（已验证）**：`turns[i][1][1] === turns[i+1][0][1]` 且 `turns[i][1][2] === turns[i+1][3][3]`。即每轮的 `[1]` 精确指回「上一轮的回答 id + 上一轮当前选中的分支 id」。

### 6.3 助手回答正文的提取规则（已验证）

```js
const cand = turns[i][3][0].find(c => c[0] === turns[i][3][3]);
const answer = cand && cand[1][0];   // 选中的那个分支的正文
```

- `turns[i][3][0]` 里**可能有空正文的候选分支**（`rc_…` 但正文长度为 0），必须按 `[3][3]` 匹配选中分支来过滤，不能直接取 `[0]`。

### 6.4 该会话的结构样例

捕获里的会话共 3 轮（下表按数组顺序 = 时间倒序）：

| 轮 | 用户提问（字符数） | 选中分支正文（字符数） | 候选分支 | 轮次时间戳 |
|---|---|---|---|---|
| 0 | `校对与订正`（5） | 2599 | `rc_ad44408c61728775` | 1791083661 |
| 1 | 粘贴的整份讲义（6936） | 284 | `rc_28f2d71161f7d861` | 1791083654 |
| 2 | `服务器讲解这个概念`（9） | 1628 | `rc_5d4297dd417df3b7`（1628）+ `rc_f2d1763ada56b07b`（**0**） | 1791083636 |

- 第 2 轮正好演示了「空候选分支必须过滤」：两个候选 `rc_5d4297dd417df3b7` / `rc_f2d1763ada56b07b`，后者正文长度为 0，靠 `[3][3]` 才选中了前者。
- 第 0 轮的正文里含富文本（Markdown 标题、表格、`\u003d` 形式的转义）；第 2 轮的正文里带引用图片 URL 与 `http://googleusercontent.com/image_agent_tag_…` 标记。
- 这三轮的提问文本，与 HAR#1 里三个 processSession 的提问帧**一一对应**（顺序一致，见第 7 节），可以互相校验。

---

## 7. `processSession` —— WebChannel（发消息走这里）

`https://geminiweb-pa.clients6.google.com/v1/processSession`。HAR#1 共 15 个请求 = 3 个会话 × 5 个请求。

### 7.1 三种请求

**(1) bind（建会话）**

```
POST /v1/processSession?VER=8&RID=<n>&CVER=22&X-HTTP-Session-Id=gsessionid&$httpHeaders=<见 4.4>
body: count=0
→ "51\n[[0,[\"c\",\"<SID>\",\"\",8,15,30000]]]\n"
```

`<SID>` 就是后续 `SID=` 要用的值。（`51` 是下一行的字符数。）

**(2) 发帧**

```
POST /v1/processSession?VER=8&gsessionid=<GSESSIONID>&SID=<SID>&RID=<n>&AID=<aid>&zx=<随机>&t=1
body: count=1&ofs=<n>&req0___data__=<base64url(protobuf)>
→ "8\n[<x>,<aid>,7]\n"   或   "9\n[<x>,<aid>,7]\n"
```

- `<GSESSIONID>` 是客户端自己生成的随机串（在 bind 响应里不出现，出现在发帧第一次的 `gsessionid=` 上）。
- 响应的**第二个数等于该请求 URL 里的 `AID`**（实测 3 个会话共 9 个帧里 8 个相符，只有第 3 会话的 `ofs=0` 帧请求 `AID=0` 而响应回了 `[1,1,7]`）。首个数是 `0`（每个会话的第一帧）或 `1`（后续）。**这两个数的确切含义未知**【推断】。
- **`zx` 是随机串，`t=1` 固定。**

**(3) 长轮询收**

```
GET /v1/processSession?gsessionid=<GSESSIONID>&VER=8&RID=rpc&SID=<SID>&AID=0&CI=0&TYPE=xmlhttp&zx=<随机>&t=1
→ 200，但响应体在抓包中为 0 字节
```

**服务端推流格式未知**（见第 9 节）。

### 7.2 发帧的 protobuf（逐字节验证）

**`ofs=0` 初始化帧**（实测 2087 / 3001 / 3003 字节三种长度）：

```
f1 = { f1 = { f1:1, f2:"56fdd199312815e2", f3:"en", f4:"<GUID>" },
       f2:0,
       f8:{ f5:{ f1:<~2 KB 不透明 blob>, f4:1 } } }
```

逐字节：帧头 `0a <len> 0a 3e 08 01 12 10 "56fdd199312815e2" 1a 02 "en" 22 24 "<GUID>"`（GUID 在偏移 31），内层 blob 起头 `0a 06 0a 00 10 00 38 00 12 04 0a 02 65 6e`（在偏移 78，含 `"en"`，其余是不透明令牌）。`56fdd199312815e2` 是客户端/模型 id，与 `x-goog-ext-525001261-jspb` 第 4 位出现过的那个值相同。【实测】

**`ofs=1` 发送提问帧** —— 纯文本与粘贴文档**同构**：

```
12 <len> 08 01 4A <len> 0A <len> <提问 UTF-8 原样>
```

即 `f2 = { f1:1, f9:{ f1:<文本> } }`。实测三例：

| 提问 | 帧字节数 | 帧头 hex | 说明 |
|---|---|---|---|
| `服务器讲解这个概念`（9 字符） | 35 | `12 21 08 01 4A 1D 0A 1B` | 之后 27 字节 UTF-8 |
| `校对与订正`（5 字符） | 23 | `12 15 08 01 4A 11 0A 0F` | 之后 15 字节 UTF-8 |
| 整份讲义（6936 字符） | 11005 | `12 FA 55 08 01 4A F5 55 0A F2 55` | 之后 10994 字节 markdown，**正文原样存储，未做压缩/转义** |

⚠️ 大帧的长度是**多字节 varint**（`FA 55` = 11002），不能按单字节长度解析。

**`ofs=2` 结束帧**：`22 02 08 01`（即 `f4 = { f1:1 }`），同时 URL 的 `AID=` 带上服务端刚返回的 AID（实测 40 / 16 / 61）。【实测】

### 7.3 一次会话的时序

```
bind  (count=0)                                   → [[0,["c","<SID>","",8,15,30000]]]
GET   长轮询 (RID=rpc, AID=0, CI=0)                → 200 空体
发帧  ofs=0  初始化 (AID=0)                        → [0,0,7]
发帧  ofs=1  提问    (AID=<服务端给的>)             → [1,<aid>,7]
发帧  ofs=2  结束    (AID=<服务端给的>)             → [1,<aid>,7]
```

三个会话分别对应 HAR#1 里三条提问，**发送顺序与第 6.4 节的三个轮次顺序一致**（会话 A=服务器讲解这个概念，B=讲义，C=校对与订正）。

### 7.4 信令端点

| 请求 | 载荷 | 响应 |
|---|---|---|
| `POST https://signaler-pa.clients6.google.com/punctual/v1/chooseServer?key=<GOOG_API_KEY>` | `[[null,null,null,[9,5],null,[["assistant-bard"],[null,1],[[["bard-client-sync"]]]]],null,null,0,0]` | `["<gsessionid>",3,null,"<epoch微秒>","<epoch微秒>"]` |
| `POST https://signaler-pa.clients6.google.com/punctual/multi-watch/channel?VER=8&gsessionid=<上一步返回值>&key=<GOOG_API_KEY>&RID=<n>&CVER=22&zx=<随机>&t=1` | `count=2&ofs=0&req0___data__=<urlencode(JSON)>` | `51\n[[0,["c","<SID>","",8,15,30000]]]\n` |

- `chooseServer` 返回的**第一个元素就是下一步 `gsessionid` 要用的值**。【实测】
- **`assistant-bard` / `bard-client-sync` 是信令频道名**，用于在线状态同步。【读码】

---

## 8. 「Copy response（复制回答）」的实现结论

**网页端回答下方的 Copy 按钮是纯客户端行为。**

- 它复制的是浏览器**已经从服务端拿到**的那条回答正文（Markdown 文本），**不产生任何新的网络请求**。两份 HAR 里都找不到与「复制」对应的请求（唯一的候选操作类 RPC `PCck7e`/`NkpXw`/`TUa2Cd` 在响应里全返回 `[]`，且它们分别在会话的不同时刻发出，与用户点 Copy 的时机无关）。【实测】
- 因此第三方客户端实现「复制回答」的正确做法是：
  1. 用 `hNvQHb` 读出轮次（第 6 节）；
  2. 按 6.3 的规则取出**选中分支**的正文（过滤掉空候选）；
  3. 写入系统剪贴板。

Windows 下的等价做法（`gemini.js` 的 `copy` 子命令已按此实现）：

```powershell
Set-Clipboard -Value "<回答正文>"     # 写
Get-Clipboard                          # 读（可用来校验）
```

---

## 9. 未覆盖 / 未知的部分（诚实清单）

| # | 事项 | 现状 |
|---|---|---|
| 1 | **会话列表 RPC 未出现** | 两份 HAR 里没有「列出所有会话」的调用（HAR#2 是直接打开已知会话 id 的页面）。要列会话需要另外抓一次侧边栏加载 |
| 2 | **长轮询的推流响应体没抓到** | 3 次 `RID=rpc` 的 GET 响应体都是 0 字节。**服务端如何把回答流式推回来完全未知** —— 这也意味着「发消息后拿到回复」这条链路目前只有请求侧证据 |
| 3 | **认证 cookie 名未知** | 两份 HAR 的 `request.cookies` 全空、无 `Cookie` 头，无法还原 cookie 名 |
| 4 | **`SAPISIDHASH` 算法未经抓包验证** | 只知道用的是 SAPISIDHASH / SAPISID1PHASH / SAPISID3PHASH 三件套（第 4.4 节），哈希怎么算出来的抓包里看不到 |
| 5 | `at` 令牌的生成方式 | 只知格式与「每页面加载恒定」，未在抓包中看到下发过程 |
| 6 | `hNvQHb` 的参数含义 | `[会话id, 10, null, 1, [0], [4], null, 1]` 里 `10`、`[0]`、`[4]`、末位 `1` 的确切含义均为【推断】 |
| 7 | 发帧响应的 `[<x>,<aid>,7]` | 三个数的含义未确认，且有一处（第 3 会话 `ofs=0`）不满足「第二个数 == 请求 AID」的规律 |
| 8 | `bl` / `x-client-data` / `x-goog-ext-*` 的取值来源 | `bl` 随版本变、`x-client-data` 每次都变，**不能硬编码**；它们的生成方式未知 |
| 9 | 回答正文里 `[3][12]` 富内容的结构 | 只确认它承载思维链/引用/图片，未逐字段解析 |

---

## 10. 附录 · 脱敏说明

本文档**没有**出现任何真实凭据或个人数据。以下内容在写入时被替换为占位符：

| 原数据类别 | 占位符 |
|---|---|
| `at` 令牌的不透明部分 | `<AT_TOKEN>`（保留 `:<毫秒时间戳>` 形式） |
| `SAPISIDHASH` / `SAPISID1PHASH` / `SAPISID3PHASH` 的 `<时间戳>_<sha1>` | `<ts>_<sha1>` |
| WebChannel 的 `gsessionid` / `SID` | `<GSESSIONID>` / `<SID>` |
| 各页面加载的实例 UUID（`x-goog-ext-525001261-jspb`、`Bsxleb`） | `<GUID>` |
| `x-browser-validation` / `x-client-data` | `<BROWSER_VALIDATION>` / `<CLIENT_DATA>`（**示例值本身就是脱敏后的形状，不是真实值**） |
| 用户昵称 / 邮箱 / 账号数字 id / 头像 URL | `<用户昵称>` / `<用户邮箱>` / `<账号ID>` / `<头像URL>` |
| 反馈类不透明令牌（`!…` 长串、44 字符令牌） | `<不透明长令牌>` / `<44字符令牌>` |
| `X-Server-Token` / 两处 `X-Goog-Api-Key` | `<SERVER_TOKEN>` / `<GOOG_API_KEY>` |
| `K4WWud` 返回的地图瓦片 data 串 | `<地图瓦片data串>` |

保留原值的是**非凭据的业务 id**：会话 id（`c_<会话ID>`）、回答 id（`r_…`）、分支 id（`rc_…`）、模型 id（`56fdd199312815e2` / `gemini-3.8-flash`）、以及 `f.sid`、`_reqid`、`bl` 这类会话级/构建级参数 —— 这些在后续抓包里会变，但本身不构成凭据。
