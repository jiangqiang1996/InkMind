// 发布工作流 ref 校验（release-on-main.yml 的 verify 作业调用）：
// 正式 Tag 只允许 vX.Y.Z（与 package.json 版本一致）且必须位于 main 分支历史内；
// 分支触发只允许 main（develop 走日常 CI，不得触发打包发布）。失败一律非零退出。
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const RELEASE_TAG_RE = /^v\d+\.\d+\.\d+$/

/**
 * 校验发布 ref 与 package.json 版本/分支策略是否一致，返回中文问题列表（空数组 = 通过）。
 * @param {{ refType: string, refName: string, packageVersion: string, tagOnMain?: boolean | null }} input
 */
export function validateReleaseRef({ refType, refName, packageVersion, tagOnMain = null }) {
  const problems = []
  if (refType === 'tag') {
    if (!RELEASE_TAG_RE.test(refName)) {
      problems.push(`正式 Tag 必须为 vX.Y.Z 形态：${refName}`)
    }
    if (refName !== `v${packageVersion}`) {
      problems.push(`Tag ${refName} 与 package.json 版本 v${packageVersion} 不一致`)
    }
    if (tagOnMain !== true) {
      problems.push(`Tag ${refName} 不在 main 分支历史内（正式 Tag 只允许在 main 创建）`)
    }
    return problems
  }
  if (refType === 'branch') {
    if (refName !== 'main') problems.push(`发布工作流只允许从 main 分支触发：${refName}`)
    return problems
  }
  problems.push(`无法识别的发布 ref 类型：${refType || '(空)'}`)
  return problems
}

/** Tag 提交是否位于 origin/main 历史内（merge-base 退出码 1 = 不在历史内，其余错误原样抛出） */
function tagCommitOnMain() {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', 'HEAD', 'origin/main'], { cwd: ROOT, stdio: 'ignore' })
    return true
  } catch (error) {
    if (error && typeof error === 'object' && 'status' in error && error.status === 1) return false
    throw new Error(`无法验证 Tag 是否位于 main 历史：${error instanceof Error ? error.message : String(error)}`)
  }
}

async function main() {
  const packageJson = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const packageVersion = packageJson?.version
  if (typeof packageVersion !== 'string' || !packageVersion) throw new Error('package.json 缺少 version 字段')
  const refType = process.env.GITHUB_REF_TYPE ?? ''
  const refName = process.env.GITHUB_REF_NAME ?? ''
  const tagOnMain = refType === 'tag' ? tagCommitOnMain() : null
  const problems = validateReleaseRef({ refType, refName, packageVersion, tagOnMain })
  if (problems.length > 0) {
    for (const problem of problems) console.error(`[release-check] ✖ ${problem}`)
    process.exit(1)
  }
  console.log(`[release-check] ✓ ${refType}:${refName} 与 package.json v${packageVersion} 校验通过`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
