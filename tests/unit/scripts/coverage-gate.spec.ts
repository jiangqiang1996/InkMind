// 覆盖率门禁脚本（scripts/test/coverage-gate.mjs）直接行为测试：
// 通过子进程在独立临时仓库副本周界（自带最小 vitest.config.ts + 源文件 + summary）验证
// 「通过 / 缺文件 / 未达 100% 无豁免 / 豁免超限」四条 fail-closed 分支，不依赖真实全量覆盖率产物。
import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const GATE_SCRIPT = resolve(process.cwd(), 'scripts', 'test', 'coverage-gate.mjs')

interface FakeFileSummary {
  lines: { total: number; covered: number; pct: number }
  functions: { total: number; covered: number; pct: number }
}

function fileSummary(lineMiss = 0, fnMiss = 0): FakeFileSummary {
  return {
    lines: { total: 10, covered: 10 - lineMiss, pct: lineMiss === 0 ? 100 : (10 - lineMiss) * 10 },
    functions: { total: 4, covered: 4 - fnMiss, pct: fnMiss === 0 ? 100 : (4 - fnMiss) * 25 },
  }
}

function setupRepo(options: { withFile?: boolean; exempt?: unknown } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'inkmind-gate-'))
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 1\n', 'utf-8')
  if (options.withFile !== false) {
    // 预期文件集：src/**/*.ts；exclude 为空
    writeFileSync(join(root, 'vitest.config.ts'), [
      'export default {',
      '  test: {',
      '    coverage: {',
      "      include: ['src/**/*.ts'],",
      '      exclude: [],',
      '    },',
      '  },',
      '}',
      '',
    ].join('\n'), 'utf-8')
  }
  if (options.exempt !== undefined) {
    mkdirSync(join(root, 'scripts', 'test'), { recursive: true })
    writeFileSync(join(root, 'scripts', 'test', 'coverage-exemptions.json'), JSON.stringify(options.exempt), 'utf-8')
  }
  return root
}

function runGate(root: string, summary: unknown) {
  const summaryPath = join(root, 'summary.json')
  writeFileSync(summaryPath, JSON.stringify(summary), 'utf-8')
  return spawnSync(process.execPath, [GATE_SCRIPT, summaryPath], { cwd: root, encoding: 'utf-8', timeout: 30_000 })
}

describe('coverage-gate.mjs fail-closed 行为', () => {
  it('每个预期文件行+函数 100% 时通过', () => {
    const root = setupRepo()
    try {
      const result = runGate(root, {
        total: fileSummary(),
        [join(root, 'src', 'a.ts')]: fileSummary(),
      })
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout + result.stderr).toContain('门禁通过')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('摘要缺失预期文件 → 失败并列出缺失文件', () => {
    const root = setupRepo()
    try {
      const result = runGate(root, {
        total: fileSummary(),
        [join(root, 'src', 'other.ts')]: fileSummary(),
      })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('摘要缺少 1 个预期文件')
      expect(result.stderr).toContain('src/a.ts')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('未达 100% 且无豁免 → 失败；登记豁免且在上限内 → 放行并提示回收', () => {
    const root = setupRepo()
    try {
      const failing = runGate(root, {
        total: fileSummary(1, 0),
        [join(root, 'src', 'a.ts')]: fileSummary(1, 0),
      })
      expect(failing.status).toBe(1)
      expect(failing.stderr).toContain('未达 100%（行+函数）的文件 1 个')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }

    const exemptRoot = setupRepo({
      exempt: {
        reasonMinLength: 40,
        exemptions: [{
          file: 'src/a.ts',
          reason: '测试豁免理由必须达到四十个字符长度以通过清单校验，这里写足四十个字符用于验证门禁行为。',
          maxUncoveredLines: 1,
          maxUncoveredFunctions: 0,
        }],
      },
    })
    try {
      const tolerated = runGate(exemptRoot, {
        total: fileSummary(1, 0),
        [join(exemptRoot, 'src', 'a.ts')]: fileSummary(1, 0),
      })
      expect(tolerated.status, tolerated.stderr).toBe(0)
      expect(tolerated.stderr).toContain('构造不可达豁免 1 个')

      // 缺口超过声明上限：豁免不得掩盖新增未覆盖代码
      const exceeded = runGate(exemptRoot, {
        total: fileSummary(2, 0),
        [join(exemptRoot, 'src', 'a.ts')]: fileSummary(2, 0),
      })
      expect(exceeded.status).toBe(1)
      expect(exceeded.stderr).toContain('超出豁免上限')
    } finally {
      rmSync(exemptRoot, { recursive: true, force: true })
    }
  })
})
