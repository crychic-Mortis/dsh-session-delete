/**
 * dsh-session-delete — 宿主半端
 * ============================================================================
 * 给 Web 侧栏会话行的「...」菜单提供一个真正的「删除对话」入口：
 *
 *   1. 正在跑（agent.status === 'running'）的会话拒绝删除；
 *   2. 没在跑但仍在内存里的会话：立即从侧栏移除（detach + 清归档/置顶），
 *      会话日志的写句柄还开着（Windows 下删不掉），登记到
 *      $DSH_HOME/session-delete/pending.json，下次启动插件时自动补删；
 *   3. 不在内存里的会话：直接删日志目录 + 投影缓存 + 会话级记忆；
 *   4. 会话级记忆（memcards、memory-evolve advisor）不受文件锁影响，一律
 *      当场清理；
 *   5. 从 workspace registry detach，重启后不会被自动挂回。
 *
 * 暴露同源 HTTP 端点（由客户端 fetch 调用）：
 *   GET  /session-delete/api/health   → { ok, version, clientComposed, pending }
 *   POST /session-delete/api/delete   { sessionId, title? } → { ok, deferred, deleted }
 *
 * 所有删除都限定在 $DSH_HOME 内、且只命中与该 sessionId 精确对应的路径；
 * 不做通配删除，不触碰 attachments（内容寻址、多个会话共享）。
 */

