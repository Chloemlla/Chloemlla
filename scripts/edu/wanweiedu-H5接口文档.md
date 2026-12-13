# 万唯教育（rayschuban / wanweiedu）公众号 H5 · 接口与客户端技术文档

> 配套脚本：`wanweiedu.js`（单文件、零依赖、Node 18+，实测 Node 24.3）
> 状态标注约定：**【实测】**= 本机跑通并有命令/输出为证；**【读码】**= 从 bundle/接口表读出但未单独验证；**【未验证】**= 推测，不要据此下结论。

---

## 1. 抓包与逆向来源

| 来源 | 内容 |
|---|---|
| `weixin65747.wanweiedu.com.har` | 66 条请求，一次完整的「扫码进书」会话（PDF 应用 + 诵读应用） |
| `wanweiedu挖空练习.har` | 243 条，第二个 PDF 应用（挖空练习）会话 |
| `wanweiedu课标古诗文补充梳理.har` | 319 条，第三个应用的会话 |
| `https://weixin65747.wanweiedu.com/res/4b49de2dc1a705f5f38c.chunk.js` | 主 H5 入口 bundle，1,049,075 B（axios 拦截器 + 工具模块 + 全部 Center 服务定义） |
| `https://weixin65747.wanweiedu.com/ar/main-dc1ed741.min.js` | 阅读器（`/ar/` 路由）bundle，1,545,011 B，**dev 构建**，带 `__REACT_HOT_LOADER__` 源码路径注释 |

三个 HAR 都是 WebInspector 格式，**cookie 与 Set-Cookie 被工具剥掉了**（`request.cookies` 全空、无 `set-cookie` 响应头），所以 cookie 相关结论都来自 bundle 读码 + 活体探测，不是从 HAR 里扒的。

抓包里的业务链（后续所有分析都围绕它）：

```
扫码 → /ar/W65747/C42/A2159640/reading?sceneId=52151&bookId=2697&channelId=42&adviserId=52
     → 场景(qrcodeScene) → 应用(appResource) → 资源(resourceId) → oss 直链 → 下载
```

---

## 2. 主机与多公众号架构

- API 主机形如 `weixin{accountId}.wanweiedu.com`，抓包里出现过 `weixin23` / `weixin65747` / `weixin65749` / `weixin65752`。
- **同一个 appId / resourceId 在不同公众号主机上都能读**【实测】：`appcenter/.../listByApp4Wechat?appId=2122236` 在 `weixin65747` 与 `weixin65749` 上返回同样的 23 条 PDF。→ **内容 id 全局，域名只决定「入口/渠道」**，所以脚本的 `--base` 只影响入口解析，不影响能否下到文件。
- 页面路由形态：
  - 阅读器：`/ar/W{accountId}/C{channelId}/A{appId}/reading?...`
  - 应用页：`/W{accountId}/C{channelId}/application/{appId}/display|video?...`
  - 资源页：`/W{accountId}/C{channelId}/T{ts}/content/pdf/app/{resourceId}?appId=...`
  - 微前端子应用：`/{routeCode}/W{accountId}/C{channelId}/A{appId}/...`（例：`/tr/C42/A2167548/packagelist`）
- 短链：`https://qrcode.wanweiedu.com/{code}` **302**【实测】→ `https://weixin23.wanweiedu.com/W23/C42/application/{appId}/video?...`

---

## 3. 鉴权与服务端约定

### 3.1 `signature` 请求头（bundle 里的 `utils.createEncryption`）

```js
// 原实现（bundle 反混淆后）
createEncryption: function () {
  var e = nonce8();                       // 8 位
  e = e.replace(/-/g, 'h');
  var t = e + '-' + Date.now();           // 毫秒时间戳
  return { signature: md5(t + 'RAYS5.0yfzx') + '-' + t };
}
```

- 明文拼接**没有密钥**，只有固定盐 `RAYS5.0yfzx`，所以可以逐字节复刻。
- `signature = md5("<nonce8>-<ms>RAYS5.0yfzx") + "-" + "<nonce8>-<ms>"`，`nonce8` 里的 `-` 会先换成 `h`。
- **【实测】** 用抓包里的三条样本核对，md5 全部一致：

  | nonce-时间戳 | 抓包 signature | 脚本重算 |
  |---|---|---|
  | `inVksW39-1790854025571` | `9a4f1b1c722a2844b076059d766cdcaf` | 一致 |
  | `jescYC5Q9-1790854057607` | `1bd72a56fdd7b39fdb1afc0f4e128141` | 一致 |
  | `skjNa2nsn-1790854025995` | `d5d0bbff54873101b5e477f55eea0a65` | 一致 |

### 3.2 `nonce8`：H5 自己的时间编码器，不是随机数

```js
CHARS = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_-'   // 64 字符
// 首次调用时：洗出 16 个互不相同的字符作为字母表，记 PAD = encode(31536000)
// encode(num, shift)：低位在前的 base16，digit 先整体 +shift 再查表
// next()：sec = 今年 1/1 00:00(+08) 起的秒数；同一秒内 counter 自增；shift 随机取 0..15
//         返回 encode(sec, shift) + encode(counter, shift)   —— 7 位 + 1 位 = 8 位
```

- 原实现里 `padStartZERO` 的补位宽度来自 `p(31536e3)`，而那时字母表还是空串，`a` 被算成 `"undefined"×7`（63 字符），`Number(...)` 是 `NaN` → 补位分支永不执行 → **实际不补位，恒为 8 位**。脚本照抄了这个「不补位」的实际行为。
- 用途：`GET` 请求的查询参数 `t`，以及 `signature` 的 nonce。二者都取同一个生成器，但**不是同一个值**（抓包里能看出错位递增）。
- 服务端**不校验** `t` 的内容（它只是个防缓存串），但 `signature` 必须能对上。

### 3.3 cookie `userInfo`

```js
// bundle 读码：baseConfig
COOKIE: 'userInfo',  cookiePath: { path: '/', maxAge: 29030400 },
domain: location.hostname.slice(location.hostname.indexOf('.') + 1)   // → wanweiedu.com
userInfoCanNull: [ ...13 条白名单... ]   // 白名单之外的接口，没 cookie 直接 throw
```

cookie 值是 **params 串**（`k=v&k2=v2`，URL 编码后整串放进 cookie）【读码 + 实测】：

```js
// bundle: Auth.saveCookieUser
{ officialAccountsId, wechatUserId, partyId, userCode, mainUserId, payCode,
  hasSnapsis, channelId, userType }   // channelId 默认取 URL 里的 /C(\d+)/，兜底 999
```

实测结论：

