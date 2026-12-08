# dsh-session-delete

给 DeepSeek Harness 的 Web / Desktop 侧栏会话行加一个真正可用的「删除对话」：
在会话行的 **「...」**（ellipsis）菜单里点「删除对话」，确认后删除会话本身
**以及这个对话对应的记忆**。

## 入口长什么样

1. 侧栏某个会话行悬停 → 点右侧「...」；
2. 菜单里出现「删除对话」（在「归档」「复制会话 ID」之后）；
3. 弹窗确认：`将永久删除「标题」的聊天记录、会话文件，以及该对话写入的记忆条目（全局/关键整文件清空，用户/项目/每日按时间窗），无法恢复。`
4. 确认后侧栏自动刷新，该会话消失。

## 删除范围

| 内容 | 位置 | 说明 |
| --- | --- | --- |
| 会话日志 | `$DSH_HOME/sessions/<项目>/<会话 id>/` | 含 `session.v4.jsonl.zstd` 等所有历史世代；旧版裸 uuid 目录也会匹配 |
| 投影缓存 | `$DSH_HOME/storages/session_projcache/sessions/<id>.json` | 侧栏预览缓存 |
| 记忆卡 | `$DSH_HOME/memcards/index.json` 中 `session` 指向该会话的卡 | 同时删除 `cards/<card>.md` 与会话原文 `raw/<id>-*.md` |
| memory-evolve 会话文件 | `$DSH_HOME/memories/advisor/conversations/`、`session-scopes/` | 只删按会话 id 命名的文件 |
| memory-evolve 记忆条目 | `memories/MEMORY.md`、`USER.md`、`projects/<hash>/MEMORY.md`、`projects/<hash>/KEY.md`、`daily/<date>.md` | 写过任意一条记忆即清：全局 MEMORY.md 与关键 KEY.md **整文件清空**，用户/项目/每日按时间窗删 |
| 侧栏挂载 | workspace registry | 先 `unpin` / `unarchive`，再 `detachSession`，重启后不会被自动挂回 |

**不会动**：`SUGGESTIONS.jsonl`、其他会话的记忆卡、`attachments/`（内容寻址、被多个会话共享）。

### 怎么判断哪些记忆属于这个对话

memory-evolve 的条目没有会话 id，所以用「写过即清 + 整文件/时间窗」策略：

1. **触发**：扫描会话事件里的 `memory` 工具调用。只要写过任意一轨（global / user / daily / project / key），
   就认为这个对话产生过记忆并开始清理；一次都没写过则完全不碰记忆文件。
2. **全局 `MEMORY.md` 与关键 `KEY.md`（缓存记忆）**：条目只有 `[YYYY-MM-DD]` 日期精度，
   无法区分同一天的其他对话，所以**整文件清空**（用户要求「永久删除缓存记忆，重新查找根本找不到」）。
3. **用户 `USER.md`**：仅当该对话写过 `user` 轨（口令约定等跨对话身份事实）才按日期时间窗删，
   避免误删别的对话写入的用户档案。
4. **每日 / 项目**：条目精确到分钟，按会话 `[createdAt, 最后事件时间]` 时间窗删。

代价：删一个对话会清掉全局 `MEMORY.md` 与该项目 `KEY.md` 的全部内容（包括其他对话写的），
这是 memory-evolve 只存日期精度的存储格式决定的。

## 为什么删除后不会再出现在「未分组」

只删磁盘 + `detachSession` 是不够的：DSH 的 `session/list` 会把**仍活在内存里的
会话**一起列出来。旧版本删完对话后，会话还留在 `ctx.sessions` / `ctx.agents` 里，
于是它离开了原工作区、却以「未分组」的形式继续挂在侧栏。

现在删除时会调用 SessionStore / AgentService 自带的 `detachEntered()` 把会话从
内存注册表摘掉：

- 触发 `session/disposed` → `sessionController` 广播 `api-session/removed` →
  浏览器侧栏**当场移除该行**，不需要刷新；
- 持久化写句柄随之关闭，日志文件也能干净删除；
- 摘 Agent 时 `ctx.sessions.get()` 已为空，不会又被 `agent/disposed` 加回来。

所以「打开 memory-evolve 后突然出现未分组」里的 `Greeting` / `mj` 这类行，是旧版
delete 留下的内存幽灵；新版删一次就会真正消失，且不会再生。

## 已知限制

- **正在跑（本轮还没结束）的会话拒绝删除**，返回 `SESSION_RUNNING`：日志正在追加，
  这时删会写坏这一轮。等本轮结束 / 先停止再删。
- **打开过但当前空闲的会话可以删**。DSH 会把打开过的会话留在内存里，但日志写句柄
  不阻止删除（Node 的 file handle 默认允许 delete share），所以会立即删除文件、
  从侧栏移除。