import { existsSync } from 'node:fs'
import { readFile, writeFile, rename, rm, readdir, mkdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/** Cordis 插件名（与 package.json 的 name 一致）。 */
export const name = 'dsh-session-delete'

/** HTTP 路由前缀。 */
const ROUTE_PREFIX = '/session-delete'

/** 会话语义 id：session-<uuid> 或裸 <uuid>（兼容旧格式）。 */
const SESSION_ID_RE = /^(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 带 HTTP 状态码的可预期失败。 */
class ApiError extends Error {
  constructor(status, code, message) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

/** 解析 DSH 数据根：显式 $DSH_HOME 优先，其次 ~/.dsh（与 dsh-home-paths 一致）。 */
export function resolveDshHome() {
  const configured = process.env.DSH_HOME?.trim()
  return configured ? resolve(configured) : join(homedir(), '.dsh')
}

/** 一个 id 在磁盘上可能出现的几种写法（新格式带 session- 前缀，旧格式是裸 uuid）。 */
export function idVariants(sessionId) {
  const bare = sessionId.replace(/^session-/i, '')
  return [...new Set([sessionId, `session-${bare}`, bare])]
}

/** Windows 下目录名大小写不敏感，这里统一按小写比较。 */
function sameId(left, right) {
  return String(left).toLowerCase() === String(right).toLowerCase()
}

function isDirEntry(entry) {
  return entry?.isDirectory?.() === true
}

// ── 待清理清单（live 会话的日志句柄还开着，只能下次启动补删）──────────────

function pendingFileOf(home) {
  return join(home, 'session-delete', 'pending.json')
}

/** 读待清理清单；文件缺失 / 损坏都当作空清单。 */
async function readPending(home) {
  const file = pendingFileOf(home)
  if (!existsSync(file)) return { version: 1, sessions: {} }
  try {
    const doc = JSON.parse(await readFile(file, 'utf8'))
    const sessions = doc?.sessions
    return {
      version: 1,
      sessions: sessions !== null && typeof sessions === 'object' && !Array.isArray(sessions) ? sessions : {},
    }
  } catch {
    return { version: 1, sessions: {} }
  }
}

/** 原子写待清理清单。 */
async function writePending(home, doc) {
  const file = pendingFileOf(home)
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  await writeFile(tmp, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  await rename(tmp, file)
}

/** 读取待清理数量（health 用）。 */
export async function pendingCount() {
  const doc = await readPending(resolveDshHome())
  return Object.keys(doc.sessions).length
}

// ── 扫盘 ──────────────────────────────────────────────────────────────────

/** 扫描 <sessionsRoot>/<projectDir>/<sessionDir> 两层的会话目录。 */
export async function findSessionDirs(sessionsRoot, variants) {
  const found = []
  if (!existsSync(sessionsRoot)) return found
  let projects
  try {
    projects = await readdir(sessionsRoot, { withFileTypes: true })
  } catch {
    return found
  }
  for (const project of projects) {
    if (!isDirEntry(project)) continue
    const projectPath = join(sessionsRoot, project.name)
    let entries
    try {
      entries = await readdir(projectPath, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!isDirEntry(entry)) continue
      if (variants.some((variant) => sameId(entry.name, variant))) {
        found.push(join(projectPath, entry.name))
      }
    }
  }
  return found
}

/** 查找投影缓存文件 <cacheRoot>/<id>.json。 */
export async function findProjectionCacheFiles(home, variants) {
  const cacheDir = join(home, 'storages', 'session_projcache', 'sessions')
  if (!existsSync(cacheDir)) return []
  const entries = await readdir(cacheDir).catch(() => [])
  return entries
    .filter((file) => {
      const stem = file.replace(/\.json$/i, '')
      return variants.some((variant) => sameId(stem, variant))
    })
    .map((file) => join(cacheDir, file))
}

/** 只读收集：记忆卡索引里绑定了该会话的卡，以及会话原文文件。 */
async function collectMemcards(home, variants) {
  const dir = join(home, 'memcards')
  const indexFile = join(dir, 'index.json')
  const result = { indexFile: null, doc: null, cards: [], rawFiles: [] }
  if (!existsSync(indexFile)) return result
  let doc
  try {
    doc = JSON.parse(await readFile(indexFile, 'utf8'))
  } catch {
    return result
  }
  result.indexFile = indexFile
  result.doc = doc
  const cards = Array.isArray(doc?.cards) ? doc.cards : []
  for (const card of cards) {
    const session = typeof card?.session === 'string' ? card.session : ''
    if (session !== '' && variants.some((variant) => sameId(session, variant))) {
      result.cards.push(card)
    }
  }
  const rawDir = join(dir, 'raw')
  if (existsSync(rawDir)) {
    const files = await readdir(rawDir).catch(() => [])
    for (const file of files) {
      const lower = file.toLowerCase()
      if (variants.some((variant) => lower.startsWith(`${variant.toLowerCase()}-`))) {
        result.rawFiles.push(join(rawDir, file))
      }
    }
  }
  return result
}

/** 只读收集：dsh-memory-evolve 的 advisor 会话级文件。 */
async function collectAdvisorFiles(home, variants) {
  const files = []
  for (const sub of ['conversations', 'session-scopes']) {
    const dir = join(home, 'memories', 'advisor', sub)
    if (!existsSync(dir)) continue
    const entries = await readdir(dir).catch(() => [])
    for (const file of entries) {
      const stem = file.replace(/\.[^.]+$/, '')
      if (variants.some((variant) => sameId(stem, variant))) files.push(join(dir, file))
    }
  }
  return files
}

/** 在 workspace registry 里找包含该会话的项目（返回 entity 或 undefined）。 */
function findWorkspaceOwner(ctx, sessionId) {
  let registry
  try {
    registry = ctx.get('workspaceRegistry')
  } catch {
    return { registry: undefined, owners: [] }
  }
  if (registry === undefined || registry === null) return { registry, owners: [] }
  let workspaces = []
  try {
    workspaces = registry.list?.() ?? []
  } catch {
    workspaces = []
  }
  const owners = workspaces.filter((workspace) => {
    try {
      if ((workspace.sessionIds ?? []).includes(sessionId)) return true
    } catch {
      /* getter 在异常状态下可能抛错，改用 record */
    }
    const recordIds = workspace?.record?.sessionIds
    return Array.isArray(recordIds) && recordIds.includes(sessionId)
  })
  return { registry, owners }
}

/** 会话在内存里的状态：live（打开过/仍挂着）与 running（本轮正在跑）。 */
export function sessionRuntime(ctx, sessionId) {
  let live = false
  let running = false
  try {
    if (ctx.get('sessions')?.get?.(sessionId) !== undefined) live = true
  } catch {
    /* 服务缺席 */
  }
  try {
    const agent = ctx.get('agents')?.get?.(sessionId)
    if (agent !== undefined) {
      live = true
      // 有 agent 却读不到 status 时按 running 处理，宁可不删也不写坏日志
      running = agent.status === 'idle' ? false : true
    }
  } catch {
    /* 服务缺席 */
  }
  return { live, running }
}

/**
 * 把仍留在内存里的会话从 SessionStore / AgentStore 摘掉。
 *
 * 这一步是「删干净」的关键：只删盘 + workspace detach 的话，会话还在
 * `ctx.sessions` 里，`session/list` 会把 live 会话一起列出来，于是它
 * 换个身份出现在侧栏「未分组」里。摘掉后会触发 `session/disposed`，
 * sessionController 随即向浏览器广播 `api-session/removed`，侧栏当场移除。
 *
 * 只对空闲会话调用（running 会先被拒绝）。用的是 SessionStore / AgentService
 * 自带的 `detachEntered`，不是自己造状态；重复调用是无害 no-op。
 *
 * @returns 失败描述（通常为空）。
 */
export function forgetLiveSession(ctx, sessionId) {
  const failures = []
  // 先摘 Session：会关闭持久化写句柄，并让 sessionController 广播 removed。
  try {
    const sessions = ctx.get('sessions')
    const entry = sessions?.store?.get?.(sessionId)
    if (entry !== undefined && typeof sessions.detachEntered === 'function') sessions.detachEntered(entry)
  } catch (error) {
    failures.push(`从会话存储移除失败：${error?.message ?? error}`)
  }
  // 再摘 Agent：此时 ctx.sessions.get 已为空，agent/disposed 不会把行加回来。
  try {
    const agents = ctx.get('agents')
    const entry = agents?.store?.get?.(sessionId)
    if (entry !== undefined && typeof agents.detachEntered === 'function') agents.detachEntered(entry)
  } catch (error) {
    failures.push(`从 Agent 注册表移除失败：${error?.message ?? error}`)
  }
  return failures
}

/** 收集这次删除要动的全部对象。 */
async function collectTargets(ctx, sessionId) {
  const home = resolveDshHome()
  const variants = idVariants(sessionId)
  const sessionDirs = await findSessionDirs(join(home, 'sessions'), variants)
  const cacheFiles = await findProjectionCacheFiles(home, variants)
  const memcards = await collectMemcards(home, variants)
  const advisorFiles = await collectAdvisorFiles(home, variants)
  const { registry, owners } = findWorkspaceOwner(ctx, sessionId)
  return { home, variants, sessionDirs, cacheFiles, memcards, advisorFiles, registry, owners }
}

// ── memory-evolve 记忆条目清理（按对话时间窗）──────────────────────────────
//
// memory-evolve 的条目没有会话 id：全局/用户只有日期戳，项目/每日精确到分钟。
// 因此“这个对话对应的记忆”只能按**会话存活时间窗**匹配：
//   · 全局 MEMORY.md / 用户 USER.md —— 日期落在会话日期区间内的条目；
//   · 每日 daily/<date>.md —— 条目 HH:mm 落在会话时间窗内的条目；
//   · 项目 projects/<sha1(cwd)>/MEMORY.md —— 条目时间落在时间窗内的条目；
//   · 项目 KEY.md 没有时间戳、是用户显式长期事实，不删。
// 全局条目只有日期精度，同一天其他对话写的全局条目也会被一起清掉（已知限制）。

const MEMORY_ENTRY_DELIMITER = '\n§\n'

function splitMemoryEntries(text) {
  return text
    .split(MEMORY_ENTRY_DELIMITER)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
}

function serializeMemoryEntries(entries) {
  return entries.length === 0 ? '' : `${entries.join(MEMORY_ENTRY_DELIMITER)}\n`
}

/** 去掉条目最前面的 `[id:xxxxxxxx]` 身份证，再解析时间戳。 */
function stripMemoryEntryId(entry) {
  return String(entry).replace(/^\[id:[^\]]+\]\s*/, '')
}

/** 全局 / 用户条目：`[YYYY-MM-DD]`。 */
function memoryEntryDateKey(entry) {
  const match = /^\[(\d{4})-(\d{2})-(\d{2})\]/.exec(stripMemoryEntryId(entry))
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null
}

/** 项目条目：`[YYYY-MM-DD HH:mm]` → epoch ms。 */
function memoryEntryProjectTime(entry) {
  const match = /^\[(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?\]/.exec(stripMemoryEntryId(entry))
  if (match === null) return null
  return new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6] ?? 0),
  ).getTime()
}

/** 每日条目：`[HH:mm]`（日期由文件名决定）。 */
function memoryEntryDailyTime(entry) {
  const match = /^\[(\d{1,2}):(\d{2})(?::(\d{2}))?\]/.exec(stripMemoryEntryId(entry))
  if (match === null) return null
  return { hours: Number(match[1]), minutes: Number(match[2]), seconds: Number(match[3] ?? 0) }
}

function pad2(value) {
  return String(value).padStart(2, '0')
}

function localDateKey(ms) {
  const date = new Date(ms)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

/** 会话跨天时覆盖的本地日期 key（最多 366 天，防止异常时间戳死循环）。 */
function dateKeysBetween(start, end) {
  const keys = []
  const cursor = new Date(start)
  cursor.setHours(0, 0, 0, 0)
  const last = new Date(end)
  last.setHours(0, 0, 0, 0)
  while (cursor <= last && keys.length < 366) {
    keys.push(localDateKey(cursor.getTime()))
    cursor.setDate(cursor.getDate() + 1)
  }
  return keys
}

async function atomicWriteText(file, text) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  await writeFile(tmp, text, 'utf8')
  await rename(tmp, file)
}

/** 读出文件、按 predicate 删条目、有变化才原子写回；返回删除条数。 */
async function purgeMemoryFile(file, predicate) {
  if (!existsSync(file)) return 0
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return 0
  }
  const entries = splitMemoryEntries(text)
  const kept = entries.filter((entry) => !predicate(entry))
  const removed = entries.length - kept.length
  if (removed > 0) await atomicWriteText(file, serializeMemoryEntries(kept))
  return removed
}

