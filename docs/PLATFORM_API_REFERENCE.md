# SOOP / Chzzk / CI.ME 接口参考文档

本文档整理自当前项目实际调用的三大直播平台接口，涵盖鉴权凭证、请求头、关注列表、开播解析、CDN 节点重写、实时回看、弹幕/打赏协议及实时字幕接口。

---

## 1. SOOP (`sooplive.com` / `sooplive.co.kr`)

### 1.1 鉴权 Cookie 与公共请求头

- **登录判定 Cookie**：
  - `UserTicket`（URL 编码，含 `uid=`、`unick=`）
  - `AuthTicket`、`PdboxTicket`、`BbsTicket`、`PdboxBNO`、`login_cookie`
  - 昵称/ID 辅助 Cookie：`PdboxUserNick`、`PdboxUserId`
- **API 通用请求头**：
  - 关注与站台接口：`Origin: https://www.sooplive.com`、`Referer: https://www.sooplive.com/`、`Accept: application/json, text/plain, */*`
  - 播放解析与 CDN 请求：`Origin: https://play.sooplive.com`、`Referer: https://play.sooplive.com/{bjId}`
  - 注意：`player_live_api.php`、`broad_stream_assign.html` 与流媒体切片请求在海外模式下**不要**附带 `X-Forwarded-For` 等韩国 IP 伪造头，否则服务端会下发 P2P 策略并限制画质（最高锁死 540p）。仅在 `RESULT === -2`（海外版权锁）时携带韩国 IP 重试。

### 1.2 关注列表接口

#### 主列表接口（网页侧边栏格式）

- **Endpoint**: `GET https://live.sooplive.com/api/myplus/preferbjOnLnbController.php?isForce=n&szType=all`（备用 `.co.kr`）
- **Credentials**: 需要登录态 Cookie
- **响应关键字段** (`RESULT === 1`, `DATA.streamer_list[]`):
  - `user_id`: 主播 ID
  - `user_nick`: 主播昵称（可能经过 URL 编码）
  - `broad_no`: 直播编号，`'0'` 表示未开播
  - `broad_title` / `broad_title_translate`: 直播标题 / 翻译标题
  - `view_cnt`: 观看人数（可能含逗号）
  - `is_password`: `'0'` / `'1'`（该接口不返回 `subscription_only`）
  - `cate_no` / `cate_name`: 分区编号与名称
  - `profile_image` / `user_profile` / `broad_thumb`

#### Favorite 接口（含会员限定/字幕/开播时间完整字段）

- **Endpoint**: `GET https://myapi.sooplive.com/api/favorite`（备用 `myapi.sooplive.co.kr`、`myapi.afreecatv.com`）
- **响应关键字段** (`data[]` 或 `list[]`):
  - `user_id`
  - `broad_info`: **注意可能为单元素数组 `broad_info[0]` 或对象**
    - `broad_no`: 直播编号
    - `broad_title`: 直播标题
    - `broad_start`: 开播时间（KST，如 `"2026-11-22 16:44"`）
    - `total_view_cnt` / `current_sum_viewer`: 观看人数
    - `subscription_only`: `number`，`> 0` 表示会员订阅限定直播
    - `is_password`: `boolean`，`true` 表示密码房
    - `is_subtitle`: `boolean`
    - `cate_no`: 分类编号

### 1.3 频道站台信息

- **Endpoint**: `GET https://chapi.sooplive.co.kr/api/{bjId}/station`（或 `chapi.sooplive.com`）
- **Headers**: `Origin: https://ch.sooplive.co.kr`、`Referer: https://ch.sooplive.co.kr/{bjId}`
- **响应关键字段**:
  - `station.user_nick`: 主播昵称
  - `broad`: 未开播时为 `null`；开播时包含：
    - `broad_no`: 当前广播 ID
    - `broad_title`: 标题
    - `broad_start`: 开播时间
    - `subscription_only`: `> 0` 为会员限定
    - `is_password`: `boolean`，是否密码房

#### 频道主页开播状态二次校验接口（海外版权/区域受限直播）