| 事实 | 证据 |
|---|---|
| 服务端**只要求** cookie 里有可解析的 `wechatUserId` | `userInfo=wechatUserId%3D1` 也能读到内容【实测】 |
| 值必须是 `k=v` 形式，纯数字不行 | `userInfo=31849334` → 401 `errCode=602 用户未登录`；空值 → `errCode=90040005 Cookie 验证非法`【实测】 |
| **部分书类接口的「渠道标识」从 cookie 的 `channelId` 取**，不是查询参数 | `bookApp/listById`/`bookResource/listById` 一直报 `20210002 渠道标识不能为空~！`，参数名穷举 `channel/partyId/channelCode/...` 全无效；cookie 加 `&channelId=42` 后立刻 `errCode=0`【实测】 |
| 往 cookie 里塞 `sceneId`/`officialAccountsId` 会让网关 504 | 同一轮 sweep 里 8 个组合全 504；只加 `channelId` 稳定 200【实测】 |

**cookie 白名单（`userInfoCanNull`，13 条）**：`/readercenter/v1.0/wechatUser/getUserInfoByOpenId`、`/wechat/authorize/user`、`/channelcenter/v1.0/accountSetting/getChannel4Wechat`、`/channelcenter/v1.0/accountSetting/getOpreateManageInfo`、`channelcenter/v1.0/accountMapping/getTargetAccountSettingId`、`/channelcenter/v1.0/accountSetting/getDomainByWechat`、`/wechat/aliAuth/user`、`wechat/authorize/getUserByLocalCode`、`wechat/authorize/getTempUserByLocalCode`、`wechat/douyinAuth/getDouyinParam`、`wechat/douyinAuth/user`、`book/v1.0/bookAdviser/getBookWechatAuth`、`channelcenter/v1.0/qrcodeScene/isKXDBySceneId`。

### 3.4 游客通道（脚本默认走这条，**不需要登录**）

```
GET /wechat/authorize/getTempUserByLocalCode?localCode=<32 位 md5>&t=<nonce8>
→ { errCode:0, data:{ wechatUserId: 32421908, officialAccountsId: 999 } }
```

`localCode` 由前端生成：`md5(userAgent + random + random + Date.now())`，存 localStorage（`h.CONSTANT.LOCAL_CODE`，要求 32 位）【读码】。

**【实测】** 现场申请游客号并拼 cookie，下列接口全部 `errCode=0`：
`appResource/listByApp4Wechat`、`scenarizedAppResource/getResourceList4Wechat`、`contentcenter/resource/getDetailById4Wechat`、`app/getDetailById4Wechat`、`sceneBase`、`bookById`、`bookServes`、`listQrcode4All`…

只要读「我的」数据（阅读记录、余额、手机号）才需要真 cookie；此时用 F12 复制 `document.cookie` 或 Copy as cURL 即可（`userInfo` 是 JS 可读的，不是 HttpOnly）。

### 3.5 响应包络与错误码

统一 `{ errCode, message, data }`；`errCode === 0` 为成功。前端 axios 响应拦截器在非 0 时 `throw`【读码】。

实测遇到的错误码表：

| errCode | message | 出现处 / 含义 |
|---|---|---|
| 0 | 操作成功！ | 正常 |
| 602 | 用户未登录 | cookie 值不是 `k=v` 形式 |
| 90040005 | Cookie 验证非法 | cookie 值空 |
| 50010005 | 二维码不存在 | `channelSceneUrl/getBySceneId` 无效 sceneId（84000 起） |
| 20210002 | 参数有误 / 渠道标识不能为空~！ / 顾问标识不能为空~！ / useType == 1时 groupActivityId 不可为空！ | 书类接口参数/渠道缺失 |
| 20210004 | 分类不存在 | `bookGroup/getGroupNewsMaterialById` |
| 70010002 | 请选择所属运营 | `appProduct/listByApp4Wechat` 游客调用 |
| 70010015 | 参数有误 | `appResource/listResourceByApp4Wechat(New)` |
| 249010000 | 应用不存在 / 根据应用ID获取应用相关信息失败 | `audioapp/buyRecord/checkExpired`、VIDEO 应用查资源 |
| 249010001 | 场景化应用资源ID为空！ | `scenarizedAppResource/getResourceDetail` |
| 100010000 | 应用不存在 | 同上 |
| 20040003 | 用户Id,微信Id为空 | 游客调 `getUserInfoForClient` |
| 20040013 | 暂无充值活动 | `readercenter/active/getActiveItemList` |
| 30010008 | 参数有误！ | `resourcecenter/catalog/*` |
| 30030002 | 商品不存在！ | `resourcecenter/product/getServerTemplateInfo` |

### 3.6 会被拒绝的接口（脚本默认不碰）

打点/写入类：`commoncenter/user/track/report`（HAR 里 87+ 次）、`analysisengine/appRecord/create`、`analysisengine/weChatRecord/track`、`appcenter/app/addAppDownload`、`bookAuthCode/checkServe`、`appletHome/getSubscribeState`、`appletRecord/insert`、`resourcedenter/rshare/isShow`、`audioPlayRecordFacade/addUserPlayRecord`、`wechatUser/updateWechatUrl`。
脚本把它们标 `[写]`，只有显式 `--write` 才调用（避免污染对方埋点）。

---

## 4. 数据模型

### 4.1 场景（sceneId）——全局句柄

| 接口 | 返回 |
|---|---|
| `channelSceneUrl/getBySceneId?sceneId=` | `{ id, sceneId, jumpUrl(二维码 png), appletUrl, bookId, bookName }` |
| `qrcodeScene/getBase4WechatSimple?sceneId=` | 场景 + `messages[]`：每个应用入口 `{ messageId, fromId(=appId), fromType, url, title, serviceLead, materialId, coverImg, picUrl }` |
| `qrcodeScene/get4Wechat?sceneId=` | 更全：`{ sceneName, sceneCode, adviserBookId(=bookId), bookName, accountSettingId, channelPartyId, url, purposeType, landingPageType, qrcodeLabelDto{pro/dep/purLabelName}, adviserName, createdByUserLogin, ... }` |
| `qrcodeScene/get4WechatBase?sceneId=` | 同上，不含 messages |

- **sceneId 空间：1 ≈ 83000**【实测】。84000 → `50010005 二维码不存在`；80000 → book 3553；83000 → book 3397。
- 场景与书不是一对一：`52151/52505/52506 → book 2697`（同一本书多个码），`52150 → book 871`。
- `messages[].fromType` 取值实测有：`PDF`、`ARTICLE_READING`、`VIDEO`、`TEACH_RESOURCE`、`ANSWER`。
- `messages[].url` 可能是相对路径（`/C48/application/2163836/video?...`）或**微信小程序短链**（`http://weixin.qq.com/q/...`），后者带 `landingPageType`。