- 极少数情况下文件被别的进程锁住：侧栏仍会立即移除，会话日志登记到
  `$DSH_HOME/session-delete/pending.json`，**下次启动应用时自动补删**；弹窗会明确
  告诉你“文件将在下次启动时彻底清理”。
- 删除是**永久**的，没有回收站；确认弹窗是最后一道防线。

## 架构

```
client.js  ──  __ModuleLoader__ 客户端插件
  · slot sidebar.workspaces.session.menu.item  → 「删除对话」菜单项 (order 500)
  · slot shell.overlay                         → 确认弹窗 (Modal)
  · 确认后 POST /session-delete/api/delete

index.js   ──  Cordis 宿主插件
  · ctx.inject(['webServer']) 注册同源路由
  · 校验 id、拒绝 running 会话、扫盘删除、清理记忆、解绑 workspace registry
  · 会话内存摘除（detachEntered）→ api-session/removed
  · 写过即清：全局/关键整文件清空，用户/项目/每日按时间窗删
```

调试端点：`GET /session-delete/api/health` →
`{"ok":true,"version":"1.5.0","clientComposed":true,"pending":0,"live":2,"running":1}`。

## 安装（本机已装好）

一键安装脚本（换机器也用它）：

```bash
cd dsh-session-delete
node install.mjs --profile desktop
# 自定义 DSH_HOME / profile / 插件目录：
# node install.mjs --home D:\dsh-home --profile web --plugin D:\plugins\dsh-session-delete
```

Windows 也可以直接双击 `install.cmd`（自动优先用系统 Node，没有则退回 DSH 自带的
Electron Node）。

脚本会：建 `node_modules` junction/symlink、写 profile `package.json` 依赖、往
`cordis.patch.yml` 追加 insert；全部幂等，并自动备份改动过的文件。

手工步骤如下（profile：`~/.dsh/profiles/desktop/`）：

1. `node_modules/dsh-session-delete` → 本目录（junction）；
2. `package.json` 依赖里加 `"dsh-session-delete": "file:<本目录绝对路径>"`；
3. `cordis.patch.yml` 末尾：

```yaml
- insert:
    - id: session-delete
      name: dsh-session-delete
      config: {}
```

改完 patch 会触发热重载；若页面没出现菜单项，需要重新加载页面
（打包版 Windows 没有绑定 `Ctrl+R`，请关闭窗口后从托盘重新打开，或退出应用重开）。

## 换电脑 / 换账号还能用吗

**代码能用，但要重新装一次，不能只拷文件夹。** 具体边界：

| 事项 | 说明 |
| --- | --- |
| 功能本身 | 纯 JS，无 npm 依赖；删会话日志 / 缓存 / 工作区 / 内存摘除都是 DSH 公共或稳定内部 API |
| 安装 | 当前依赖是 `file:D:/1/大肥鱼/插件1/dsh-session-delete` + junction；换机器路径变了必须重装（用 `install.mjs`） |
| 数据 | 不会带走本机的对话/记忆；只作用于目标机器的 `$DSH_HOME`（默认 `~/.dsh`） |
| 多账号 | DSH 登录账号只管模型凭证；会话/记忆按 OS 用户与 `$DSH_HOME` 隔离，每个账号各自装一次 |
| DSH 版本 | 本插件在 `0.2.1-rc.5` 上验证。`detachEntered` / `sessions.store` / `agents.store`、slot 名与 primitives 导出都是版本相关面；版本差异大时可能只删文件、不从内存摘除（留下“未分组”幽灵），或菜单不显示 |
| memory-evolve | 目标机器也装了且目录布局一致（`MEMORY.md`、`USER.md`、`daily/`、`projects/<sha1(cwd)>/MEMORY.md`）时，记忆条目清理才生效；没装时自动跳过 |
| 系统 | Windows 用 junction，macOS/Linux 用 symlink；路径含中文可用，但避免空格/特殊字符更稳 |

一句话：**拷目录 → 目标机器跑 `node install.mjs` → 重启应用**，功能就能用；数据是那台机器自己的。

## 测试

```bash
cd dsh-session-delete
node --test test/*.test.js
```

- `test/delete.test.js`：临时 `DSH_HOME` 下验证删目录 / 缓存 / 记忆卡 / advisor 文件、
  工作区解绑、running 会话拒绝、live 空闲会话允许、live 孤儿会话从内存摘除、
  pending 启动补删、旧裸 uuid 目录、记忆轨判定与全局/用户/每日/项目条目清理、HTTP 返回码；
- `test/client.test.js`：桩 React / primitives 验证 slot 注册、菜单点击、确认请求、
  失败时弹窗保留并展示错误。
