/**
 * dsh-session-delete — 浏览器半端
 * ============================================================================
 * 在侧栏会话行的「...」（ellipsis）菜单里追加一项「删除对话」：
 *
 *   · 挂在官方 slot `sidebar.workspaces.session.menu.item`（order 500，
 *     排在归档 / 复制会话 ID 之后），因此只在用户点开「...」后出现；
 *   · 点选后弹确认框（`shell.overlay` slot + 官方 Modal / Button），
 *     明确告知会永久删除聊天记录、会话文件与会话级记忆；
 *   · 确认后 POST /session-delete/api/delete，由宿主删除文件并解绑工作区，
 *     侧栏通过 workspace/follow 自动刷新；
 *   · 若该对话仍在内存里（写句柄没释放），宿主返回 `deferred: true`：
 *     侧栏立即移除，文件登记为下次启动应用时补删，这里用第二个弹窗说明。
 *
 * 这是 client bundle（不是 ESM），走 DSH 的 __ModuleLoader__ 约定。
 * ============================================================================
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-delete',
  factory: (require) => {
    const React = require('react')
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives')
    const { Button, IconTrashOutlineRegular, MenuItemButton, Modal } = primitives

    // ── 一个极小的模块级 store：菜单项发起请求，overlay 弹窗消费 ──────────
    const EMPTY = Object.freeze({ request: null, status: 'idle', error: null, notice: null })
    /**
     * @type {{
     *   request: { sessionId: string, title: string } | null,
     *   status: 'idle' | 'confirm' | 'deleting' | 'done',
     *   error: string | null,
     *   notice: string | null,
     * }}
     */
    let state = EMPTY
    const listeners = new Set()

    function emit() {
      for (const listener of listeners) {
        try {
          listener()
        } catch {
          /* 单个订阅者出错不应影响其他订阅者 */
        }
      }
    }

    function subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }

    function getSnapshot() {
      return state
    }

    function requestDelete(sessionId, title) {
      if (typeof sessionId !== 'string' || sessionId === '') return
      state = {
        request: { sessionId, title: typeof title === 'string' ? title : '' },
        status: 'confirm',
        error: null,
        notice: null,
      }
      emit()
    }

    function reset() {
      if (state.status === 'deleting') return
      state = EMPTY
      emit()
    }

    async function confirmDelete() {
      if (state.request === null || state.status === 'deleting') return
      const { sessionId, title } = state.request
      state = { ...state, status: 'deleting', error: null }
      emit()
      try {
        const response = await fetch('/session-delete/api/delete', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ sessionId, title }),
        })
        let data = null
        try {
          data = await response.json()
        } catch {
          data = null
        }
        if (!response.ok || data === null || data.ok !== true) {
          throw new Error(data?.error ?? `删除失败（HTTP ${response.status}）`)
        }
        const mem = data.memoryEntries ?? {}
        const memParts = []
        if ((mem.global ?? 0) > 0) memParts.push(`全局 ${mem.global} 条`)
        if ((mem.user ?? 0) > 0) memParts.push(`用户 ${mem.user} 条`)
        if ((mem.daily ?? 0) > 0) memParts.push(`每日 ${mem.daily} 条`)
        if ((mem.project ?? 0) > 0) memParts.push(`项目 ${mem.project} 条`)
        if ((mem.key ?? 0) > 0) memParts.push(`关键 ${mem.key} 条`)
        const memSummary = memParts.length > 0 ? `记忆已删除：${memParts.join('、')}。` : '未检测到该对话写入的记忆条目。'
        if (data.deferred === true) {
          state = {
            request: null,
            status: 'done',
            error: null,
            notice: `已删除对话。${memSummary}该对话仍处于打开状态，会话日志文件已登记，下次启动应用时会自动彻底清理。`,
          }
          emit()
        } else {
          state = {
            request: null,
            status: 'done',
            error: null,
            notice: `已删除对话。${memSummary}`,
          }
          emit()
        }
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('dsh-session-delete:deleted', { detail: { sessionId, report: data } }))
        }
      } catch (error) {
        state = { ...state, status: 'confirm', error: error instanceof Error ? error.message : String(error) }
        emit()
      }
    }

    // ── 「...」菜单里的删除项 ─────────────────────────────────────────────
    function DeleteSessionMenuItem(props) {
      const openState = typeof props.useMenuOpenState === 'function' ? props.useMenuOpenState() : null
      const closeMenu = () => {
        try {
          openState?.[1]?.(false)
        } catch {
          /* slot 卸载后 hook 可能已失效 */
        }
      }
      return React.createElement(
        MenuItemButton,
        {
          icon: React.createElement(IconTrashOutlineRegular, { size: 14 }),
          onSelect: () => {
            closeMenu()
            requestDelete(props.sessionId, props.displayTitle)
          },
        },
        '删除对话',
      )
    }

    // ── 确认 / 执行 / 待清理说明弹窗 ─────────────────────────────────────
    function DeleteSessionDialog() {
      const snapshot = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

      if (snapshot.status === 'done') {
        return React.createElement(
          Modal,
          {
            open: true,
            onClose: reset,
            closeLabel: '关闭',
            title: '已删除对话',
            description: snapshot.notice,
            footer: React.createElement(Button, { variant: 'outline', onClick: reset }, '知道了'),
          },
          null,
        )
      }

      if (snapshot.request === null) return null
      const busy = snapshot.status === 'deleting'
      const title = snapshot.request.title === '' ? '未命名对话' : snapshot.request.title
      const description = `将永久删除「${title}」的聊天记录、会话文件，以及该对话写入的记忆条目（全局/关键整文件清空，用户/项目/每日按时间窗），无法恢复。`

      const body =
        snapshot.error === null
          ? null
          : React.createElement(
              'div',
              {
                role: 'alert',
                style: {
                  color: 'var(--dsw-alias-state-error-primary, #d33)',
                  fontSize: 12,
                  lineHeight: 1.6,
                  whiteSpace: 'pre-wrap',
                  marginTop: 8,
                },
              },
              snapshot.error,
            )

      return React.createElement(
        Modal,
        {
          open: true,
          onClose: busy ? () => {} : reset,
          closeLabel: '关闭',
          title: '删除对话',
          description,
          footer: React.createElement(
            React.Fragment,
            null,
            React.createElement(Button, { variant: 'outline', disabled: busy, onClick: reset }, '取消'),
            React.createElement(
              Button,
              {
                variant: 'outline',
                disabled: busy,
                onClick: confirmDelete,
                style: busy ? undefined : { color: 'var(--dsw-alias-state-error-primary, #d33)' },
              },
              busy ? '正在删除…' : '删除',
            ),
          ),
        },
        body,
      )
    }

    // ── Cordis 客户端插件入口 ────────────────────────────────────────────
    const inject = ['slots']

    function apply(ctx) {
      ctx.effect(
        () =>
          ctx.slots.inject('sidebar.workspaces.session.menu.item', () =>
            ctx.slots.register(
              {
                name: 'sidebar.workspaces.session.menu.item',
                id: 'delete-session',
                order: 500,
              },
              DeleteSessionMenuItem,
            ),
          ),
        'dsh-session-delete: menu item',
      )
      ctx.effect(
        () =>
          ctx.slots.inject('shell.overlay', () =>
            ctx.slots.register(
              {
                name: 'shell.overlay',
                id: 'delete-session-dialog',
              },
              DeleteSessionDialog,
            ),
          ),
        'dsh-session-delete: confirm dialog',
      )
    }

    return { inject, apply }
  },
})