- **Endpoint**: `GET https://api-channel.sooplive.com/v1.1/channel/{bjId}/home/section/broad`
- **Headers**: `Origin: https://www.sooplive.com`、`Referer: https://www.sooplive.com/`、`Accept: application/json, text/plain, */*`（登录态下携带 Cookie）
- **说明**: 部分海外无版权或区域受限直播（如特定动漫/赛事连看）不会在关注列表接口返回，通过该接口可确认真实开播状态。
- **响应**:
  - 未开播时：HTTP `200` 且响应体为空（0 字节）。
  - 开播中：JSON 对象，包含 `broadNo`、`broadTitle`、`broadTitleTranslate`、`broadStart`、`currentSumViewer`、`totalViewCnt`、`subscriptionOnly`、`isPassword`、`broadCateNo`、`categoryName`、`categoryTags[]`。

### 1.4 直播流三步解析流程

#### 第一步：获取房间元数据与信道参数 (`type=live`)

- **Endpoint**: `POST https://live.sooplive.co.kr/afreeca/player_live_api.php?bjid={bjId}`（备用 `.com`）
- **Content-Type**: `application/x-www-form-urlencoded`
- **Form 参数**:
  - `bid={bjId}`
  - `bno={broadNo}`（可为空）
  - `type=live`
  - `pwd={password}`（非密码房为空字符串；密码房传入用户输入密码）
  - `player_type=html5`
  - `stream_type=common`
  - `quality=original`
  - `mode=landing`
  - `from_api=0`
  - `is_revive=false`
- **响应 `CHANNEL` 关键字段**:
  - `RESULT`:
    - `1`: 正常可播（注意：对于 `BPWD: 'Y'` 的密码房，即使 `pwd` 为空，`type=live` 仍可能返回 `RESULT: 1` 及聊天室/预设元数据，但不下发 `AID`，须在第二步携带正确 `pwd` 获取播放凭证）
    - `0`: 未开播
    - `-2`: 海外地区版权限制（需附带韩国 IP 请求头及 `quality=HD`、`geo_cc=KR`、`acpt_lang=ko_KR`、`svc_lang=ko_KR` 重试）
    - `-6`: 需要登录、年龄限制或密码错误
    - `-14`: 会员订阅限定直播（`P_MIN_TIER > 0`）
  - `BNO`: 广播编号
  - `BJNICK`, `TITLE`, `BTIME` (已开播秒数)
  - `FTK`: 聊天室进房凭证（`fanTicket`）
  - `RMD`: 分流调度服务器地址（默认 `https://livestream-manager.sooplive.com`）
  - `CHDOMAIN`, `CHPT`, `CHATNO`: 弹幕 WebSocket 域名、端口与聊天室编号
  - `BPWD`: `'Y'` 表示房间设有密码
  - `P_MIN_TIER`: 最低订阅等级限制
  - `S1440P` (`1`), `RESOLUTION` (`"2560x1440"`), `VIEWPRESET[]`: 清晰度档位配置（1440p 时含 `original` 1440p 与 `hd8k` 1080p）
  - `IS_SUBTITLE`, `SUBTITLE_FLAG`: 官方字幕可用标志
  - `CATE` / `CATE_NO`, `CATE_NAME`

#### 第二步：获取播放鉴权 Token (`AID`)

同时或回退请求以下两路凭证，取 `webAid || ccAuth`（以获得 1080p/1440p 完整权限）：

1. **Web AID**: `POST https://live.sooplive.co.kr/afreeca/player_live_api.php?bjid={bjId}`
   - 参数同第一步（携带相同 `pwd`），仅将 `type` 改为 `aid`；成功时返回 `RESULT === 1` 与 `CHANNEL.AID`。若密码房未传或传错 `pwd`，该接口返回 `RESULT: 0`（无 `AID`）或 `-6`。
2. **移动端 / Chromecast Auth Key（备用/高画质兜底）**: `POST https://api.m.sooplive.com/broad/a/watch`（备用 `.co.kr`）
   - Headers: `User-Agent: Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15`
   - Form 参数: `broad_no={bno}&bj_id={bjId}&type=aid&stream_type=common&quality=original`（密码房可附加 `broad_pwd={password}&pwd={password}`）
   - 读取 `data.chromecast_authentication_key || data.hls_authentication_key`。

#### 第三步：调度分流节点获取 HLS 地址