/**
 * 扫会话事件里的 `memory` 工具调用，返回它实际写过的记忆轨：
 * 'global'（target=memory）、'user'、'daily'、'project'（target=project）。
 * target=key 写 KEY.md（无时间戳的显式长期事实），不参与时间窗清理。
 */
function memoryToolTracks(events) {
  const tracks = new Set()
  const mapTarget = (target) => {
    if (target === 'memory') tracks.add('global')
    else if (target === 'user') tracks.add('user')
    else if (target === 'daily') tracks.add('daily')
    else if (target === 'project') tracks.add('project')
    else if (target === 'key') tracks.add('key')
  }
  for (const event of events) {
    if (event?.type !== 'tool/call') continue
    const name = event.data?.name
    if (name !== 'memory') continue
    let args = event.data?.arguments
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args)
      } catch {
        args = null
      }
    }
    if (args === null || typeof args !== 'object') continue
    mapTarget(args.target)
    if (Array.isArray(args.entries)) for (const entry of args.entries) mapTarget(entry?.target)
  }
  return [...tracks]
}

/** 读取会话的 cwd、存活时间窗与它写过的记忆轨（尽量在删除文件前调用）。 */
export async function resolveSessionMemoryWindow(ctx, sessionId) {
  try {
    const live = ctx.get('sessions')?.get?.(sessionId)
    if (live !== undefined) {
      const startedAt = live.header?.createdAt ?? null
      let events = []
      try {
        events = typeof live.snapshotEvents === 'function' ? live.snapshotEvents() : []
      } catch {
        events = []
      }
      const endedAt = events.length > 0 ? events[events.length - 1].time : startedAt
      return {
        cwd: live.header?.cwd ?? null,
        startedAt,
        endedAt: endedAt ?? startedAt,
        tracks: memoryToolTracks(events),
      }
    }
  } catch {
    /* 内存服务缺席时走持久化读取 */
  }
  try {
    const loaded = await ctx.get('sessionQuery')?.readSession?.(sessionId)
    const startedAt = loaded?.session?.createdAt ?? null
    const events = Array.isArray(loaded?.events) ? loaded.events : []
    const endedAt = events.length > 0 ? events[events.length - 1].time : startedAt
    return {
      cwd: loaded?.session?.cwd ?? null,
      startedAt,
      endedAt: endedAt ?? startedAt,
      tracks: memoryToolTracks(events),
    }
  } catch {
    return { cwd: null, startedAt: null, endedAt: null, tracks: [] }
  }
}