### 4.2 书（bookId）——全局句柄

| 接口 | 返回 |
|---|---|
| `book/getBaseById?bookId=` | `{ bookId, bookName, isbn, templetId/templetName, graLabelId, subLabelId, verLabelId, volLabelId, coverImg, bookPrice, bookAdviserDto{ bookAdviserId, adviserId, channelId, templetId, secondTempletId, thirdTempletId } }` |
| `qrcodeScene/listQrcode4All?bookId&adviserId&channelId&currentPage&numPerPage` ★ | 该书的**全部二维码场景**（分页）。`recordList[]` 里带 `sceneId/sceneName/accountSettingId/fromType/typeCode/url`，部分记录还带 `bookGroupServes[]{serveId,serveType,serveUrl,serveName,picUrl,typeCode}` |
| `qrcodeScene/listQrcode4BookCatalog?bookId&adviserId&channelId&...` ★ | 书的**目录级**二维码（一条一个篇目）。实测 book 2697 → 71 条（正好 71 篇）、3006 → 151 条、483 → 24 条 |
| `bookAdviser/getAnswerServesByBook?bookId&channelId&adviserId` ★ | 「答案/配套」服务清单：`{serveId, serveType, serveName, fromType, fromTypeName, coverImg, url}` |
| `bookPackServe/listBookServe4Wechat?bookId&adviserId` | `{bookName, coverImg, isOpen}` |
| `bookApp/listById?bookId&adviserId` | 书的直接应用（需要 cookie 里的 `channelId`） |
| `bookResource/listById?bookId&adviserId` | 书的资源文件 `{products, resourceFiles}`（游客恒空） |

- **bookId 空间：1 ≈ 3900**【实测】。3800 有书、4000 空。全扫 1–3900 = 3834 本实书 + 66 个空号。
- 实测反例要记：`listQrcode4All(3557)`/`listQrcode4All(3566)` 在 adviserId∈{12,49,52,65} × channelId∈{23,42,48,120} 全部 `totalCount=0`，**但这本书在场景索引里确实有 133/91 个码** → 该接口对部分 2026 新书不可用，不能当成唯一入口。所以脚本的 `--book` 是**四个来源合并**（本地场景索引 → listQrcode4All → listQrcode4BookCatalog → getAnswerServesByBook）。
- `bookLabel/getBookLabelTrimList` → 173 条标签表，4 类：type1 学科（27 语文…66 马列）、type2 年级（1 一年级…25 高中通用）、type3 版本（68 上海市…157 地区专版）、type4 年份册次（158 2019年上册…175 全一册）。
  ⚠️ **书上的 `graLabelId/subLabelId/...` 不在这个表里**（实测 book 2697 → 2116/2040/2044/2065；book 3006 → 2012；book 3566 → 2011），是另一套 id。所以**按年级/册次筛书只能靠书名**，不能靠 label 表。
  实测 label id 的聚类（可用于粗筛，非权威）：2010/3020=高考类、2011/2012=高一视频课、2009=九年级、2020=小升初、2114=中考、2116=高中通版。

### 4.3 应用（appId）与类型

| typeCode | 实测代表 | 资源来源 |
|---|---|---|
| `PDF` | 2159639 挖空练习（13/10/17 页 PDF + 逐页 jpg） | `appcenter/appResource/listByApp4Wechat` |
| `ARTICLE_READING` | 2159640 诵读（71+18 篇 mp3+lrc）、2160567 单篇 | `scenarizedapp/scenarizedAppResource/getResourceList4Wechat` |
| `TEACH_RESOURCE` | 2167548 名校期中考试卷（18 个 `.doc`） | `appResource/listByApp4Wechat`（`fileCategory=WORD`） |
| `ANSWER` | 2111218 点拨解题关键点 | 实测 `appResource` 返 0 → 无文件可下 |
| `VIDEO` | 2112819 / 2163836 视频讲解 | **无**，见 §7.1 |

- `appcenter/appType/listAppTypeRoutes?officialAccountsId&channelId` → **38 条** `{typeCode, routeCode}` 微前端路由表：`ARTICLE_READING→ar`、`TEACH_RESOURCE→tr`、`ITEM_BANK→pretest`、`LIVE_TIMETABLE→live`…… **表里没有 `VIDEO`**，所以视频页不跳子应用。
- `app/getDetailById4Wechat?appId=` → `{ typeCode, appTypeDto, title, channelId, proLabelId, depLabelId, purLabelId, price, resourceFileNum, isZip, accountSettingId, domain, ... }`
- `app/getServerInfo?serviceId=` → `{ serviceId, typeCode, name, coverUrl, shortTitle, contentType }`
- `appcenter/appResource/getResourcesByCondition4Mobile?appId&currentPage&numPerPage` → 分页 `{recordList,...}`（用于「按条件取资源」，APP 维度）
- `appcenter/appResourceRar/getByApp4Wechat?appId=` → 整包：`{ name, size, fileRarDtos[] }`（有料的 app 会给 zip 条目）【实测：2159639 有 1 个，VIDEO app 只有 name】

### 4.4 资源（resourceId）与三种清单来源

资源 id 是**全局稠密空间**（`contentcenter/resource/getDetailById4Wechat?resourceId=` 单条查）【实测】：41464=mp3、24722=pptx、9182=pdf、105561=VIDEO mp4(20 MB)、147856=PDF(13 页分图)、150652=PDF。

> 注意：`resourceId` 与 `sceneId`、`materialLibId` **数值空间不同**，只是数字会撞（scene 52146 的 materialId=105561，恰好 contentcenter 里 105561 也是个 VIDEO 资源，但两者无关——名称/标签对不上）。**不要用 materialId 当 resourceId 用。**

| 来源 | 形态 | 归类规则 |
|---|---|---|
| `appcenter/appResource/listByApp4Wechat?appId=` | 记录含 `fileUrl` + `resourcePdfItems[]`（PDF）或 `fileUrl`（AUDIO/WORD） | 按记录自己的 `fileCategory`/`fileType` 判，**不看接口名** |
| `scenarizedapp/scenarizedAppResource/getResourceList4Wechat?appId=` | 记录含 `resourceUrl`、`lyricUrl`、`lyricText`、`duration`、`catalogName` | 同上 |
| `contentcenter/resource/getDetailById4Wechat?resourceId=` | 单条，含 `fileUrl`、`fileCategory`、`fileSize`、`resourcePdfItems[]` | 同上 |

`normalizeResource()` 的判定顺序（脚本实现）：

