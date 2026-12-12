// 画布右键菜单定位（思维导图 / 角色关系图 / 时间轴共用）：
// 菜单是画布容器内的 absolute 元素，容器 overflow:hidden——靠近右/下缘时不做钳制，
// 菜单后半截会被裁掉且无法滚动到（「对 AI 下指令」等末项点不到）。
// 尺寸与边距真源 defaults/constants.json ui.contextMenu 段；纯函数便于单测。
import { C } from '@shared/app-config'

interface MenuContainerSize {
  width: number
  height: number
}

interface MenuPosition {
  x: number
  y: number
}

/** 把容器内坐标钳制到「整张菜单可见」的范围（容器小于菜单时贴左上边缘，至少留 margin） */
export function clampMenuPosition(x: number, y: number, itemCount: number, container: MenuContainerSize): MenuPosition {
  const config = C().ui.contextMenu
  const menuWidth = config.widthPx
  const menuHeight = itemCount * config.itemHeightPx + config.paddingYpx * 2
  const maxX = container.width - menuWidth - config.marginPx
  const maxY = container.height - menuHeight - config.marginPx
  return {
    x: Math.max(config.marginPx, Math.min(x, maxX)),
    y: Math.max(config.marginPx, Math.min(y, maxY)),
  }
}