/**
 * 删除会话写入的 memory-evolve 条目（含缓存记忆 KEY.md）。
 *
 * 只要会话写过任意一条记忆（global/user/daily/project/key 任一）就清理；一次都没
 * 写过则完全不动，避免误删其他会话的记忆。
 *
 * · 全局 MEMORY.md：**整文件清空**——条目只有日期精度，用户要求「全局记忆跟着删」；
 * · 用户 USER.md：跨对话身份事实，仅当本会话**写过 user 轨**才按日期时间窗删；
 * · 每日 / 项目：有条目级时间戳（精确到分钟），按会话时间窗删；
 * · 关键 KEY.md（缓存记忆）：**整文件清空**——用户要求「永久删除缓存记忆，重新查找
 *   根本找不到」。
 *
 * @param home - DSH 数据根。
 * @param window - `{ cwd, startedAt, endedAt, tracks? }`；tracks 缺省视为写过了记忆。
 * @returns 各轨删除条数 `{ global, user, daily, project, key }`。
 */
export async function purgeSessionMemory(home, window) {
  const counts = { global: 0, user: 0, daily: 0, project: 0, key: 0 }
  const cwd = window?.cwd
  const startedAt = Number(window?.startedAt)
  const endedAt = Number(window?.endedAt)
  if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt) || startedAt <= 0 || endedAt <= 0) return counts
  const tracks = new Set(Array.isArray(window?.tracks) ? window.tracks : ['global', 'user', 'daily', 'project', 'key'])
  const wroteAny = ['global', 'user', 'daily', 'project', 'key'].some((track) => tracks.has(track))
  if (!wroteAny) return counts
  const start = Math.min(startedAt, endedAt)
  const end = Math.max(startedAt, endedAt)
  const startKey = localDateKey(start)
  const endKey = localDateKey(end)
  const keys = dateKeysBetween(start, end)

  // 全局：整文件清空（用户要求「全局记忆跟着删」）
  const globalFile = join(home, 'memories', 'MEMORY.md')
  counts.global = await purgeMemoryFile(globalFile, () => true)

  // 用户档案：跨对话身份事实（如口令约定），仅当本会话真正写过 user 轨才按时间窗删
  if (tracks.has('user')) {
    const userFile = join(home, 'memories', 'USER.md')
    counts.user = await purgeMemoryFile(userFile, (entry) => {
      const key = memoryEntryDateKey(entry)
      return key !== null && key >= startKey && key <= endKey
    })
  }

  // 每日：文件名是日期，条目是 HH:mm（精确到分钟，按时间窗删）
  for (const key of keys) {
    const [year, month, day] = key.split('-').map(Number)
    const file = join(home, 'memories', 'daily', `${key}.md`)
    counts.daily += await purgeMemoryFile(file, (entry) => {
      const time = memoryEntryDailyTime(entry)
      if (time === null) return false
      const timestamp = new Date(year, month - 1, day, time.hours, time.minutes, time.seconds).getTime()
      return timestamp >= start && timestamp <= end
    })
  }

  // 项目日志 + 关键记忆（缓存记忆）：cwd -> sha1(cwd)[0:12]
  if (typeof cwd === 'string' && cwd.trim() !== '') {
    const hash = createHash('sha1').update(cwd).digest('hex').slice(0, 12)
    const file = join(home, 'memories', 'projects', hash, 'MEMORY.md')
    counts.project = await purgeMemoryFile(file, (entry) => {
      const timestamp = memoryEntryProjectTime(entry)
      return timestamp !== null && timestamp >= start && timestamp <= end
    })
    // 关键记忆 KEY.md（缓存记忆）：整文件清空，重新查找根本找不到
    const keyFile = join(home, 'memories', 'projects', hash, 'KEY.md')
    counts.key = await purgeMemoryFile(keyFile, () => true)
  }

  return counts
}