```
PDF   ← resourcePdfItems 非空 | fileCategory=PDF | fileType=pdf | url 以 .pdf 结尾
音频  ← fileCategory=AUDIO   | 扩展名在 [mp3 wav m4a aac flac ogg mp4 wma amr] | 只有 resourceUrl 没 fileUrl
其它  ← 归 kind='file'（WORD/PPT/EXCEL/ZIP/MP4…），fileLabel 记 fileCategory（如 WORD）
```

两份清单会有重叠（实测 app 2159640：`appResource` 71 条 ⊂ `scenarizedAppResource` 89 条，resourceId 全相同）→ 合并时**先出现的那份定顺序，后来者只补空字段**（`mergeResourceItems`）。

### 4.5 直链（对象存储）

- 域名：`oss.wanweiedu.com`（主）、`file.wanweiedu.com`、`oss.5rs.me`、`file.5rs.me`、`r.5rs.me`（部分路径 403）【实测】
- **公开、无签名、无需 cookie、支持 Range**【实测】：PDF `206 Partial Content` + `Content-Range: bytes 0-1023/470480`；mp3 `Content-Length: 590253`；jpg 同样支持 Range。
- Range 的字节稳定【实测】：同 URL 两次全量 md5 一致；`Range: 0-1023` 的前 1024 字节与全量前 1024 字节 md5 一致 → **分片续传安全**。
- ⚠️ **图片被 CDN 压一道**【实测】：原图 363,933 B → 实际下发 252,240 B（`eo-inner-image-stage-status: upstream:879;363933|compress:170;252240`），加 `?original=1` 也只是让回源取原图，边缘压缩照做。**要无损就下 PDF 原件。**
- 音频的 `fileSize`（接口给的源文件大小）常大于实际转码 mp3（实测 1,776,186 → 590,253），所以脚本对音频**不报预估大小**，认响应头。

---

## 5. 接口清单（脚本 `--list-apis` 的完整注册表，93 个）

`★` = 下载主链路；`[写]` = 打点/写入类，脚本默认拒绝（需 `--write`）。



### 5.1 channelcenter · 渠道/公众号/扫码场景（16）

| 名称 | 方法 | 路径 | 参数 | 说明 |
|---|---|---|---|---|
| `channelInfo` | GET | `/channelcenter/v1.0/accountSetting/getOpreateManageInfo` | `officialAccountsId` | 公众号运营信息（名称/域名/支付号） |
| `accountMapping` | GET | `/channelcenter/v1.0/accountMapping/getTargetAccountSettingId` | `originAccountSettingId, channelName` | 渠道号映射（微信/手机） |
| `accountRandom` | GET | `/channelcenter/v1.0/accountSetting/getRandom` | `channelId` | 渠道随机串 |
| `appParam` | GET | `/channelcenter/v1.0/accountSetting/getAppParam` | `url` | 按地址取渠道参数 |
| `sceneBase` | GET | `/channelcenter/v1.0/qrcodeScene/getBase4WechatSimple` | `sceneId` | 场景详情 + 应用入口列表（data.messages） ★ |
| `sceneDetail` | GET | `/channelcenter/v1.0/qrcodeScene/get4Wechat` | `sceneId` | 场景详情（含 messages） |
| `sceneDetailBase` | GET | `/channelcenter/v1.0/qrcodeScene/get4WechatBase` | `sceneId` | 场景详情（不含 messages） |
| `sceneBook` | GET | `/channelcenter/v1.0/channelSceneUrl/getBySceneId` | `sceneId` | 场景号 → 书（bookId/bookName/jumpUrl） ★ |
| `bookScenes` | GET | `/channelcenter/v1.0/qrcodeScene/listQrcode4All` | `bookId, adviserId, channelId, currentPage, numPerPage` | 书 → 全部二维码场景（记录里带应用 URL / bookGroupServes） ★ |
| `bookCatalogScenes` | GET | `/channelcenter/v1.0/qrcodeScene/listQrcode4BookCatalog` | `bookId, adviserId, channelId, currentPage, numPerPage` | 书目录二维码（按篇目，一条一个篇目） ★ |
| `sceneQrMessage` | GET | `/channelcenter/v1.0/qrcodeScene/getQrMessageBySceneId4Wechat` | `sceneId` | 场景挂的消息/应用 |
| `qrMessage` | POST | `/channelcenter/v1.0/qrcodeScene/getQrMessage4Wechat` | — | 场景消息（POST 版） |
| `bookInfo4url` | GET | `/channelcenter/v1.0/qrcodeScene/getBookInfo4url` | `url` | 按页面 URL 反查书 |
| `sceneHasCatalog` | GET | `/channelcenter/v1.0/qrcodeScene/hasBookCatalog` | `sceneId` | 场景是否带目录 |
| `sceneIsKxd` | GET | `/channelcenter/v1.0/qrcodeScene/isKXDBySceneId` | `sceneId` | 是否开学典场景 |
| `bookPackServe` | GET | `/channelcenter/v1.0/bookPackServe/listBookServe4Wechat` | `bookId, adviserId` | 书包服务开关 |

### 5.2 book · 书与资源（22）

