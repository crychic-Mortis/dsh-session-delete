// 客户端半端的契约测试：用桩 React / primitives 验证
//   · bundle 能按 __ModuleLoader__ 约定加载；
//   · apply() 把「删除对话」菜单项和确认弹窗注册到正确 slot；
//   · 点菜单项 → 打开弹窗 → 确认 → 正确 POST 并关闭；
//   · 失败时弹窗展示宿主返回的错误、不关闭。
// 不需要真实浏览器：组件只做 createElement，不触碰 DOM。
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const CLIENT_PATH = new URL('../client.js', import.meta.url)

function makeReact() {
  return {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      const merged = { ...(props ?? {}) }
      if (children.length === 1) merged.children = children[0]
      else if (children.length > 1) merged.children = children
      return { type, props: merged }
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      return getSnapshot()
    },
  }
}

const PRIMITIVES = {
  MenuItemButton: 'MenuItemButton',
  Modal: 'Modal',
  Button: 'Button',
  IconTrashOutlineRegular: 'IconTrashOutlineRegular',
}

async function loadClient() {
  const source = await readFile(CLIENT_PATH, 'utf8')
  let definition = null
  const window = {
    __ModuleLoader__: {
      load(def) {
        definition = def
      },
    },
    dispatchEvent() {},
  }
  // eslint-disable-next-line no-new-func
  new Function('window', source)(window)
  assert.ok(definition, 'client.js 必须注册 __ModuleLoader__ 模块')
  const react = makeReact()
  const module = definition.factory((specifier) => {
    if (specifier === 'react') return react
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return PRIMITIVES
    throw new Error(`unexpected require: ${specifier}`)
  })
  return { definition, module, window }
}

function makeSlotsContext() {
  const entries = []
  const ctx = {
    effect(fn) {
      return fn()
    },
    slots: {
      inject(name, callback) {
        return callback(name)
      },
      register(definition, component) {
        entries.push({ ...definition, component })
        return () => {}
      },
    },
  }
  return { ctx, entries }
}

test('client bundle 注册菜单项与弹窗到正确 slot', async () => {
  const { definition, module } = await loadClient()
  assert.equal(definition.id, 'dsh-session-delete')
  assert.deepEqual(module.inject, ['slots'])

  const { ctx, entries } = makeSlotsContext()
  module.apply(ctx)

  const menu = entries.find((entry) => entry.id === 'delete-session')
  const dialog = entries.find((entry) => entry.id === 'delete-session-dialog')
  assert.ok(menu, '必须有 delete-session 菜单项')
  assert.equal(menu.name, 'sidebar.workspaces.session.menu.item')
  assert.equal(menu.order, 500)
  assert.ok(dialog, '必须有 delete-session-dialog 弹窗')
  assert.equal(dialog.name, 'shell.overlay')
})

test('点「删除对话」→ 弹窗 → 确认 → POST 并关闭', async () => {
  const { module } = await loadClient()
  const { ctx, entries } = makeSlotsContext()
  module.apply(ctx)
  const menu = entries.find((entry) => entry.id === 'delete-session')
  const dialog = entries.find((entry) => entry.id === 'delete-session-dialog')

  let closedWith = null
  const menuElement = menu.component({
    sessionId: 'session-11111111-2222-3333-4444-555555555555',
    displayTitle: '测试对话',
    useMenuOpenState: () => [true, (next) => (closedWith = next)],
  })
  assert.equal(menuElement.type, 'MenuItemButton')
  assert.equal(menuElement.props.children, '删除对话')
  menuElement.props.onSelect()
  assert.equal(closedWith, false, '点选后应关闭「...」菜单')

  const modal = dialog.component()
  assert.equal(modal.type, 'Modal')
  assert.match(modal.props.description, /测试对话/)
  assert.match(modal.props.description, /记忆/)

  let posted = null
  globalThis.fetch = async (url, init) => {
    posted = { url, init, body: JSON.parse(init.body) }
    return { ok: true, status: 200, json: async () => ({ ok: true, deleted: {} }) }
  }
  globalThis.CustomEvent = globalThis.CustomEvent ?? class CustomEvent {
    constructor(type, init) {
      this.type = type
      this.detail = init?.detail
    }
  }
  const footer = modal.props.footer
  const confirmButton = footer.props.children[1]
  await confirmButton.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))

  assert.ok(posted, '确认后必须调用宿主 API')
  assert.equal(posted.url, '/session-delete/api/delete')
  assert.equal(posted.body.sessionId, 'session-11111111-2222-3333-4444-555555555555')
  assert.equal(posted.body.title, '测试对话')
  const done = dialog.component()
  assert.equal(done.type, 'Modal', '成功后应弹出「已删除对话」说明弹窗')
  assert.equal(done.props.title, '已删除对话')
  assert.match(done.props.description, /已删除对话/)
  assert.match(done.props.description, /未检测到该对话写入的记忆条目/)
  assert.equal(done.props.footer.props.children, '知道了')
  done.props.footer.props.onClick()
  assert.equal(dialog.component(), null, '点「知道了」后弹窗关闭')
})

test('宿主返回 deferred 时显示「已删除，重启后补删文件」说明', async () => {
  const { module } = await loadClient()
  const { ctx, entries } = makeSlotsContext()
  module.apply(ctx)
  const menu = entries.find((entry) => entry.id === 'delete-session')
  const dialog = entries.find((entry) => entry.id === 'delete-session-dialog')

  menu.component({ sessionId: 'session-11111111-2222-3333-4444-555555555555', displayTitle: '打开着的对话', useMenuOpenState: () => [true, () => {}] }).props.onSelect()
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, deferred: true, deleted: { sessionDirs: 0 } }),
  })
  const modal = dialog.component()
  await modal.props.footer.props.children[1].props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))

  const done = dialog.component()
  assert.equal(done.type, 'Modal')
  assert.equal(done.props.title, '已删除对话')
  assert.match(done.props.description, /下次启动应用/)
  assert.equal(done.props.footer.props.children, '知道了')
  done.props.footer.props.onClick()
  assert.equal(dialog.component(), null, '点「知道了」后弹窗关闭')
})

test('宿主拒绝（如会话仍打开）时弹窗保持并展示错误', async () => {
  const { module } = await loadClient()
  const { ctx, entries } = makeSlotsContext()
  module.apply(ctx)
  const menu = entries.find((entry) => entry.id === 'delete-session')
  const dialog = entries.find((entry) => entry.id === 'delete-session-dialog')

  menu.component({ sessionId: 'session-11111111-2222-3333-4444-555555555555', displayTitle: '运行中的对话', useMenuOpenState: () => [true, () => {}] }).props.onSelect()
  globalThis.fetch = async () => ({
    ok: false,
    status: 409,
    json: async () => ({ ok: false, code: 'SESSION_RUNNING', error: '该对话正在运行（本轮还没结束），现在删除会写坏日志。' }),
  })
  const modal = dialog.component()
  await modal.props.footer.props.children[1].props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))

  const after = dialog.component()
  assert.ok(after, '失败后弹窗不能消失')
  assert.match(after.props.description, /运行中的对话/)
  assert.equal(after.props.children.type, 'div')
  assert.match(after.props.children.props.children, /正在运行/)
})
