// 「读取文件文本；不存在返回 null」的唯一实现：写入基线与委派写前比较共用。
// ENOENT 是正常语义（目标尚未创建），其余 IO 错误必须原样上抛——权限/句柄问题不能被
// 伪装成「文件不存在」后继续写入，否则会拿空基线覆盖真实内容。
import { readFile } from 'node:fs/promises'

/** 读取 UTF-8 文本；ENOENT 返回 null，其余错误交给调用方（可选 onError 留痕后仍上抛） */
export async function readTextIfExists(
  path: string,
  onError?: (error: unknown) => void,
): Promise<string | null> {
  try {
    return await readFile(path, 'utf-8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    onError?.(error)
    throw error
  }
}