| 名称 | 方法 | 路径 | 参数 | 说明 |
|---|---|---|---|---|
| `bookBase` | GET | `/book/v1.0/bookGroup/getBookBase4Applet` | `sceneId` | 书名 / 册次 / 顾问 / 渠道 ★ |
| `bookById` | GET | `/book/v1.0/book/getBaseById` | `bookId` | 书基本信息（书名/ISBN/年级学科标签/顾问渠道） ★ |
| `bookByIsbn` | GET | `/book/v1.0/book/getJournalPageByIsbn` | `isbn` | 按 ISBN 查书 |
| `bookServes` | GET | `/book/v1.0/bookAdviser/getAnswerServesByBook` | `bookId, channelId, adviserId` | 书 → 配套应用/答案服务清单 ★ |
| `bookAppList` | GET | `/book/v1.0/bookApp/listById` | `bookId, adviserId` | 书的直接应用（渠道从 cookie 的 channelId 取） |
| `bookResourceList` | GET | `/book/v1.0/bookResource/listById` | `bookId, adviserId` | 书的资源文件（渠道从 cookie 取） |
| `bookGroupBase` | GET | `/book/v1.0/bookGroup/getBookBaseInfo4Applet` | `bookId, sceneId` | 书组信息 |
| `bookGroupNews` | GET | `/book/v1.0/bookGroup/getGroupNewsMaterialById` | `bookGroupId, useType, classifyId` | 书组素材 |
| `bookResourcePage` | GET | `/book/v1.0/resourcePage/getResourcePageByBookGroupId4Wechat` | `bookGroupId, currentPage, numPerPage` | 资源页（书信息 + 导航 + 书城列表） |
| `bookRights` | GET | `/book/v1.0/rightsSetting/getRightsItemGroupsByBookGroup` | `bookGroupId` | 按书组取权益/资源分组 |
| `bookLabels` | GET | `/book/v1.0/bookLabel/getBookLabelTrimList` | — | 书的年级/学科/版本标签表（173 条） |
| `bookSearch` | GET | `/book/v1.0/book/listPage4Wechat` | `currentPage, numPerPage` | 我的书分页（需登录，游客恒为空） |
| `hotBooks` | GET | `/book/v1.0/search/getHotBookList4H5` | — | 热门书 |
| `bookJumpState` | GET | `/book/v1.0/bookAdviser/getJumpBookState` | `bookId, channelId, adviserId` | 跳书状态 |
| `bookPhoneAuth` | GET | `/book/v1.0/bookAdviser/getBookPhoneAuth` | `bookId, sceneId, adviserId` | 是否开手机号授权 |
| `bookAuthUser` | GET | `/book/v1.0/bookAuthUser/checkIsHaveAuthWithServer` | `serveId` | 这本书是否已授权 |
| `bookAuthCode` | POST | `/book/v1.0/bookAuthCode/checkServe` | — | 校验授权码 `[写]` |
| `bookRecommend` | GET | `/book/v1.0/resourcePage/getServeRecommendList` | `sceneId, bookId, channelId, adviserId, serveId, serveType` | 相关推荐 |
| `bookCollectState` | GET | `/book/v1.0/serveCollect/getCollectState` | `serverId, serveType` | 收藏状态 |
| `bookAdvertising` | GET | `/book/v1.0/advertising/get4Wechat` | `adPositionDetail` | 广告位 |
| `bookSubscribe` | POST | `/book/v1.0/appletHome/getSubscribeState` | — | 小程序订阅状态 `[写]` |
| `bookAppletRecord` | POST | `/book/v1.0/appletRecord/insert` | — | 小程序浏览记录 `[写]` |

### 5.3 appcenter · 应用（19）

| 名称 | 方法 | 路径 | 参数 | 说明 |
|---|---|---|---|---|
| `appDetail` | GET | `/appcenter/v1.0/app/getDetailById4Wechat` | `appId` | 应用详情（typeCode / 标题 / 价格） ★ |
| `appServerInfo` | GET | `/appcenter/v1.0/app/getServerInfo` | `serviceId` | 应用服务信息 |
| `appTitle` | GET | `/appcenter/v1.0/appExtend/getTitleByApp4Wechat` | `appId` | 应用扩展标题 |
| `appPrecheck` | GET | `/appcenter/v1.0/appPreconditions/checkUser4Wechat` | `appId` | 使用前置条件（是否已填资料） |
| `appPreOptions` | GET | `/appcenter/v1.0/appPreconditions/getOptionList4Wechat` | `appId` | 前置条件选项 |
| `appProducts` | GET | `/appcenter/v1.0/appProduct/listByApp4Wechat` | `appId` | 应用商品 |
| `appResources` | GET | `/appcenter/v1.0/appResource/listByApp4Wechat` | `appId` | PDF 类应用资源列表（fileUrl + 逐页图） ★ |
| `appShare` | GET | `/appcenter/v1.0/appShare/getByApp4Wechat` | `appId` | 分享文案 |
| `appShareHigh` | GET | `/appcenter/v1.0/appShareHigh/getByApp4Wechat` | `appId` | 分享海报信息 |
| `appCatalogs` | GET | `/appcenter/v1.0/catalog/getCatalogsByAppId4Mobile` | `appId` | 移动端目录树 |
| `appFissionPoster` | GET | `/appcenter/v1.0/fissionPosterTools/getAppFissionPoster4Wechat` | `appId` | 裂变海报 |
| `appInfoCollect` | GET | `/appcenter/v1.0/informationCollectTools/getAppOptions4Wechat` | `appId` | 信息收集表单 |
| `appJumpBook` | GET | `/appcenter/v1.0/jumpBook/getByFromId4Wechat` | `fromId, fromType` | 是否跳转到别处 |
| `appRelatedInfo` | GET | `/appcenter/v1.0/officialAccountTools/getAppRelatedInfo4Wechat` | `appId` | 关联公众号 |
| `appPhoneAuth` | GET | `/appcenter/v1.0/phoneAuth/getByFromId4Wechat` | `fromId` | 手机号授权配置 |
| `appPushEvent` | GET | `/appcenter/v1.0/pushEvent/get4BrowseApp` | `appId` | 浏览推送事件 |
| `appSafetyChain` | GET | `/appcenter/v1.0/safetyChainTools/getSafetyChain4Wechat` | `appId, productId` | 防截图 / 水印等限制 |
| `appResourceIndex` | GET | `/appcenter/v1.0/appResource/getIndexInList` | `appId, resourceId` | 资源在该应用里的序号 |
| `appAddDownload` | POST | `/appcenter/v1.0/app/addAppDownload` | — | 下载次数上报 `[写]` |

### 5.4 scenarizedapp · 诵读/图文阅读（10）

| 名称 | 方法 | 路径 | 参数 | 说明 |
|---|---|---|---|---|
| `attachInfo` | GET | `/scenarizedapp/v1.0/appAttachInfo/getAppAttachInfo4Mobile` | `appId` | 应用挂载信息（标题 / 产品 / 是否已购） ★ |
| `audioResources` | GET | `/scenarizedapp/v1.0/scenarizedAppResource/getResourceList4Wechat` | `appId` | 诵读类资源列表（mp3 + lrc + 歌词） ★ |
| `readCatalogs` | GET | `/scenarizedapp/v1.0/catalogFacade/getCatalogsByAppId4Wechat` | `appId` | 诵读目录（教材篇目 / 课标篇目…） ★ |
| `bookRead` | GET | `/scenarizedapp/v1.0/bookRead/getBookReadByAppId4Wechat` | `appId, resourceId, pageId` | 阅读进度 |
| `bookPurchase` | GET | `/scenarizedapp/v1.0/bookRead/getPurchaseInfoByAppId` | `appId` | 购买信息 |
| `recordingList` | GET | `/scenarizedapp/v1.0/scenarizedAppRecording/getUserRecordingList` | `currentPage, numPerPage, appId` | 我的朗读记录 |
| `sceneResource` | GET | `/scenarizedapp/v1.0/scenarizedAppResource/getResourceList4Wechat` | `appId` | 诵读类资源（分页版 getResourceListPage4Wechat） |
| `sceneResourcePage` | GET | `/scenarizedapp/v1.0/scenarizedAppResource/getResourceListPage4Wechat` | `appId, currentPage, numPerPage` | 诵读类资源（分页） |
| `sceneResourceDetail` | GET | `/scenarizedapp/v1.0/scenarizedAppResource/getResourceDetail` | `appId, resourceId` | 场景化应用单条资源 |
| `addPlayRecord` | POST | `/scenarizedapp/v1.0/audioPlayRecordFacade/addUserPlayRecord` | — | 播放记录上报 `[写]` |