/** 真正执行删除（不检查 live、不碰 pending），返回报告与残留目录。 */
async function performDeletion(ctx, sessionId, targets) {
  const { home, variants, sessionDirs, cacheFiles, memcards, advisorFiles, registry, owners } = targets
  const warnings = []

  // 1) 会话日志目录（含同一会话的历史格式 generation）
  let removedSessionDirs = 0
  const remainingSessionDirs = []
  for (const dir of sessionDirs) {
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 60 })
      removedSessionDirs += 1
    } catch (error) {
      remainingSessionDirs.push(dir)
      warnings.push(`会话目录暂未能删除（写句柄仍打开）：${dir}（${error?.message ?? error}）`)
    }
  }

  // 2) 投影缓存
  let removedCacheFiles = 0
  for (const file of cacheFiles) {
    try {
      await rm(file, { force: true })
      removedCacheFiles += 1
    } catch (error) {
      warnings.push(`删除投影缓存失败：${file}（${error?.message ?? error}）`)
    }
  }

  // 3) 记忆卡索引 + 卡片 + 会话原文
  let removedMemoryCards = 0
  let removedMemoryCardFiles = 0
  let removedMemoryRawFiles = 0
  if (memcards.cards.length > 0 && memcards.indexFile !== null && memcards.doc !== null) {
    const droppedIds = new Set(memcards.cards.map((card) => card?.id).filter((id) => typeof id === 'string' && id !== ''))
    const kept = (Array.isArray(memcards.doc.cards) ? memcards.doc.cards : []).filter(
      (card) => !droppedIds.has(card?.id) && !(typeof card?.session === 'string' && variants.some((variant) => sameId(card.session, variant))),
    )
    try {
      const next = { ...memcards.doc, cards: kept }
      const tmp = `${memcards.indexFile}.tmp-${process.pid}-${Date.now()}`
      await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
      await rename(tmp, memcards.indexFile)
      removedMemoryCards = memcards.cards.length
      for (const card of memcards.cards) {
        if (typeof card?.id !== 'string' || card.id === '') continue
        const cardFile = join(home, 'memcards', 'cards', `${card.id}.md`)
        if (!existsSync(cardFile)) continue
        try {
          await rm(cardFile, { force: true })
          removedMemoryCardFiles += 1
        } catch (error) {
          warnings.push(`删除记忆卡文件失败：${cardFile}（${error?.message ?? error}）`)
        }
      }
    } catch (error) {
      warnings.push(`更新记忆卡索引失败：${error?.message ?? error}`)
    }
  }
  for (const file of memcards.rawFiles) {
    try {
      await rm(file, { force: true })
      removedMemoryRawFiles += 1
    } catch (error) {
      warnings.push(`删除会话记忆原文失败：${file}（${error?.message ?? error}）`)
    }
  }

  // 4) dsh-memory-evolve 的会话级文件
  let removedAdvisorFiles = 0
  for (const file of advisorFiles) {
    try {
      await rm(file, { force: true })
      removedAdvisorFiles += 1
    } catch (error) {
      warnings.push(`删除 advisor 会话记忆失败：${file}（${error?.message ?? error}）`)
    }
  }

  // 5) workspace registry：先解绑 archived / pinned，再 detach
  let detachedFromWorkspaces = 0
  if (registry !== undefined && registry !== null) {
    try {
      await registry.unpinSession?.(sessionId)
    } catch (error) {
      warnings.push(`取消置顶失败：${error?.message ?? error}`)
    }
    try {
      await registry.unarchiveSession?.(sessionId)
    } catch (error) {
      warnings.push(`取消归档失败：${error?.message ?? error}`)
    }
    for (const workspace of owners) {
      try {
        await workspace.detachSession(sessionId)
        detachedFromWorkspaces += 1
      } catch (error) {
        warnings.push(`从工作区解绑失败：${workspace?.title ?? workspace?.id ?? '?'}（${error?.message ?? error}）`)
      }
    }
  }

  return {
    deleted: {
      sessionDirs: removedSessionDirs,
      cacheFiles: removedCacheFiles,
      memoryCards: removedMemoryCards,
      memoryCardFiles: removedMemoryCardFiles,
      memoryRawFiles: removedMemoryRawFiles,
      advisorFiles: removedAdvisorFiles,
      detachedFromWorkspaces,
    },
    warnings,
    remainingSessionDirs,
  }
}

