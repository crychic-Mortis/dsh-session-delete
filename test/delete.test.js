// 用临时 DSH_HOME 验证删除逻辑，不碰真实用户数据。
// 运行：node --test test/delete.test.js
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, access } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createHandler, deleteSession, idVariants, processPending, _internal } from '../index.js'

const SESSION_ID = 'session-11111111-2222-3333-4444-555555555555'
const OTHER_ID = 'session-99999999-8888-7777-6666-555555555555'

async function makeHome() {
  const home = await mkdtemp(join(tmpdir(), 'dsh-session-delete-'))
  const project = join(home, 'sessions', '--D-tmp-demo--')
  const sessionDir = join(project, SESSION_ID)
  await mkdir(sessionDir, { recursive: true })
  await writeFile(join(sessionDir, 'session.v4.jsonl.zstd'), 'fake-log', 'utf8')

  const cacheDir = join(home, 'storages', 'session_projcache', 'sessions')
  await mkdir(cacheDir, { recursive: true })
  await writeFile(join(cacheDir, `${SESSION_ID}.json`), '{}', 'utf8')
  await writeFile(join(cacheDir, `${OTHER_ID}.json`), '{}', 'utf8')

  const memcards = join(home, 'memcards')
  await mkdir(join(memcards, 'cards'), { recursive: true })
  await mkdir(join(memcards, 'raw'), { recursive: true })
  await writeFile(
    join(memcards, 'index.json'),
    JSON.stringify(
      {
        version: 1,
        cards: [
          { id: 'mc-1', session: SESSION_ID, title: '该删的卡' },
          { id: 'mc-2', session: OTHER_ID, title: '别人的卡' },
        ],
      },
      null,
      2,
    ),
    'utf8',
  )
  await writeFile(join(memcards, 'cards', 'mc-1.md'), 'card one', 'utf8')
  await writeFile(join(memcards, 'cards', 'mc-2.md'), 'card two', 'utf8')
  await writeFile(join(memcards, 'raw', `${SESSION_ID}-20260101-000000.md`), 'raw transcript', 'utf8')

  const advisor = join(home, 'memories', 'advisor', 'conversations')
  await mkdir(advisor, { recursive: true })
  await writeFile(join(advisor, `${SESSION_ID}.json`), '{}', 'utf8')

  return { home, sessionDir, cacheDir, memcards, advisor }
}

function makeCtx({ live = false, agentStatus = null, workspaces = [] } = {}) {
  const detached = []
  const services = {
    sessions: { get: (id) => (live ? { id } : undefined) },
    agents: { get: () => (agentStatus === null ? undefined : { id: SESSION_ID, status: agentStatus }) },
    workspaceRegistry: {
      list: () => workspaces,
      unpinSession: async () => {},
      unarchiveSession: async () => {},
    },
  }
  return {
    detached,
    ctx: { get: (name) => services[name] },
  }
}

function makeWorkspace(sessionId, detached) {
  const workspace = {
    id: 'ws-1',
    title: 'demo',
    sessionIds: [sessionId],
    record: { sessionIds: [sessionId] },
    async detachSession(id) {
      detached.push(id)
      workspace.sessionIds = workspace.sessionIds.filter((value) => value !== id)
      workspace.record.sessionIds = workspace.record.sessionIds.filter((value) => value !== id)
    },
  }
  return workspace
}