- **Endpoint**: `GET {RMD}/broad_stream_assign.html`
- **Query 参数**:
  - `return_type`: `gcp_cdn`（海外首选，Global CDN）或 `lg_cdn_pc_web`（韩国节点）
  - `use_cors=true`
  - `broad_key`: `{bno}-common-master-hls`（多码率聚合列表）或单流 `{bno}-common-original-hls` / `{bno}-common-hd8k-hls` / `{bno}-common-hd4k-hls` / `{bno}-common-hd-hls` / `{bno}-common-sd-hls`
  - `player_mode=landing`
- **最终播放地址**: `${view_url}?aid=${aid}`

### 1.5 CDN 节点 Host 重写

| 名称 | Host |
| --- | --- |
| Global 1 | `live-global-cdn-v02.sooplive.com` |
| Global KR | `live-global-cdn-v02.sooplive.co.kr` |
| 韩国本地 | `live-pcweb-kr-cdn-z02.sooplive.com` |

### 1.6 实时回看 (Catch 归档伪时光机)

- **Endpoint**: `POST https://stbbs.sooplive.com/api/video/get_clip_video_info.php`（备用 `.co.kr`）
- **Credentials**: 需要登录态 Cookie
- **Headers**:
  - `Origin: https://stbbs.sooplive.com`
  - `Referer: https://stbbs.sooplive.com/vodclip/index.php/?bj_id={bjId}&broad_no={bno}&type=catch&system=html5&second=0&midroll=0`
  - `x-requested-with: XMLHttpRequest`
- **Form 参数**:
  - `broad_no={bno}&bj_id={bjId}&nCheck=CHK&szMediaFile=&idx=-1&nTotalDuration=0&file_order=-1`
- **响应关键字段**: `url` (HLS 地址)、`media_manifest_path`、`nTotalDuration` (总时长秒数)。

### 1.7 弹幕、打赏与实时 AI 字幕 WebSocket 协议

- **连接地址**: `wss://{CHDOMAIN.toLowerCase()}:{parseInt(CHPT, 10) + 1}/Websocket/{encodeURIComponent(bjId)}`
- **WebSocket Subprotocol**: `'chat'`
- **分隔符**: `SEPARATOR = '\x0c'` (`0x0C`)
- **帧头结构**:
  - 客户端发送前缀: `'\x1d\t'`；服务端下发前缀: `'\x1b\t'` 或 `'\x1d\t'`
  - 报文格式: `{STARTER}{4位opcode}{6位UTF-8负载字节长度(左侧补0)}00{36位UUID}{payload}`
  - 解析规则: `opcode = text.slice(2, 6)`；若 `text.length >= 50 && !text.slice(14, 50).includes('\x0c')`，则 `14..50` 为 36 位会话 UUID，负载从偏移 `50` 开始；否则负载从偏移 `14` 开始（禁止对负载再切片 36 字符，否则会误切入评论后的字段）。

#### 握手与心跳顺序

1. **连接握手 (`0001`)**:
   - 客户端发送: `opcode = '0001'`, `payload = '\x0c\x0c\x0c0\x0c'`, 初始 UUID 为 `'00000000-0000-0000-0000-000000000000'`。
   - 收到服务端 `0001` 回包后，保存 `text.slice(14, 50)` 作为后续请求的会话 `UUID`。
2. **加入聊天室 (`0002`)**:
   - 普通房间客户端发送: `opcode = '0002'`, `payload = '\x0c{CHATNO}\x0c\x0c0\x0c\x0c\x0c'`。
   - 密码房客户端发送: `opcode = '0002'`, `payload = '\x0c{CHATNO}\x0c{FTK}\x0c0\x0c\x0clog\x11\x12pwd\x11{password}\x12pver\x112\x12\x0c'`（其中 `\x11` 为 `DC1`、`\x12` 为 `DC2`，用于携带 `FTK` 与房间密码 `pwd`）。
3. **心跳 (`0000`)**:
   - 每 30 秒发送 `opcode = '0000'`, `payload = '\x0c'`。

#### 下行事件 Opcode 解析（负载按 `\x0c` 分割，若首元素为空则 `slice(1)`）

