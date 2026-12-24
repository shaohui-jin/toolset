/**
 * 拦住文档级 Ctrl+A。
 *
 * 焦点在输入框里时交给浏览器，只选这个框。
 * 焦点或选区落在结果、日志、详情里时，只选这一块。
 * 其余情况直接取消，避免侧栏和标题被整页选中。
 */

const PANE = 'pre:not(.se-layer), .split-detail, .notice, .proj-dpath, .tree-cmd, .clip-text'

function isEditable(el: Element | null): boolean {
  if (el instanceof HTMLTextAreaElement) return !el.disabled
  if (el instanceof HTMLInputElement) {
    if (el.disabled) return false
    return !['button', 'checkbox', 'radio', 'file', 'range', 'submit', 'reset'].includes(el.type)
  }
  return el instanceof HTMLElement && el.isContentEditable
}

function paneFrom(node: Node | null): HTMLElement | null {
  const el = node instanceof Element ? node : (node?.parentElement ?? null)
  const pane = el?.closest(PANE)
  return pane instanceof HTMLElement ? pane : null
}

function currentPane(): HTMLElement | null {
  const active = document.activeElement
  if (active instanceof HTMLElement) {
    const fromActive = active.closest(PANE)
    if (fromActive instanceof HTMLElement) return fromActive
  }
  return paneFrom(window.getSelection()?.anchorNode ?? null)
}

function selectPane(pane: HTMLElement): void {
  const range = document.createRange()
  range.selectNodeContents(pane)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
}

export function installSelectAllGuard(): () => void {
  const onKeydown = (event: KeyboardEvent): void => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return
    if (event.key.toLowerCase() !== 'a') return
    if (isEditable(document.activeElement)) return

    event.preventDefault()
    const pane = currentPane()
    if (pane) selectPane(pane)
    else window.getSelection()?.removeAllRanges()
  }

  window.addEventListener('keydown', onKeydown)
  return () => window.removeEventListener('keydown', onKeydown)
}