test('删除会话：日志目录、投影缓存、记忆卡、原文、advisor 文件、工作区条目', async () => {
  const { home, sessionDir, cacheDir, memcards, advisor } = await makeHome()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { ctx, detached } = makeCtx({ workspaces: [] })
    const report = await deleteSession(ctx, SESSION_ID)

    assert.equal(report.deleted.sessionDirs, 1)
    assert.equal(report.deleted.cacheFiles, 1)
    assert.equal(report.deleted.memoryCards, 1)
    assert.equal(report.deleted.memoryCardFiles, 1)
    assert.equal(report.deleted.memoryRawFiles, 1)
    assert.equal(report.deleted.advisorFiles, 1)

    assert.equal(existsSync(sessionDir), false)
    assert.equal(existsSync(join(cacheDir, `${SESSION_ID}.json`)), false)
    assert.equal(existsSync(join(cacheDir, `${OTHER_ID}.json`)), true, '其他会话的缓存必须保留')
    assert.equal(existsSync(join(memcards, 'cards', 'mc-1.md')), false)
    assert.equal(existsSync(join(memcards, 'cards', 'mc-2.md')), true, '其他会话的记忆卡必须保留')
    assert.equal(existsSync(join(memcards, 'raw', `${SESSION_ID}-20260101-000000.md`)), false)
    assert.equal(existsSync(join(advisor, `${SESSION_ID}.json`)), false)

    const index = JSON.parse(await readFile(join(memcards, 'index.json'), 'utf8'))
    assert.deepEqual(
      index.cards.map((card) => card.id),
      ['mc-2'],
    )
    assert.deepEqual(detached, [])
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('删除会话：从工作区解绑并清掉 pinned / archived', async () => {
  const { home } = await makeHome()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const calls = []
  try {
    const { ctx, detached } = makeCtx()
    const workspace = makeWorkspace(SESSION_ID, detached)
    const registry = {
      list: () => [workspace],
      unpinSession: async (id) => calls.push(['unpin', id]),
      unarchiveSession: async (id) => calls.push(['unarchive', id]),
    }
    ctx.get = (name) => (name === 'workspaceRegistry' ? registry : name === 'sessions' ? { get: () => undefined } : name === 'agents' ? { get: () => undefined } : undefined)

    const report = await deleteSession(ctx, SESSION_ID)
    assert.equal(report.deleted.detachedFromWorkspaces, 1)
    assert.deepEqual(detached, [SESSION_ID])
    assert.deepEqual(calls, [
      ['unpin', SESSION_ID],
      ['unarchive', SESSION_ID],
    ])
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('删除会话：live 但空闲（只是打开过）允许删除', async () => {
  const { home, sessionDir } = await makeHome()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { ctx } = makeCtx({ live: true, agentStatus: 'idle' })
    const report = await deleteSession(ctx, SESSION_ID)
    assert.equal(report.deferred, false)
    assert.equal(report.deleted.sessionDirs, 1)
    assert.equal(existsSync(sessionDir), false)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('删除会话：正在运行（agent.status=running）时拒绝，且一个文件都不删', async () => {
  const { home, sessionDir } = await makeHome()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { ctx } = makeCtx({ live: true, agentStatus: 'running' })
    await assert.rejects(
      () => deleteSession(ctx, SESSION_ID),
      (error) => error.status === 409 && error.code === 'SESSION_RUNNING',
    )
    assert.equal(existsSync(sessionDir), true)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('启动补删：pending 清单里的会话日志会被清掉、登记也会移除', async () => {
  const { home, sessionDir } = await makeHome()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    await _internal.writePending(home, {
      version: 1,
      sessions: { [SESSION_ID]: { title: '待清理', at: Date.now() } },
    })
    const { ctx } = makeCtx()
    const result = await processPending(ctx)
    assert.equal(result.processed, 1)
    assert.equal(result.kept, 0)
    assert.equal(existsSync(sessionDir), false)
    const doc = await _internal.readPending(home)
    assert.deepEqual(Object.keys(doc.sessions), [])
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('启动补删：正在运行的会话保持登记、不删文件', async () => {
  const { home, sessionDir } = await makeHome()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    await _internal.writePending(home, {
      version: 1,
      sessions: { [SESSION_ID]: { title: '还在跑', at: Date.now() } },
    })
    const { ctx } = makeCtx({ live: true, agentStatus: 'running' })
    const result = await processPending(ctx)
    assert.equal(result.processed, 0)
    assert.equal(result.kept, 1)
    assert.equal(existsSync(sessionDir), true)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('live 但磁盘无文件的孤儿会话：从内存摘掉而不是 404', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-session-delete-empty-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const calls = []
    const sessions = {
      get: () => ({ id: SESSION_ID }),
      store: new Map([[SESSION_ID, { id: SESSION_ID }]]),
      detachEntered: (entry) => calls.push(['session', entry.id]),
    }
    const agents = {
      get: () => ({ id: SESSION_ID, status: 'idle' }),
      store: new Map([[SESSION_ID, { id: SESSION_ID }]]),
      detachEntered: (entry) => calls.push(['agent', entry.id]),
    }
    const ctx = {
      get: (name) => (name === 'sessions' ? sessions : name === 'agents' ? agents : undefined),
    }
    const report = await deleteSession(ctx, SESSION_ID)
    assert.equal(report.forgotten, true)
    assert.deepEqual(calls, [
      ['session', SESSION_ID],
      ['agent', SESSION_ID],
    ])
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('裸 uuid 会话目录也能匹配', async () => {
  const { home } = await makeHome()
  const bare = SESSION_ID.replace(/^session-/, '')
  const oldDir = join(home, 'sessions', '--D-old--', bare)
  await mkdir(oldDir, { recursive: true })
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { ctx } = makeCtx()
    const report = await deleteSession(ctx, SESSION_ID)
    assert.equal(report.deleted.sessionDirs, 2, 'session- 目录与旧裸 uuid 目录都应被删除')
    assert.equal(existsSync(oldDir), false)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('非法 id 直接 400', async () => {
  const { ctx } = makeCtx()
  await assert.rejects(
    () => deleteSession(ctx, '../../etc/passwd'),
    (error) => error.status === 400 && error.code === 'INVALID_SESSION_ID',
  )
})

test('idVariants 覆盖新旧两种写法', () => {
  assert.deepEqual(idVariants(SESSION_ID), [SESSION_ID, '11111111-2222-3333-4444-555555555555'])
})

test('HTTP handler：JSON 请求返回报告，非 JSON 返回 415', async () => {
  const { home } = await makeHome()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { ctx } = makeCtx()
    const handler = createHandler(ctx)

    const okRes = makeResponse()
    await handler(makeRequest({ sessionId: SESSION_ID }), okRes)
    assert.equal(okRes.status, 200)
    assert.equal(JSON.parse(okRes.body).ok, true)

    const badRes = makeResponse()
    await handler(makeRequest({ sessionId: SESSION_ID }, 'text/plain'), badRes)
    assert.equal(badRes.status, 415)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('记忆条目清理：整文件清空全局与 KEY，用户/每日/项目按时间窗', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-session-delete-memory-'))
  const memories = join(home, 'memories')
  const cwd = 'D:\\demo\\proj'
  const hash = createHash('sha1').update(cwd).digest('hex').slice(0, 12)
  await mkdir(join(memories, 'daily'), { recursive: true })
  await mkdir(join(memories, 'projects', hash), { recursive: true })
  await writeFile(
    join(memories, 'MEMORY.md'),
    ['[2026-10-26] old', '[2026-10-31] target-day', '[2026-11-01] tomorrow'].join('\n§\n') + '\n',
    'utf8',
  )
  await writeFile(join(memories, 'USER.md'), '[2026-10-31] target-day user\n', 'utf8')
  await writeFile(
    join(memories, 'daily', '2026-10-31.md'),
    ['[10:00] early', '[12:00] target', '[14:00] late'].join('\n§\n') + '\n',
    'utf8',
  )
  await writeFile(
    join(memories, 'projects', hash, 'MEMORY.md'),
    ['[2026-10-31 10:30] early', '[2026-10-31 12:30] target', '[2026-10-31 14:30] late'].join('\n§\n') + '\n',
    'utf8',
  )
  await writeFile(join(memories, 'projects', hash, 'KEY.md'), 'key facts\n', 'utf8')

  const start = new Date(2026, 9, 31, 11, 0, 0).getTime()
  const end = new Date(2026, 9, 31, 13, 0, 0).getTime()
  const counts = await _internal.purgeSessionMemory(home, { cwd, startedAt: start, endedAt: end })
  assert.deepEqual(counts, { global: 3, user: 1, daily: 1, project: 1, key: 1 })

  // 全局整文件清空
  assert.equal(await readFile(join(memories, 'MEMORY.md'), 'utf8'), '')

  assert.equal(await readFile(join(memories, 'USER.md'), 'utf8'), '')

  const dailyText = await readFile(join(memories, 'daily', '2026-10-31.md'), 'utf8')
  assert.match(dailyText, /10:00/)
  assert.doesNotMatch(dailyText, /12:00/)
  assert.match(dailyText, /14:00/)

  const projectText = await readFile(join(memories, 'projects', hash, 'MEMORY.md'), 'utf8')
  assert.match(projectText, /10:30/)
  assert.doesNotMatch(projectText, /12:30/)
  assert.match(projectText, /14:30/)

  assert.equal(await readFile(join(memories, 'projects', hash, 'KEY.md'), 'utf8'), '')
})

test('记忆轨判定：只清 memory 工具真正写过的轨', async () => {
  const start = new Date(2026, 9, 31, 23, 0, 0).getTime()
  const events = [
    { type: 'tool/call', data: { name: 'memory', arguments: { action: 'add', target: 'memory', content: 'x' } } },
    {
      type: 'tool/call',
      data: { name: 'memory', arguments: JSON.stringify({ action: 'add', entries: [{ target: 'daily', content: 'y' }] }) },
    },
    { type: 'tool/call', data: { name: 'bash', arguments: { command: 'ls' } } },
    { type: 'turn/end', time: start + 60_000 },
  ]
  const live = { header: { createdAt: start, cwd: 'D:\\demo' }, snapshotEvents: () => events }
  const ctx = { get: (name) => (name === 'sessions' ? { get: () => live } : undefined) }
  const window = await _internal.resolveSessionMemoryWindow(ctx, 'session-11111111-2222-3333-4444-555555555555')
  assert.deepEqual(window.tracks.sort(), ['daily', 'global'])
  assert.equal(window.startedAt, start)
  assert.equal(window.endedAt, start + 60_000)
})

test('记忆条目清理：写过任意一轨就清空全局并按时窗清每日/项目', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-session-delete-tracks-'))
  const memories = join(home, 'memories')
  await mkdir(join(memories, 'daily'), { recursive: true })
  await writeFile(join(memories, 'MEMORY.md'), '[2026-10-31] keep me\n', 'utf8')
  await writeFile(join(memories, 'daily', '2026-10-31.md'), '[12:00] remove me\n', 'utf8')
  const start = new Date(2026, 9, 31, 11, 0, 0).getTime()
  const end = new Date(2026, 9, 31, 13, 0, 0).getTime()
  const counts = await _internal.purgeSessionMemory(home, { cwd: null, startedAt: start, endedAt: end, tracks: ['daily'] })
  assert.deepEqual(counts, { global: 1, user: 0, daily: 1, project: 0, key: 0 })
  assert.equal(await readFile(join(memories, 'MEMORY.md'), 'utf8'), '')
  assert.equal(await readFile(join(memories, 'daily', '2026-10-31.md'), 'utf8'), '')
})

test('删除会话会整文件清空全局、按时间窗清每日/项目条目', async () => {
  const { home, sessionDir } = await makeHome()
  const memories = join(home, 'memories')
  const cwd = 'D:\\tmp\\demo'
  const hash = createHash('sha1').update(cwd).digest('hex').slice(0, 12)
  await mkdir(join(memories, 'daily'), { recursive: true })
  await mkdir(join(memories, 'projects', hash), { recursive: true })
  await writeFile(join(memories, 'MEMORY.md'), '[2026-10-26] old\n§\n[2026-10-31] target\n', 'utf8')
  await writeFile(join(memories, 'daily', '2026-10-31.md'), '[10:00] early\n§\n[12:00] target\n', 'utf8')
  await writeFile(
    join(memories, 'projects', hash, 'MEMORY.md'),
    '[2026-10-31 10:30] early\n§\n[2026-10-31 12:30] target\n',
    'utf8',
  )

  const start = new Date(2026, 9, 31, 11, 0, 0).getTime()
  const end = new Date(2026, 9, 31, 13, 0, 0).getTime()
  const events = [
    { type: 'tool/call', data: { name: 'memory', arguments: { action: 'add', target: 'memory', content: 'x' } } },
    { type: 'tool/call', data: { name: 'memory', arguments: { action: 'add', target: 'daily', content: 'y' } } },
    { type: 'tool/call', data: { name: 'memory', arguments: { action: 'add', target: 'project', content: 'z' } } },
    { type: 'turn/end', time: end },
  ]
  const live = {
    id: SESSION_ID,
    header: { createdAt: start, cwd },
    seq: events.length,
    snapshotEvents: () => events,
  }
  const sessions = {
    get: (id) => (id === SESSION_ID ? live : undefined),
    list: () => [live],
  }
  const ctx = {
    get: (name) => {
      if (name === 'sessions') return sessions
      if (name === 'agents') return { get: () => undefined }
      return undefined
    },
  }
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const report = await deleteSession(ctx, SESSION_ID)
    assert.equal(report.forgotten, true)
    assert.deepEqual(report.memoryEntries, { global: 2, user: 0, daily: 1, project: 1, key: 0 })
    assert.equal(existsSync(sessionDir), false)
    assert.equal(await readFile(join(memories, 'MEMORY.md'), 'utf8'), '')
    
    assert.doesNotMatch(await readFile(join(memories, 'daily', '2026-10-31.md'), 'utf8'), /12:00/)
    assert.doesNotMatch(await readFile(join(memories, 'projects', hash, 'MEMORY.md'), 'utf8'), /12:30/)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

function makeRequest(body, contentType = 'application/json') {
  const buffer = Buffer.from(JSON.stringify(body))
  return {
    method: 'POST',
    url: '/session-delete/api/delete',
    headers: { 'content-type': contentType },
    async *[Symbol.asyncIterator]() {
      yield buffer
    },
  }
}

function makeResponse() {
  return {
    status: 0,
    body: '',
    writeHead(status) {
      this.status = status
    },
    end(text) {
      this.body = String(text)
    },
  }
}