/**
 * 删除一个会话并清理会话级记忆。
 *
 * @param ctx - 宿主上下文。
 * @param rawSessionId - 会话 id。
 * @param title - 侧栏显示标题（只用于 pending 记录）。
 * @returns 报告；`deferred: true` 表示日志句柄仍打开，文件已登记到下次启动补删。
 */
export async function deleteSession(ctx, rawSessionId, title = '') {
  const sessionId = String(rawSessionId ?? '').trim()
  if (!SESSION_ID_RE.test(sessionId)) {
    throw new ApiError(400, 'INVALID_SESSION_ID', '无效的会话 ID')
  }
  const runtime = sessionRuntime(ctx, sessionId)
  if (runtime.running) {
    throw new ApiError(
      409,
      'SESSION_RUNNING',
      '该对话正在运行（本轮还没结束），现在删除会写坏日志。请等这一轮结束或先停止它，再试一次。',
    )
  }

  const home = resolveDshHome()
  const memoryWindow = await resolveSessionMemoryWindow(ctx, sessionId)
  const targets = await collectTargets(ctx, sessionId)
  const pending = await readPending(home)
  const hasPending = Object.prototype.hasOwnProperty.call(pending.sessions, sessionId)
  const hasAnything =
    targets.sessionDirs.length > 0 ||
    targets.cacheFiles.length > 0 ||
    targets.owners.length > 0 ||
    targets.memcards.cards.length > 0 ||
    targets.memcards.rawFiles.length > 0 ||
    targets.advisorFiles.length > 0
  if (!hasAnything && !hasPending && !runtime.live) {
    throw new ApiError(404, 'SESSION_NOT_FOUND', '找不到这个对话：它可能已经被删除。')
  }

  // 关键：先把仍挂在内存里的会话摘掉（关闭写句柄 + 让侧栏收到 removed），
  // 否则它会在 detach 之后以「未分组」的身份继续出现在侧栏。
  let forgotten = false
  const forgetWarnings = []
  if (runtime.live) {
    if (sessionRuntime(ctx, sessionId).running) {
      throw new ApiError(
        409,
        'SESSION_RUNNING',
        '该对话刚开始运行（本轮还没结束）。请等这一轮结束或先停止它，再试一次。',
      )
    }
    forgetWarnings.push(...forgetLiveSession(ctx, sessionId))
    forgotten = true
  }

  const result = await performDeletion(ctx, sessionId, targets)

  // 全局 / 用户 / 项目 / 每日：按会话时间窗清掉本轮写入的记忆条目。
  let memoryEntries = { global: 0, user: 0, daily: 0, project: 0, key: 0 }
  const memoryWarnings = []
  try {
    memoryEntries = await purgeSessionMemory(home, memoryWindow)
  } catch (error) {
    memoryWarnings.push(`清理记忆条目失败：${error?.message ?? error}`)
  }

  const deferred = result.remainingSessionDirs.length > 0
  if (deferred) {
    pending.sessions[sessionId] = {
      title: typeof title === 'string' ? title.slice(0, 200) : '',
      at: Date.now(),
    }
    await writePending(home, pending)
  } else if (hasPending) {
    delete pending.sessions[sessionId]
    await writePending(home, pending)
  }

  return {
    sessionId,
    deferred,
    forgotten,
    deleted: result.deleted,
    memoryEntries,
    warnings: [...forgetWarnings, ...memoryWarnings, ...result.warnings],
  }
}

