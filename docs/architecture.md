# 架构与目录

```text
server.js          启动入口、HTTP 路由、静态文件、内存房间列表
src/
  room.js          单房间状态、权限检查、计时、对局和 SSE 视图
  rules.js         文字归一化、禁止带词和限制卡
  stats.js         统计事件、读写本地统计文件
  stats-page.js    把统计快照和活跃房间渲染成 HTML
public/           浏览器界面
data/             可热加载的主题题库，以及本机生成的统计
test/             文字规则测试与 HTTP / SSE 集成测试
docs/             玩法、架构和历史设计
```

## 一次游戏请求怎么走

1. 浏览器通过 HTTP 建房、加入或提交操作。`server.js` 校验房间码并把对局操作交给对应的 `src/room.js` 实例。
2. 每个房间维护自己的玩家、游戏阶段和计时器。房间通过 SSE 广播状态，浏览器用 `public/app.js` 渲染。
3. 房间可以在结束后继续使用。房主在大厅清场时，或所有玩家离线且超过宽限期时，服务器销毁房间并释放房间码。重启会清空内存房间。
4. 统计开启时，服务端记录建房、加入、旁观和开局、结算事件。`/stats` 的访问判断在 HTTP 层，`src/stats-page.js` 只负责渲染。本机文件 `data/stats.json` 不进 Git。

## 改代码时保留的行为