| Opcode | 含义 | 关键字段索引 (`parts[]`) |
| --- | --- | --- |
| `0005` | 普通聊天弹幕 | `parts[0]` 文本、`parts[1]` 发送者 ID、`parts[5]` 昵称、`parts[6]` `flag1\|flag2`（`flag2` 位 `(1<<18)\|(1<<19)\|(1<<20)` 为 Tier 1~3 订阅者）、`parts[7]` 订阅月数、`parts[10]` 累计订阅月数 |
| `0109` | 房间自定义贴纸 (`SVC_OGQ_EMOTICON`) | `parts[1]` 附带文字、`parts[2]` `ogqId`、`parts[3]` `ogqNumber`、`parts[5]` `senderId`、`parts[6]` 昵称、`parts[7]` 权限位、`parts[11]` 扩展名（默认 `png`）、`parts[12]`/`parts[15]` 订阅月数 |
| `0018` | 星球气球打赏 (`SVC_SENDBALLOON`) | `parts[0]` 主播 ID、`parts[1]` 发送者 ID、`parts[2]` 昵称、`parts[3]` 气球数量、`parts[7]` 特殊气球 `fileName`（非文本留言）、`parts[8]` 默认气球标志 (`1` 为普通)、`parts[12]` 发送者语言 (`senderLanguage`)、`parts[13]` `urlModify` 版本参数 |
| `0033` | 广告气球 / 中继打赏 (`SVC_SENDBALLOONSUB`) | `parts[1]` 主播 ID、`parts[3]` 发送者 ID、`parts[4]` 昵称、`parts[5]` 数量、`parts[8]` `fileName`、`parts[9]` 默认标志、`parts[13]` `senderLanguage`、`parts[14]` `urlModify` |
| `0087` | Adcon 广告气球 (`SVC_ADCON_EFFECT`) | `parts[2]` `userID`、`parts[3]` 昵称、`parts[4]` 留言文本 (`parts[5]` `message2`、`parts[6]` `title`)、`parts[7]` `urlImg`（直播带货）、`parts[8]` `urlDefault`（实时广告气球主图，需 `pc_` -> `mobile_`；含 `pc_0` 时回退 `adballoon_default.svg`）、`parts[9]` 数量、`parts[16]` `senderLanguage`、`parts[17]` `urlModify` |
| `0105` | 视频气球打赏 (`SVC_VIDEOBALLOON`) | `parts[1]` 主播 ID、`parts[2]` 发送者 ID、`parts[3]` 昵称、`parts[4]` 数量、`parts[12]` `fileName`、`parts[13]` 默认标志 |
| `0121` | 对战 / 挑战任务赞助 (`SVC_MISSION`) | `parts[0]` 为 JSON：`type` (`GIFT` / `CHALLENGE_GIFT`)、`user_id`、`user_nick`、`gift_count`、`image`、`title`（任务文本） |
| `0091` / `0093` | 会员订阅通知 (`SVC_FOLLOW_ITEM` / `SVC_FOLLOW_ITEM_EFFECT`) | `parts[1]` 订阅者 ID、`parts[2]` 昵称、`parts[3]` 订阅月数 |
| `0108` | 赠送订阅通知 (`SVC_SENDSUBSCRIPTION`) | `parts[1]` 赠送者 ID、`parts[2]` 昵称 |
| `0136` / `0122` / `0139` | 实时 AI 字幕推送 (`SVC_GLOBAL_SUBTITLE`) | 过滤空串后 `cleanParts`: `[chno, bjId, lang, subtitleText, timestamp, ...]`；`lang` 对应语言编号或代码 |

> **SOOP 打赏附带留言机制说明**：官方网页端在发送星球气球（`POST /api/item/starballoon.php?szWork=sendItem`）成功后，由发送者客户端在回调（`closeStarBalloon` / `continueStarBalloon`）内将 `#auqa_voice_textarea` 文本通过普通聊天 `sendChat`（`0005` / `SVC_CHATMESG`）紧随其后发出，`0018` / `0033` 报文自身不承载文本留言。因此需按同 `sender_id`（去除 `(2)` 等重连后缀）在短时间窗口（如 8 秒内）将随后的 `0005` 文本关联回对应气球打赏事件。