### 5.5 contentcenter · 内容资源（1）

| 名称 | 方法 | 路径 | 参数 | 说明 |
|---|---|---|---|---|
| `resourceDetail` | GET | `/contentcenter/v1.0/resource/getDetailById4Wechat` | `resourceId` | 单个资源详情（PDF 原件 + 逐页图） ★ |

### 5.6 resourcecenter · 商品/资源位（5）

| 名称 | 方法 | 路径 | 参数 | 说明 |
|---|---|---|---|---|
| `templateDisplay` | GET | `/resourcecenter/v1.0/product/getServerTemplateIsDisplay` | `serviceId, type` | 模板是否展示 |
| `freeCodeExist` | GET | `/resourcecenter/v1.0/productFreeCode/checkFreeCodeExist` | `productId` | 有无免费码 |
| `freeCodeCount` | GET | `/resourcecenter/v1.0/productFreeCode/getFreeCodeCountByProId` | `productId` | 免费码数量 |
| `pluginServeList` | GET | `/resourcecenter/v1.0/pluginColumn/getServeItemListByProductId4Wechat` | `productId` | 按产品取服务项 |
| `rshareShow` | POST | `/resourcecenter/v1.0/rshare/isShow` | — | 是否展示分享 `[写]` |

### 5.7 readercenter · 阅读器与用户（6）

| 名称 | 方法 | 路径 | 参数 | 说明 |
|---|---|---|---|---|
| `userInfo` | GET | `/readercenter/v1.0/wechatUser/getUserInfoForClient` | — | 当前微信用户（游客号会报 20040003） |
| `userPhone` | GET | `/readercenter/v1.0/wechatUser/getUserPhoneNumber` | `officialAccountsId` | 绑定手机号 |
| `userAccount` | GET | `/readercenter/v1.0/account/getUserAccountDetail` | — | 账号余额 |
| `activeItems` | GET | `/readercenter/v1.0/active/getActiveItemList` | — | 充值活动列表 |
| `activePop` | GET | `/readercenter/v1.0/active/getActivePopInfo` | `activeType` | 活动弹窗 |
| `updateWechatUrl` | GET | `/readercenter/v1.0/wechatUser/updateWechatUrl` | `needVerify` | 更新微信头像昵称 `[写]` |

### 5.8 wechat · 授权（1）

| 名称 | 方法 | 路径 | 参数 | 说明 |
|---|---|---|---|---|
| `tempUser` | GET | `/wechat/authorize/getTempUserByLocalCode` | `localCode` | 游客号（无需登录） ★ |

### 5.9 usercenter · 用户中心（2）

| 名称 | 方法 | 路径 | 参数 | 说明 |
|---|---|---|---|---|
| `balanceState` | GET | `/usercenter/v1.0/channel/getBalanceActivityState` | `channelId` | 渠道充值活动开关 |
| `phoneAreaMap` | GET | `/usercenter/v1.0/common/getPhoneAreaMap` | — | 手机区号表 |

### 5.10 wxwork · 企业微信（1）

| 名称 | 方法 | 路径 | 参数 | 说明 |
|---|---|---|---|---|
| `wxworkQrcode` | GET | `/wxwork/v1.0/contact/getWxQrcode4Config` | `targetId, type` | 企业微信二维码配置 |

### 5.11 groupapp · 集团应用（1）

| 名称 | 方法 | 路径 | 参数 | 说明 |
|---|---|---|---|---|
| `groupCopyright` | GET | `/groupapp/v1.0/groupCopyrightCode/getByAppId4Wechat` | `appId` | 是否开启版权码 |

### 5.12 audioapp · 音频应用（1）

| 名称 | 方法 | 路径 | 参数 | 说明 |
|---|---|---|---|---|
| `audioExpired` | GET | `/audioapp/v1.0/buyRecord/checkExpired` | `appId` | 音频购买是否过期 |

### 5.13 promotion · 优惠（1）

| 名称 | 方法 | 路径 | 参数 | 说明 |
|---|---|---|---|---|
| `discount` | GET | `/promotion/v1.0/discount/getDiscountContent4Wechat` | `typeCode, objId, fromCode` | 优惠信息 |

### 5.14 function · 功能开关（2）

| 名称 | 方法 | 路径 | 参数 | 说明 |
|---|---|---|---|---|
| `dlApp` | GET | `/function/v1.0/dlBook/checkIsDlApp` | `appId` | 是否可通过客户端下载 |
| `pushInfo` | GET | `/function/v1.0/push/getPushInfo` | `bookId, sceneId` | 推送配置 |

### 5.15 drawapp · 抽奖（1）

| 名称 | 方法 | 路径 | 参数 | 说明 |
|---|---|---|---|---|
| `festivalDraw` | GET | `/drawapp/v1.0/prize/getFestivalDrawOpen` | `sceneId, channelId, appId` | 节日抽奖开关 |

### 5.16 commoncenter · 通用（2）

| 名称 | 方法 | 路径 | 参数 | 说明 |
|---|---|---|---|---|
| `downloadStatement` | GET | `/commoncenter/v1.0/statement/getDownloadStatementWechat` | `adviserId` | 下载声明 |
| `trackReport` | POST | `/commoncenter/v1.0/user/track/report` | — | 埋点上报 `[写]` |

### 5.17 analysisengine · 埋点分析（2）

| 名称 | 方法 | 路径 | 参数 | 说明 |
|---|---|---|---|---|
| `appRecordCreate` | POST | `/analysisengine/v1.0/appRecord/create` | — | 浏览记录上报 `[写]` |
| `wechatTrack` | POST | `/analysisengine/v1.0/weChatRecord/track` | — | 微信埋点上报 `[写]` |

> 共 93 个接口，由 `node wanweiedu.js --list-apis` 机械导出（改脚本后重跑同目录的注入脚本即可同步）。★ = 下载主链路；`[写]` = 打点/写入类，默认拒绝，需 `--write`。
---

## 6. 全链路（脚本实际走的路径）