- 房间的状态、计时器和 SSE 客户端都属于该房间。销毁房间时，要停止计时并通知客户端。
- 传声筒的当棒描述在揭晓前只发给当前玩家，开启历史功能时按玩家的棒次提供回看。默契挑战未揭晓的词只发给提交者。匿名投票明细也只按本人视角返回。
- 人数限制在加入和开局时都要检查。传声筒需要 3–8 人，默契挑战需要 2–5 人，切换玩法时同样检查上限。
- 题库 `data/themes.json` 在默契挑战开局时读取。更新后下一局生效。读不到有效题库时使用内置主题。
- 前端接收 SSE 后可能重绘。重绘要保留输入草稿，并在断线重连后恢复当前身份。玩家输入进入 HTML 模板前应转义。
- 统计文件包含玩家昵称。部署与数据边界见[项目首页](../README.md#部署与数据)。

## 修改从哪里入手

| 要改的内容 | 先看哪里 |
| --- | --- |
| 描述能否通过限制卡、两个词是否算一样 | `src/rules.js` 和 `test/rules.test.js` |
| 建房失败、房间回收 | `server.js` 的房间管理，以及 `src/room.js` 的生命周期 |
| 旁观者看到什么、玩法阶段如何推进 | `src/room.js` 的 `viewFor()` 和相应操作处理，再检查 `public/app.js` |
| 统计写入或统计页时的显示 | `src/stats.js` 或 `src/stats-page.js` |
| 改完如何验收 | [开发与发布指南](../CONTRIBUTING.md) |

## 实现细节

### 房间管理(server.js)

单进程、多房间、纯内存。`rooms` 是 `房间码 -> room 实例` 的 Map;服务器重启清空所有房间。

- `POST /api/room/create` `{ code, name }`:校验 6 位数字、房间码唯一、50 间上限,创建 `src/room.js` 实例并加入房主。
- `POST /api/room/join` `{ code, name }`:房间不存在 → 404;大厅 → 加玩家;非大厅 → 返回 `{ spectator: true }`。
- 其余 `/api/*` 通过 `data.pid` 找到房间,再调用 `room.handleAction(path, data, res)`;找不到房间返回 403。
- `GET /events?pid=&room=`:优先用 pid 找房间;没有 pid 时用房间码连接旁观。找不到房间时发送一次 `{ noRoom: true }` 并结束 SSE。
- `deleteRoom(room)` 从 Map 删除并调用 `room.destroy()`;房间销毁时向所有 SSE 客户端发送 `noRoom`。

### 本地统计(src/stats.js + /stats)

- `src/stats.js` 把统计写到 `data/stats.json`(可用 `STATS_FILE` 覆盖,测试用临时文件),原子写入;重启后自动加载。
- 记录:`roomsCreated`、`playerJoins`、`spectatorJoins`、`gamesStarted` / `gamesFinished`、`players[name]`(joins / spectators / firstSeen / lastSeen)、最近 200 条 `events`。
- `server.js` 在创建房间/加入玩家/旁观时调用 `stats.roomCreated` / `playerJoined` / `spectatorJoined`;`src/room.js` 通过 `onGameStart` / `onGameEnd` 回调记录开局/结束。
- `GET /stats` 由 HTTP 层检查统计开关及连接来源，`src/stats-page.js` 渲染页面。反向代理部署应按 README 关闭统计。
- `STATS_ENABLED=0` 关闭记录和统计页。经过本机反代时回环地址检查无法区分远程客户端，远程分享前关闭统计。
- `data/stats.json` 包含玩家名字,已加入 `.gitignore`,不要提交;删文件即可清零。统计从功能启用后开始记录,无法补录历史。

### 单房引擎(src/room.js)

`createRoom(code, { onDelete })` 返回 `{ code, game, addPlayer, hasPlayer, handleEvents, handleAction, destroy, viewFor, clients }`。

- 每个房间有自己的 `game`、`clients`(res → `{ pid }`,pid 为空表示旁观)、`turnTimer`、`matchTimer`、`pendingRemoval`、`abandonTimer` 和 `destroyed`。
- 房间内所有对局函数都操作本房间的 `game`;不要把状态重新放回模块级全局变量。
- `addPlayer(name)` 负责生成 pid,并在没有房主时把第一个玩家设为房主。
- `onDelete` 由 server.js 传入;`requestDelete()` 只回调,不直接删 Map。
- `checkEmpty()`:玩家数为 0 时请求删除。`checkAbandoned()`:没有在线玩家时启动一个宽限期计时,到期仍无在线玩家则请求删除,避免全掉线的游戏房永久占用房间码。
- `destroy()` 清空所有计时器、通知客户端 `noRoom`、关闭本地 SSE 客户端;之后 `destroyed` 为真,定时器回调都要先检查它。
- `viewFor(pid)` 包含 `roomCode` 和 `spectator`;玩家视图和旁观视图共用,但敏感字段按身份裁剪。

### 状态与阶段

每个房间独立经历:

```
传声筒:  lobby → playing → vote → (molevote) → result → lobby
默契挑战:lobby → match(input ⇄ reveal) → matchresult → lobby
```

- `game.mode` 是 `chain` / `match`;创建后默认 `chain`,房主在大厅通过 `/api/mode` 切换。已有超过 5 人时不能切到默契挑战。
- `game.order`、`game.step`、`game.options`、`game.hostId` 都是房间内的状态。
- `game.options.theme`(默认 `true`)决定默契挑战是否指定主题;关闭时 `game.match.theme = ''`。
- 主题题库在 `data/themes.json`;`loadMatchThemes()` 每局开局读取,改文件后下一局生效,无需重启。文件缺失/损坏时回退到 `DEFAULT_MATCH_THEMES`。
- `game.match` 保存默契挑战的 `theme`、`round`、`stage`、`submissions`、`sources`、`history`、`result`。
- 默契挑战判同:所有非离线参与者都有非空词,`normalize()` 后完全相等,至少 2 名参与者;允许重复自己上一轮的词。
- 一局只结算一次;称号按 `history.length`。房主可随时 `/api/match-end` 收场,当前未揭晓的一轮不计入。

### 回合计时与在线状态

- 传声筒用房间自己的 `turnTimer`;`startTurnTimer()` 设置 `game.deadline`,`autoSubmitTurn()` 超时推进。
- 默契挑战用房间自己的 `matchTimer`;`scheduleMatchTimer()` 覆盖输入/揭晓两个阶段,`clearMatchTimer()` 在结束、重开、销毁时调用。
- 在线状态由本房间的 SSE 客户端统计(`isOnline(pid)`);`onlinePlayers()` 只统计本房间玩家。
- 断线后 `DISCONNECT_GRACE_MS`(默认 5 分钟)内重连会取消移除;`scheduleRemoval()` 带睡眠保护,定时器明显延迟时重新计时。
- 大厅里离线玩家超时会被移出并顺延房主;游戏中保留席位,传声筒靠 60 秒超时推进,默契挑战本轮弃权。
- 房主可在大厅 `/api/kick-offline` 手动移出离线玩家;没有玩家在线时 `checkAbandoned()` 也会回收房间。
- 前端断线显示 `.conn-banner`;名字存 `tt_name`,房间码存 `tt_room`,旁观标记存 `tt_spectator`。

### 视图与隐私

`viewFor(pid)` 是全项目最重要的不变量:

- `me` 标记当前视图所属玩家。卧底只通过 `isMole` 返回给本人,公开 `mole` 只在 result 阶段出现。
- 传声筒 playing 阶段只有当前玩家拿到 `turn`(上一棒描述、限制卡);旁观者不拿描述,只拿 `currentPlayer` / `step` / `turnTimeLeft` 等公开进度。
- vote / molevote / result 的完整链路对玩家和旁观者都公开(这是揭晓阶段);投票明细 `myVote` / `myMoleVote` 只给本人,旁观者为 null。
- 默契挑战 input 阶段只有本人拿 `match.myWord`;别人的词只以 `players[].submitted` 存在。完整 `match.history` 只包含已揭晓轮次;旁观者拿到主题、轮次、已提交计数和历史,但拿不到本轮未揭晓的词。
- matchresult / result 的公开结果可以发给旁观者;结果页对旁观者隐藏「再来一局」。
- 房间之间绝不共享 `game`、`clients`、计时器或投票数据;所有广播只发给本房间客户端。

### 服务端接口

- 建房/加入:`/api/room/create`、`/api/room/join`。
- 房间内:`start` / `options` / `mode`;`submit` / `guess`;`match-submit` / `match-end`;`vote` / `finish-vote` / `mole-vote` / `finish-mole-vote`;`again` / `reset` / `kick-offline`。
- `again` 保留房间和房间码;`reset` 删除整个房间(房主清空牌桌)。
- `POST /api/options` 做部分合并,默契挑战只传 `theme` 时不会清掉传声筒选项。

### 前端

- 未进房间时渲染 `entryView()`:创建/加入两个页签,房间码 6 位数字 + 名字。创建成功/加入成功后才建立 SSE;旁观用房间码连接(没有 pid)。
- 大厅显示房间码;房主用 `.mode-card` 切换游戏,其他玩法开关按模式显示。
- 收到 `{ noRoom: true }` 时 `resetToEntry()`:清空 pid/房间码/旁观标记,关闭 SSE,回到入口页。
- 旁观视图:
  - 大厅:`spectatorLobbyView()`,可点「加入这一桌」转为玩家。
  - 传声筒 playing:`spectatorChainPlayingView()` 只显示进度;vote/molevote/result 用公开链路和结果。
  - 默契挑战:input 显示主题/提交计数/上一轮;reveal 显示本轮词;matchresult 显示公开结果。
  - 旁观者的结果页不显示「再来一局」。
- `renderKey()` 包含 `roomCode`、`spectator`、`phase`、`mode`、`entryTab` 等;倒计时剩余时间绝不能进 key。玩家输入期间别人的在线/提交状态由 `syncMatchLive()` 轻量更新。
- `render()` 重建前用 `captureInputDrafts()` / `restoreInputDrafts()` 保存输入;入口页的 `entryCode` / `entryName` 的草稿优先于默认回填的名字。
- 身份存 `tt_pid`,房间码存 `tt_room`,旁观标记存 `tt_spectator`,名字存 `tt_name`;刷新后按这些恢复连接。
- 所有玩家/旁观者输入在插入模板前必须经过 `esc()`。
- 样式在 `public/style.css`,复古档案纸 + 朱红印章,颜色和字体集中在 `:root` 变量;移动优先。