#### 实时字幕订阅信令 (`0137` / `SVC_USER_LANG_SET`)

- 客户端在 `0002` 进房成功后发送 `opcode = '0137'`, `payload = '\x0c{langNum}\x0c'`。
- 关闭字幕发送 `langNum = -1`。
- 双语同时订阅时需建立第二个相同 WS 连接分别发送主语言与副语言的 `0137` 指令。

| `langNum` | `soopCode` | 语言 |
| --- | --- | --- |
| `0` | `ko_KR` | 한국어 |
| `1` | `en_US` | English |
| `2` | `zh_CN` | 中文 简体 |
| `3` | `zh_TW` | 中文 繁體 |
| `4` | `th_TH` | ไทย |
| `5` | `ja_JP` | 日本語 |
| `6` | `vi_VN` | Tiếng Việt |
| `7` | `id_ID` | Bahasa Indonesia |

### 1.8 官方字幕 HTTP 轮询备用接口

- **Endpoint**: `GET https://translate-api.sooplive.com/subtitle/live/{bno}?lang={soopCode}`
- **Headers**: `Origin: https://play.sooplive.com`
- **响应**: `{ list: [{ time, msg }, ...] }`

### 1.9 静态资源与字典接口

- **默认表情清单**: `GET https://res.sooplive.com/manifests/chat/emoticons.json`
  - 图片基址: `https://res.sooplive.com/images/chat/emoticon/big/{fileName}`
- **主播签名表情**: `POST https://live.sooplive.com/api/signature_emoticon_api.php`
  - Body: `work=list&v=tier&szBjId={bjId}`
  - 拼接路径: `(data.img_path || 'https://static.file.sooplive.com/signature_emoticon/' + bjId + '/') + (pc_img || mobile_img)`
- **主播特殊气球图片配置**: `GET https://live.sooplive.com/api/get_balloon_storytelling_info.php?szBjId={bjId}`
  - `mainBalloons.list[]` 仅展示最多 6 枚主打计数，实际所有定制气球（包括超出这 6 枚的签名计数）以 `0018`/`0033` 下发的 `fileName` 为准：`categoryBalloons.list[].list[]` 为平台通用/分区计数预设，不应覆盖同数量的主播签名气球。
  - 按官方 `LiveView.js` 规则解析 URL：
    - 签名气球（`fileName` 含主播 `bjId`）：`https://static.file.sooplive.com/starballoon/story_m/{fileName}.png`（不追加 `_en` 后缀）
    - 活动气球（`fileName` 含 `evt`）：`https://static.file.sooplive.com/starballoon/story_m/{fileName}[_cn|_tw|_{lang}].png`
    - 通用/分区计数气球（如 `100` 或 `1_00040019`）：`https://res.sooplive.com/new_player/items/m_balloon_{fileName}[_en].png`（当 `senderLanguage !== 'ko_KR'` 时追加 `_en`）
- **OGQ 贴纸地址**: `https://ogq-sticker-global-cdn-z01.sooplive.com/sticker/{ogqId}/{ogqNumber}.{ext}`（备用域名 `afreecatv.com`）
- **用户头像**: `https://profile.img.sooplive.com/LOGO/{userId.slice(0,2).toLowerCase()}/{userId}/{userId}.jpg`
- **直播封面截图**: `https://liveimg.sooplive.com/m/{bno}`
- **官方中文分区字典**: `GET https://live.sooplive.com/script/locale/zh_CN/broad_category.js`（返回 `var szBroadCategory = {...};`）

---

## 2. Chzzk (`chzzk.naver.com`)

### 2.1 鉴权 Cookie 与公共请求头

- **登录判定 Cookie**: `NID_AUT`、`NID_SES`（浏览器访问令牌 `ba.uuid` 可选作 `deviceid`）
- **API 通用请求头**:
  - `Origin: https://chzzk.naver.com`
  - `Referer: https://chzzk.naver.com/`
  - `front-client-platform-type: PC`
  - `front-client-product-type: web`
  - `deviceid: {ba.uuid}`（可选）
  - `Accept: application/json`

### 2.2 账号状态与关注列表

#### 获取登录用户状态

