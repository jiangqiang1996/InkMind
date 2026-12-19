// 剧本项目设定读取（主进程）：设计/剧本设定/00-剧本设定.md → 目标区间与大纲分组（x）。
// 读取失败/缺省一律返回 null，由调用方回退全局写作参数；不因设定文件损坏阻断工具调用。
import { join } from 'node:path'
import {
  parseScreenplaySettings,
  screenplaySettingsPath,
  type ScreenplayProjectSettings,
} from '../../shared/screenplay-settings.js'
import { readTextIfExists } from '../fs/read-text.js'

export type { ScreenplayProjectSettings } from '../../shared/screenplay-settings.js'

export async function loadScreenplayProjectSettings(cwd: string): Promise<ScreenplayProjectSettings | null> {
  try {
    const rel = screenplaySettingsPath()
    const content = await readTextIfExists(join(cwd, ...rel.split('/')))
    return content === null ? null : parseScreenplaySettings(content)
  } catch {
    return null
  }
}