```
1) 入口解析
   --url "<H5 地址>" / 位置参数粘地址 / 无参时读剪贴板 / --scene <id> / --app <id> / --resource <id>
   parseEntryUrl 从 /ar/W<acc>/C<ch>/A<appId>/... 、/application/<appId>/... 、/content/<t>/app/<resourceId>
   以及 query 里拆 base/channelId/sceneId/bookId/adviserId/appId/resourceId

2) 会话
   --cookie > cookie 文件 > 剪贴板 > 自动申请游客号（getTempUserByLocalCode）
   cookie 值形如 userInfo=wechatUserId%3D<id>%26channelId%3D42

3) 场景 → 应用
   sceneApps: qrcodeScene/getBase4WechatSimple → messages[].fromId（只留纯数字 fromId）

4) 书 → 应用（--book）
   bookById → 顾问/渠道 → listQrcode4All（分页）+ listQrcode4BookCatalog（分页）
   + getAnswerServesByBook + 本地场景索引 → 去重合并 → apps[]

5) 应用 → 资源
   appResources(appId, title, typeHint)：
     typeHint==='VIDEO' → 直接短路返回 video:true（不打任何资源接口）
     否则并发 5 个调用：appResource/listByApp4Wechat、scenarizedAppResource/getResourceList4Wechat、
                       app/getDetailById4Wechat（有 hint 就跳过）、appAttachInfo、catalogFacade
     两份清单 → normalizeResource → mergeResourceItems

6) 资源 → 目标文件（按 --kind 过滤）
   pdf  → <out>/<应用名>/<资源名>.pdf
   jpg  → <out>/<应用名>/<资源名去后缀>/001.jpg …（seqNum 排序）
   mp3  → <out>/<应用名>/<资源名>.mp3（扩展名取 URL 真后缀）
   lrc  → <out>/<应用名>/<资源名>.lrc
   file → <out>/<应用名>/<资源名>.<真后缀>

7) 下载
   每片都带 Range: bytes=from-to（片长 8 MB，首片即拿到 Content-Range 总长）
   206 → 写 offset；200（服务端忽略 Range）→ 截断从 0 重写
   落完校验 size === Content-Range 总长 → rename(.part → dest) → 写状态文件
```

---

## 7. 边界与限制（含「做不到」的实证）

### 7.1 `typeCode=VIDEO` 拿不到文件（本会话重点排查项）

结论：**这些视频不在 H5 接口体系里**。逐条实证：

| 检查 | 结果 |
|---|---|
| `app/getDetailById4Wechat?appId=2112819` | `typeCode=VIDEO`，`resourceFileNum: 0`，全字段里**没有任何 url 字段**（只有 squareImg/transverseImg） |
| `app/getServerInfo?serviceId=2163836` | `{typeCode:VIDEO, name:"GXYCY填空第9题.mp4", ...}`，无 URL |
| `appResource/listByApp4Wechat` · `listByApp4WechatNew` · `listResourceByApp4Wechat(New)` | 全 `[]` |
| `appResource/getResourcesByCondition4Mobile` | `recordList=0` |
| `appResourceRar/getByApp4Wechat` | 只回 `{name:"…mp4"}`，无 `fileRarDtos` |
| `catalog/getCatalogsByAppId4Mobile` · `getCatalogsAnd3ResourcesByAppId4Mobile` | `[]` |
| `appResource/getDetailByResourceId` | `{hasDone}` |
| `scenarizedapp/scenarizedapp/getResourceDetail` | **HTTP 502**（网关 502，无论带不带 `token` 头 / `userCode`） |
| 多主机 × 多 channelId 组合（3 host × 4 channel × 2 app） | 24 个组合全 0 |
| 二维码本身 | `scene.url` = `http://weixin.qq.com/q/...`（小程序短链）或 `https://qrcode.wanweiedu.com/...`（302 到 H5 视频页） |
| 微前端路由表 | 38 条里**没有 VIDEO** |
| 阅读器 bundle | 含 `openTagList:["wx-open-launch-weapp", ...]` |

→ 视频内容在**微信小程序**侧；H5 这套接口只有「跳转入口」，没有文件。脚本因此**短路跳过**并在 UI 里写明原因（旧版文案把它误判成 `--kind` 过滤问题）。
⚠️ 但 `contentcenter/resource/getDetailById4Wechat?resourceId=` 对**已知 resourceId** 的 VIDEO **是会给 mp4 直链的**【实测 105561 → 20 MB mp4】，难点只在「拿不到 resourceId」。

### 7.2 其它实测限制

- 不是每个场景都有应用：`sceneBase(60000/80000)` messages=0；2026 视频课书（3557/3559/3566）有码但码后无应用。
- 游客调 `bookApp/listById`/`bookResource/listById` 恒空（服务端按用户权益过滤）。
- `appProduct/listByApp4Wechat` 游客报 `70010002 请选择所属运营`。
- `contentcenter` 的资源 id 空间稠密但**没有「按书/按标签列资源」的接口**（已探：`resourcecenter/catalog/*` 报参数有误、`appcenter/*` 全空）→ 想找某本书的视频 resourceId 只能**暴力扫 id 空间**（实测扫描速率 ≈ 30–50 id/s，10 万 id 要半小时以上，不划算）。

---

## 8. 客户端（`wanweiedu.js`）设计

### 8.1 形态

- 单文件 CommonJS，零第三方依赖，Node 18+（全局 `fetch`）；实测 Node v24.3.0。
- 目录约定（与仓库既有 `quark-download.js` 一致）：
  - 会话缓存 `<脚本目录>/.wanweiedu-cookie`（默认；`--cookies` 可换，`-` 表示不落盘）
  - 下载状态 `<out>/.wanweiedu.json`：`completed[url] = {saved, size, ts}`
  - 目录索引 `<out>/.wanweiedu-index.json`：`{scenes:{id:{b,n,a}}, books:{id:{n,adv,ch,t,g,s,v,vo}}}`
- CLI 优先级：`CLI > 环境变量 > 默认值`；`--help` 直接把文件头注释渲染出来。

### 8.2 入口与模式

| 参数 | 作用 |
|---|---|
| `--scene <id>` / `--app <id>…` / `--resource <id>…` / `--book <id>…` | 指定入口（可组合） |
| `--url "<地址>"` / 位置参数粘地址 / 无参读剪贴板 | 从 H5 地址自动拆入口 |
| `--books [--grep 关键词…]` | 只看索引里的书目（纯本地，不联网、不起代理） |
| `--scan-scenes <a-b>` / `--scan-books <a-b>` | 建索引（可断点续扫、写入前合并） |
| `--json` | 把「要下什么」打成 JSON（场景→应用 / 应用→资源 / 书→应用） |
| `--api <名称> 参数=值 [--body json]` / `--list-apis` | 通用接口控制台 |
| `--all` | 非交互全量下载；`--kind pdf,jpg,file,mp3,lrc`（默认 `pdf,file,mp3,lrc`） |
| `--out` `--concurrency` `--proxy` `--no-proxy` `--cookies` `--cookie` `--refresh-cookies` `--guest` `--write` `--verbose` `--limit` | 见 `--help` |