- **Endpoint**: `GET https://comm-api.game.naver.com/nng_main/v1/user/getUserStatus`
- **Credentials**: 需要登录态 Cookie
- **响应关键字段**: `code` (`200`)、`content.loggedIn` (`boolean`)、`content.nickname`

#### 获取关注列表

- **Endpoint**: `GET https://api.chzzk.naver.com/service/v1/channels/followings?size=100&sortType=FOLLOW`
- **Credentials**: 需要登录态 Cookie
- **响应关键字段** (`content.followingList[]`):
  - `channel`: `channelId`, `channelName`, `channelImageUrl`, `openLive`
  - `streamer.openLive`: `boolean`
  - `liveInfo`: `liveTitle`, `concurrentUserCount`, `chatChannelId`, `liveImageUrl`（将 `{type}` 替换为 `'720'`）, `openDate` / `liveOpenDate`, `timeMachine`

### 2.3 直播流详情与地址解析

- **Endpoint**: `GET https://api.chzzk.naver.com/service/v2/channels/{channelId}/live-detail`
- **响应关键字段** (`content`):
  - `status`: `'OPEN'` 表示正在直播
  - `chatChannelId`: 聊天室 ID
  - `liveTitle`, `concurrentUserCount`, `liveCategoryValue`, `openDate` / `liveOpenDate`, `liveImageUrl`
  - `channel`: `channelName`, `channelImageUrl`
  - `timeMachine`: `boolean`
  - `livePlaybackJson`: **JSON 字符串或对象**，结构为：
    - `live.timeMachine`: `boolean`
    - `live.start` / `live.open`: 开播时间
    - `media[]`: 播放流数组，`mediaId` 为 `'LLHLS'`（低延迟优先）或 `'HLS'`，播放 URL 位于 `media[].path`

> 注：Chzzk 不提供官方实时字幕流。

### 2.4 CDN 节点 Host 重写

将 `media[].path` 的 hostname 替换为以下节点之一：

| 名称 | Host |
| --- | --- |
| Akamai | `livecloud.akamaized.net` |
| LiveCloud | `livecloud.pstatic.net` |
| Naver Edge | `gcdn.navercdn.com` |

### 2.5 时光机实时回看 (Time Machine)

- **Endpoint**: `GET https://api.chzzk.naver.com/service/v1.1/channels/{channelId}/clip-time-machine-info`
- **Credentials**: 需 Naver 登录 Cookie 及 `deviceid` 请求头（未登录返回 `401`）
- **响应关键字段** (`code === 200`, `content`):
  - `timeMachineDurationMs`: 回看窗口长度（毫秒）
  - `liveOpenDate`: 开播时间
  - `timeMachinePlayback`: JSON 字符串或对象，优先取 `media[]` 中 `mediaId === 'HLS'` 的 `path`（完整滑动窗口），次选 `'LLHLS'`

### 2.6 弹幕与打赏/订阅 WebSocket 协议

#### 第一步：获取聊天 Access Token

- **Endpoint**: `GET https://comm-api.game.naver.com/nng_main/v1/chats/access-token?channelId={chatChannelId}&chatType=STREAMING`
- **响应**: `content.accessToken`

#### 第二步：WebSocket 连接与 JSON 协议

- **连接地址**: `wss://kr-ss1.chat.naver.com/chat`
- **握手报文 (Client -> Server)**:
```json
{
  "ver": "3",
  "cmd": 100,
  "svcid": "game",
  "cid": "{chatChannelId}",
  "bdy": {
    "uid": null,
    "devType": 2001,
    "accTkn": "{accessToken}",
    "auth": "READ"
  },
  "tid": 1
}
```
- **心跳报文 (每 20 秒)**: `{"ver":"3","cmd":0}`

#### 下行消息类型 (`cmd`)

1. **`cmd === 93101`（普通聊天消息）**:
   - 遍历 `bdy[]`，每项含：
     - `msg`: 文本（表情占位符格式为 `{:emoticon_id:}`）
     - `profile`: JSON 字符串或对象（`nickname`, `profileImageUrl`, `userRoleCode`, `streamingProperty.subscription`, `activityBadges[]`, `viewerBadges[]`）
     - `emojis` / `extras.emojis`: 表情 ID 到图片 URL 映射字典；未命中时默认兜底 `https://ssl.pstatic.net/static/nng/glive/icon/{code}.gif`
