// 内容哈希单一实现：CAS 版本戳（outline/status/status台账）、搜索修订指纹、改名漂移检测、
// 导入镜像台账（Buffer 原始字节）全部经这里取 sha256 十六进制摘要——同职责哈希不得再各抄一份。
import { createHash } from 'node:crypto'

/** 内容哈希（sha256 十六进制）：读入与回写比对共用同一算法。
 *  字符串按 utf8 编码（与默认编码一致），Buffer 按原始字节（导入镜像逐字节台账用）。 */
export function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}
