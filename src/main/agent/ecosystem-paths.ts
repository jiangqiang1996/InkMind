// dsh 主目录解析（官方 @deepseek-ai/dsh-home-paths 单一真源）：DSH_HOME 非空优先，
// 否则用户主目录下的 .dsh。用户插件安装目录（<dsh 主目录>/plugins）挂在它下面。
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'

/** dsh 主目录（官方 @deepseek-ai/dsh-home-paths 解析）：DSH_HOME 非空优先，否则用户主目录下的 .dsh */
export function dshHomeDir(): string {
  return resolveDshHome()
}