2. **`cmd === 93102`（打赏 / 订阅事件）**:
   - 遍历 `bdy[]`，解析 `msgTypeCode = item.msgTypeCode || item.messageTypeCode` 及 `extras`：
     - `msgTypeCode === 11`: 订阅事件（`extras.month`, `extras.tierName`）
     - `msgTypeCode === 12`: 赠送订阅事件（`extras.quantity`）
     - `msgTypeCode === 10`: 치즈 打赏（`extras.payAmount`, `extras.donationType`, `extras.continuousDonationDays`, `extras.donationId`, `item.msg`）
       - `extras.donationType` 取值：`CHAT`（聊天打赏）、`VIDEO`（视频打赏）、`MISSION`（任务打赏）、`MISSION_PARTICIPATION`（任务参与打赏）、`PARTY`（派对打赏）
     - `msgTypeCode === 30`: 任务打赏（`extras.payAmount`, `item.msg`）
   - 匿名判定：`item.uid === 'anonymous' || extras.isAnonymous`
   - **金额隐藏机制（`payAmount === 0`）**：当主播在 Chzzk Studio 关闭聊天打赏金额显示（`치지직 스튜디오 > 수익 관리 > 수익 창출 > 채팅 후원 > 후원 금액 표시 여부 OFF`）时，Chzzk 服务端会在 `93102` / `15101` 的 `extras` 中统一下发 `"payAmount": 0`；前端不应显示 `0 치즈`，而应依据 `extras.donationType`（及连续打赏天数 `extras.continuousDonationDays`）展示对应打赏类型标签。

---

## 3. CI.ME (`ci.me`)

### 3.1 鉴权 Cookie 与公共请求头

- **Credentials**: 需要浏览器站点 Cookie（`credentials: 'include'`）
- **API 通用请求头**:
  - `Origin: https://ci.me`
  - `Referer: https://ci.me/`
  - `Accept: application/json, text/plain, */*`

### 3.2 账号状态与关注列表

#### 登录用户检测

- **主接口**: `GET https://ci.me/api/app/user`
  - 提取 `data.channel.name || data.nickname || data.name || data.channel.slug`
- **备用接口**: `GET https://ci.me/api/app/user/my-channel`
  - 提取 `data.name || data.slug`

#### 关注频道列表（三接口组合兼容）

1. **分页关注列表**: `GET https://ci.me/api/app/channels/following?limit=32&order=LIVE&page={page}`
   - 数据数组位置: `data.followings || data.following || data.channels || data.items`
   - 分页判断: `data.pagination.hasNext ?? data.pagination.hasMore`
2. **仅正在直播的关注**: `GET https://ci.me/api/app/channels/following-lives?limit=32`
   - 数据数组位置: `data.lives || data.followings || data.items`
3. **侧边栏关注补充**: `GET https://ci.me/api/app/channels/recommended?categoryLimit=5`
   - 关注字段: `data.following[]`（`recent` / `popular` 为全站推荐）

#### 频道条目字段映射 (`channel` + `live`)

- `channel.slug`: 频道唯一标识
- `channel.name`, `channel.imageUrl`, `channel.isLive`
- `channel.canLiveCaption`: `boolean`，频道是否具备实时字幕功能
- `live.state`: `'ACTIVE'` 表示正在直播
- `live.title`, `live.curViewerCnt`, `live.openedAt`, `live.imageUrl`, `live.category.name`
- `live.viewAccess`: 访问限制对象（如 `{ type: 'SUBSCRIBER_ONLY', minTier: 1 }`）

### 3.3 直播流解析与字幕支持检测

#### 获取直播详情与流地址

