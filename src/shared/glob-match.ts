// glob → RegExp 的单一真源：流水线工作集 `{ kind: 'files'; baseDir; match }`（main/pipeline/security）
// 与编辑器搜索 File mask（main/fs/search-ops）共用同一语义。
// 两处历史上各有一份实现且 `?` 语义分歧（一个跨分隔符一个不跨）——统一为：
//   `*` 跨分隔符（`*.txt` 命中任意深度下的同名文件）
//   `?` 单字符且不跨分隔符（「单字符」的字面语义；跨 `/` 的 `?` 没有合理用例）
// 其余字符逐字转义（不当作正则模式），整串锚定。
import { escapeRegExp } from './search-regex.js'

export function globToRegExp(match: string): RegExp {
  let source = '^'
  for (const char of match) {
    if (char === '*') source += '.*'
    else if (char === '?') source += '[^/]'
    else source += escapeRegExp(char)
  }
  return new RegExp(`${source}$`)
}
