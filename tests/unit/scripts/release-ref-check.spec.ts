// 发布 ref 校验（scripts/test/release-ref-check.mjs）：Tag 与 package.json 版本一致、
// 正式 Tag 必须落在 main 历史内、分支触发只允许 main；CLI 失败非零退出。
import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { validateReleaseRef } from '../../../scripts/test/release-ref-check.mjs'

const SCRIPT = join(process.cwd(), 'scripts', 'test', 'release-ref-check.mjs')

describe('validateReleaseRef', () => {
  const packageVersion = '2.0.0'

  it('正式 Tag：vX.Y.Z 且与 package.json 版本一致并位于 main 历史内 → 通过', () => {
    expect(validateReleaseRef({ refType: 'tag', refName: 'v2.0.0', packageVersion, tagOnMain: true })).toEqual([])
  })

  it('Tag 形态非法 / 与版本不一致 / 不在 main 历史内分别报错', () => {
    expect(validateReleaseRef({ refType: 'tag', refName: '2.0.0', packageVersion, tagOnMain: true }).join('\n'))
      .toContain('必须为 vX.Y.Z 形态')
    expect(validateReleaseRef({ refType: 'tag', refName: 'v2.0.0-beta.1', packageVersion, tagOnMain: true }).join('\n'))
      .toContain('必须为 vX.Y.Z 形态')
    expect(validateReleaseRef({ refType: 'tag', refName: 'v2.0.1', packageVersion, tagOnMain: true }).join('\n'))
      .toContain('与 package.json 版本 v2.0.0 不一致')
    expect(validateReleaseRef({ refType: 'tag', refName: 'v2.0.0', packageVersion, tagOnMain: false }).join('\n'))
      .toContain('不在 main 分支历史内')
    expect(validateReleaseRef({ refType: 'tag', refName: 'v2.0.0', packageVersion }).join('\n'))
      .toContain('不在 main 分支历史内')
  })

  it('分支触发只允许 main；其它 ref 类型拒绝', () => {
    expect(validateReleaseRef({ refType: 'branch', refName: 'main', packageVersion })).toEqual([])
    expect(validateReleaseRef({ refType: 'branch', refName: 'develop', packageVersion }).join('\n'))
      .toContain('只允许从 main 分支触发')
    expect(validateReleaseRef({ refType: '', refName: '', packageVersion }).join('\n'))
      .toContain('无法识别的发布 ref 类型')
    expect(validateReleaseRef({ refType: 'pull_request', refName: '1', packageVersion }).join('\n'))
      .toContain('无法识别的发布 ref 类型')
  })
})

describe('release-ref-check CLI', () => {
  it('main 分支通过 exit 0；非 main 分支失败 exit 1 并输出中文原因', () => {
    const ok = spawnSync(process.execPath, [SCRIPT], {
      env: { ...process.env, GITHUB_REF_TYPE: 'branch', GITHUB_REF_NAME: 'main' },
      encoding: 'utf8',
    })
    expect(ok.status).toBe(0)
    expect(ok.stdout).toContain('校验通过')

    const failed = spawnSync(process.execPath, [SCRIPT], {
      env: { ...process.env, GITHUB_REF_TYPE: 'branch', GITHUB_REF_NAME: 'develop' },
      encoding: 'utf8',
    })
    expect(failed.status).toBe(1)
    expect(failed.stderr).toContain('只允许从 main 分支触发')
  })
})