/**
 * 处理待清理清单：应用启动（以及热重载）后把上次没删掉的会话日志补删干净。
 * 仍在运行 / 仍被写句柄占用的会话保持登记，等下一次启动。
 */
export async function processPending(ctx) {
  const home = resolveDshHome()
  const doc = await readPending(home)
  const ids = Object.keys(doc.sessions)
  if (ids.length === 0) return { processed: 0, kept: 0 }
  let processed = 0
  for (const sessionId of ids) {
    if (!SESSION_ID_RE.test(sessionId)) {
      delete doc.sessions[sessionId]
      continue
    }
    if (sessionRuntime(ctx, sessionId).running) continue
    try {
      const runtime = sessionRuntime(ctx, sessionId)
      if (runtime.live) forgetLiveSession(ctx, sessionId)
      const targets = await collectTargets(ctx, sessionId)
      const hasAnything =
        targets.sessionDirs.length > 0 ||
        targets.cacheFiles.length > 0 ||
        targets.owners.length > 0 ||
        targets.memcards.cards.length > 0 ||
        targets.memcards.rawFiles.length > 0 ||
        targets.advisorFiles.length > 0
      if (!hasAnything) {
        delete doc.sessions[sessionId]
        if (runtime.live) processed += 1
        continue
      }
      const result = await performDeletion(ctx, sessionId, targets)
      if (result.remainingSessionDirs.length === 0) {
        delete doc.sessions[sessionId]
        processed += 1
      }
    } catch {
      /* 保留登记，下次再试 */
    }
  }
  await writePending(home, doc)
  return { processed, kept: Object.keys(doc.sessions).length }
}

