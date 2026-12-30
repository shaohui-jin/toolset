/** 桌面收纳盒自绘菜单的条目结构（App 拼装、Menu 只负责展示与点选）。 */
export interface BoxMenuItem {
  id: string
  label: string
  danger?: boolean
  disabled?: boolean
  divider?: boolean
}