- **Endpoint**: `GET https://ci.me/api/app/channels/{slug}/live`
- **Headers**: `Origin: https://ci.me`, `Referer: https://ci.me/`, `Accept: application/json`（携带 CI.ME 登录 Cookie 时会校验 4K UHD 权限）
- **响应关键字段** (`code === 200`, `data`):
  - `state`: `'ACTIVE'` 为开播中，`'INACTIVE'` 为未开播
  - `channel.id`: 数字/字符串型频道内部 ID（如 `"1007064"`，申请 4K 签名 Cookie 必填）
  - `playback.url`: Amazon IVS HLS 标准播放地址（最高 `1080p60`）
  - `playback.urlUhd`: 独立的 4K UHD HLS 播放地址（仅当 `uhdActive === true` 且 `canWatchUhd === true` 时非空，否则为 `null`）
  - `playback.uhdActive`: `boolean`，当前主播是否开启 4K 推流
  - `playback.canWatchUhd`: `boolean`，当前请求账号是否具备 4K 观看权限（未登录通常为 `false`）
  - `playback.uhdFps`: `number | null`，4K 流帧率（如 `60`）
  - `channel.canLiveCaption`: `boolean`
  - `viewAccess`: 访问控制对象（`null` 表示公开）
  - `openedAt`, `title`, `curViewerCnt`, `category.name`, `imageUrl`

#### 申请与续期 4K UHD 签名 Cookie

- **Endpoint**: `POST https://ci.me/api/app/streams/sign-cookie`
- **Headers**: `Content-Type: application/json`, `Origin: https://ci.me`, `Referer: https://ci.me/`, `Accept: application/json`
- **Credentials**: 必须携带 CI.ME 登录 Cookie（`credentials: 'include'`）
- **Request Body**:
  ```json
  {
    "type": "UHD",
    "channelId": "1007064"
  }
  ```
- **响应** (`code === 200`, `data`):
  - `cookiePath`: CloudFront 签名 Cookie 作用域路径
  - `expiresAt`: ISO 8601 过期时间戳
  - `refreshAfterSec`: 建议提前续期秒数（在 `Date.parse(expiresAt) - refreshAfterSec * 1000` 前再次 POST 续期）
  - 响应头同时下发 `.ci.me` 域的 `Set-Cookie`（`CloudFront-Policy`、`CloudFront-Signature`、`CloudFront-Key-Pair-Id`）。
- **播放凭证与扩展 CORS 要求**:
  - 使用 `hls.js` 拉取 `playback.urlUhd` 的 `.m3u8` 与分片时，**必须设置** `xhr.withCredentials = true` 以携带上述 CloudFront 签名 Cookie。
  - 浏览器扩展环境下，`withCredentials = true` 禁止响应头使用 `Access-Control-Allow-Origin: *`，必须返回精确的扩展 Origin 并附加 `Access-Control-Allow-Credentials: true`（同时不得覆盖 `Cookie` 请求头以免丢失路径限定的 CloudFront Cookie）。

#### 查询直播模式与字幕实时状态

- **Endpoint**: `GET https://ci.me/api/app/channels/{slug}/live-mode`
- **Headers**: `Origin: https://ci.me`, `Referer: https://ci.me/`
- **响应**: `{"code": 200, "data": {"canLiveCaption": boolean, "captionAvailable": boolean}}`
- 说明：`canLiveCaption` 表示频道权限，`captionAvailable` 表示当前场次是否实际启用并正在产出字幕。

### 3.4 CDN 节点 Host 重写

- 当 CDN 选择 `cloudfront` 时，将 Amazon IVS URL 中的 hostname `playback.live-video.net` 替换为 `j.cloudfront.hls.live-video.net`。

### 3.5 实时多语种字幕轮询接口

- **Endpoint**: `GET https://ci.me/api/app/live-captions/{slug}`
- **Headers**: `Origin: https://ci.me`, `Referer: https://ci.me/@{slug}`
- **推荐轮询间隔**: `1000ms`
- **响应结构**:
  - **无字幕或直播未开启字幕**: HTTP `200`，JSON Body 为 `{"code": 400, "data": null}`（或 HTTP `404`）。
  - **正常产出字幕**: HTTP `200`, `code === 200`, `data`:
    - `speakerCount`: 当前房间发言人数
    - `isGroupRoom`: 是否多人联播字幕房
    - `items[]`:
      - `seq`: 递增序号（用于增量去重）
      - `startedAt` / `endedAt`: 时间戳
      - `speaker.name` / `speaker.channelId` / `speaker.imageUrl`: 说话人信息
      - `captions`: 多语言对象（如 `ko`、`zh-CN`、`en`、`ja` 等）或字符串
      - `text`: 原文兜底字段