// ── HTTP ──────────────────────────────────────────────────────────────────

/** 读 JSON 请求体（有大小上限）。 */
async function readJsonBody(req, maxBytes = 16 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > maxBytes) throw new ApiError(413, 'BODY_TOO_LARGE', '请求体过大')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new ApiError(400, 'INVALID_JSON', '请求体不是合法 JSON')
  }
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(text)
}

/** 构造 HTTP handler（导出给测试）。 */
export function createHandler(ctx) {
  return async function handler(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (req.method === 'GET' && url.pathname === `${ROUTE_PREFIX}/api/health`) {
      let clientComposed = false
      try {
        clientComposed = ctx.get('clientModules')?.clientPath?.('dsh-session-delete') !== undefined
      } catch {
        /* 客户端模块服务缺席（TUI / headless）时忽略 */
      }
      let live = 0
      let running = 0
      try {
        for (const session of ctx.get('sessions')?.list?.() ?? []) {
          live += 1
          if (sessionRuntime(ctx, session.id).running) running += 1
        }
      } catch {
        /* 会话服务缺席时忽略 */
      }
      sendJson(res, 200, { ok: true, version: '1.5.0', clientComposed, pending: await pendingCount(), live, running })
      return
    }
    if (url.pathname !== `${ROUTE_PREFIX}/api/delete`) {
      sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: 'not found' })
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: 'method not allowed' })
      return
    }
    const contentType = String(req.headers?.['content-type'] ?? '').split(';')[0].trim().toLowerCase()
    if (contentType !== 'application/json') {
      sendJson(res, 415, { ok: false, code: 'UNSUPPORTED_MEDIA_TYPE', error: '请求必须为 application/json' })
      return
    }
    try {
      const body = await readJsonBody(req)
      const report = await deleteSession(ctx, body?.sessionId, body?.title)
      sendJson(res, 200, { ok: true, ...report })
    } catch (error) {
      if (error instanceof ApiError) {
        sendJson(res, error.status, { ok: false, code: error.code, error: error.message })
        return
      }
      console.error('[dsh-session-delete] delete failed:', error)
      sendJson(res, 500, { ok: false, code: 'DELETE_FAILED', error: error?.message ?? String(error) })
    }
  }
}

/** 安装 HTTP 路由，返回 httpServer 的 disposer。 */
export function installApi(webCtx) {
  return webCtx.webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: createHandler(webCtx),
  })
}

/** 插件入口：挂路由，并在启动/热重载后补删上次登记的文件。 */
export function apply(ctx) {
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => installApi(webCtx), 'dsh-session-delete: http api')
  })
  ctx.inject(['workspaceRegistry'], (regCtx) => {
    let disposed = false
    // 立刻扫一遍；再从 1.5s 后补一遍，覆盖 workspace 自动分组晚于本插件的情况。
    void processPending(regCtx).catch((error) => console.error('[dsh-session-delete] pending sweep failed:', error))
    const timer = setTimeout(() => {
      if (!disposed) void processPending(regCtx).catch((error) => console.error('[dsh-session-delete] pending sweep failed:', error))
    }, 1500)
    regCtx.effect(() => () => {
      disposed = true
      clearTimeout(timer)
    }, 'dsh-session-delete: pending sweep timer')
  })
}

/** 测试用内部句柄（不参与宿主 API）。 */
export const _internal = {
  deleteSession,
  processPending,
  createHandler,
  resolveDshHome,
  idVariants,
  readPending,
  writePending,
  resolveSessionMemoryWindow,
  purgeSessionMemory,
}