### 8.3 交互层

两层浏览器：**应用层（夹）→ 资源层（文）**，共用按键 `序号` / `1,3` / `1-3` / `a` / `c` / `d` / `n`,`p` / `u` / `q`。

### 8.4 健壮性要点（都是踩过的坑）

| 机制 | 原因 |
|---|---|
| `ask()` 监听 readline `close` 事件、按「退出」处理 | stdin 被关（Ctrl-D/管道）时 Promise 永不 resolve → 挂死 |
| 写索引前先读回现有文件做**合并**，再临时文件 + `rename` 原子替换 | 并发跑两个扫描时，后写的会拿自己启动时的快照把对方的成果整段抹掉（实测：3900 本书被并行场景扫描清空） |
| 扫描失败**不写缓存**（只有服务端明确说「不存在」才记 miss），且每号重试 3 次退避 | 否则网络抖动会被永久记成「这本书不存在」 |
| `bytes += await downloadOne(...)` 改成先 await 再累加 | `bytes += await f()` 的读发生在 await 之前，并发下会丢账（实测少报一半） |
| fetch 错误包装 `cause` + 当前代理 | undici 只给一句 `fetch failed`，无法定位 |
| 代理走「带 env 重新 exec 自己」 | `NODE_USE_ENV_PROXY`/`HTTPS_PROXY` 只在**进程启动时**被 undici 读取；脚本内写 `process.env` 无效（实测：写死端口仍直连成功） |
| 子进程传 `WANWEI_TTY_FORCE` 继承父进程 TTY 判定 | 重新 exec 后交互模式判定不能靠子进程自己猜 |

### 8.5 并发实测（走本机 7890）

| 并发 | 书号扫描 | 场景号扫描（每号 2 请求） | 下载 |
|---|---|---|---|
| 4 | ~11 个/秒 | — | — |
| 32 | ~50 个/秒 | — | — |
| 100 | ~105 个/秒（501 个 4.8 s，0 失败） | ~35 个/秒（201 个 5.7 s，0 失败） | 74 个小文件 2.5 s，0 失败 |

上限 100 是「别把本机/代理打爆」的经验值；扫描默认 8 路，下载默认 4 路。

---

## 9. 验证记录（可复现的命令与结果）

```bash
# 1) 签名算法复刻（三条抓包样本 md5 全中）
node -e "..."        # 见 §3.1 表

# 2) 游客号可读全部公开内容
GET /wechat/authorize/getTempUserByLocalCode?localCode=<32hex>     → wechatUserId
GET /appcenter/v1.0/appResource/listByApp4Wechat?appId=2159639     → errCode=0, 5 条
GET /contentcenter/v1.0/resource/getDetailById4Wechat?resourceId=147856 → errCode=0, 13 页

# 3) 93 个接口逐个探活（游客 cookie）
→ 除 70010002/20040003/20040013/100010000 四处业务性错误，其余全 errCode=0

# 4) 跨书下载（别家公众号的书）
node wanweiedu.js --book 483 --all --kind pdf   → 23 个 PDF / 9.4 MB，md5 校验通过

# 5) 断点续传
# 手工截断 .part 到 100000 B、删掉目标文件与状态 → 重跑
→ 落盘 590,253 B，md5 = 6995749a361e776273dae847cafd683e（与整下一致）

# 6) 代理生效性
node wanweiedu.js --proxy http://127.0.0.1:7999 --scene 52151
→ 连不上 …（connect ECONNREFUSED 127.0.0.1:7999） [经代理 http://127.0.0.1:7999]
# 走真 7890 下载同一 mp3 → md5 与直连一致

# 7) 全店目录
--scan-books 1-3900 --concurrency 100   → 命中 3834，不存在 66（11–13 s）
--scan-scenes 52800-53000 --concurrency 100 → 命中 201，0 失败（5.7 s）
```

### 已建成的索引现状（本机 `F:\Repositories\GitHub\luyinji-rev\.wanweiedu-index.json`）

- 书：3900 条（3834 本实书 + 66 空号）
- 场景：覆盖 30000–88987，共 48553 个；**未扫**：1–29999、50001–56799、60001–62799、70001–70799
- 用 `--books --grep 高一,必修一` 这类组合能直接筛（实测「高一+必修一/第一册/上」全店 15 本）

---

## 10. 怎么自己复现抓包/探测

1. **抓包**：Chrome 打开 `https://weixin65747.wanweiedu.com/...`（手机微信里打开更贴近），F12 → Network → 勾 `Preserve log` → 导出 HAR。
   ⚠️ 普通 HAR 导出**会剥掉 cookie 与 set-cookie**，所以别指望从 HAR 里拿登录态；要复现 POST 就右键 `Copy as cURL` 单条抓。
2. **拿 cookie**：Console 执行 `copy(document.cookie)`（`userInfo` 是 JS 可读的）；或直接不登录，用游客号。
3. **探接口**：
   ```bash
   node wanweiedu.js --api <名称> k=v ...        # 走脚本注册表
   node wanweiedu.js --api <名称> k=v --verbose  # 打出完整 URL / 响应
   ```
   未注册的接口用 `--write` 放行打点类，或临时往 `API` 表里加一行。
4. **Git Bash 坑**：以 `/` 开头的**参数**会被 MSYS 改写成 `C:/Program Files/Git/...`（探针脚本会报 `ENOTFOUND <host>c`）。加 `MSYS_NO_PATHCONV=1`，加引号无效。脚本用「接口名」而不是路径当参数，天然不受影响。

---

## 11. 未解决 / 待查

| # | 事项 | 现状 |
|---|---|---|
| 1 | VIDEO 应用的视频文件从哪来 | 已排除 H5 全部资源接口；推断在微信小程序，需小程序包才能取证 |
| 2 | 资源 id 空间能否高效检索 | 只能暴力扫（30–50 id/s）；没有「按书/按标签列资源」的接口 |
| 3 | 场景号 1–29999 未扫 | 2024 系列书的码大概率在这段，补扫 `--scan-scenes 1-29999` 即可 |
| 4 | `listQrcode4All` 对部分 2026 新书返 0 | 原因未定位（adviserId/channelId 组合穷举均 0），已用「四来源合并」兜住 |
| 5 | `scenarizedapp/scenarizedapp/getResourceDetail` 恒 502 | 后端路由疑似废弃 |
| 6 | 书上的 `graLabelId/...` 与 173 条标签表对不上 | 另一套 id 空间，未找到映射接口 |
