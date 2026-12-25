// 真实模型测试车道的开发工具（scripts/test/real-model-lane.mjs）契约。
//
// 四条承重面：
//   1. 解析——最小 dotenv（注释 / export 前缀 / 配对引号 / 重复键覆盖 / 无 = 行跳过）
//   2. 映射——real-model.env → 测试进程环境变量；只允许 provider，地址与模型固定
//   3. 免费约束——主测模型逐字匹配指定免费档，自定义档位不得配置付费模型
//   4. 掩码——凭据值永不完整出现在终端与日志
//
// 本 spec 落在 tests/unit 下（vitest include 口径内）；被 import 时不触发 main
// （脚本按 process.argv[1] 判定直接执行），故测试进程不会 fork npm。
import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const SCRIPT = join(process.cwd(), 'scripts', 'test', 'real-model-lane.mjs')
// 真实模型配置含本机凭据且被 .gitignore 排除，CI/干净克隆中没有该文件
const REAL_MODEL_ENV_FILE = join(process.cwd(), 'tests', 'real-model.env')

interface TestReportVerdict { ok: boolean; reason: string }

interface RealModelLaneModule {
  REAL_MODEL_TEXT_BASE_URL: string
  REAL_MODEL_TEXT_MODEL_ID: string
  REAL_MODEL_ENV_MAP: Array<{ key: string; target: string; required: boolean; requiredForProvider?: boolean }>
  parseRealModelEnv: (text: string) => Map<string, string>
  maskSecret: (value: string) => string
  isExplicitlyFreeTextModel: (value: string) => boolean
  realModelLaneVariables: (vars: Map<string, string>) => { env: Record<string, string>; missing: string[] }
  renderSummary: (vars: Map<string, string>, env: Record<string, string>) => string
  buildTestReportOptions: (scriptName: string, reportPath: string) => { runner: 'vitest' | 'playwright'; args: string[]; env: Record<string, string> } | null
  validateTestExecutionReport: (runner: string, report: unknown) => TestReportVerdict
  checkTestExecutionReport: (runner: string, reportPath: string) => TestReportVerdict
  resolveTestLaneExitCode: (exitCode: number, reportResult: TestReportVerdict | null) => number
  summarizeTestReportFailures: (runner: string, reportPath: string) => string[]
}

const lane = await import(pathToFileURL(SCRIPT).href) as RealModelLaneModule

describe('real-model.env 解析', () => {
  it('KEY=VALUE、注释、空行、export 前缀与配对引号', () => {
    const parsed = lane.parseRealModelEnv([
      '# 注释行',
      '',
      'REAL_MODEL_TARGET=provider',
      'REAL_MODEL_TEXT_BASE_URL=https://api.example.cn/v1',
      'export REAL_MODEL_TEXT_API_KEY="sk-quoted"',
      "REAL_MODEL_TEXT_MODEL_ID='deepseek-v4.1-flash-free'",
      '   ',
    ].join('\n'))
    expect(parsed.get('REAL_MODEL_TARGET')).toBe('provider')
    expect(parsed.get('REAL_MODEL_TEXT_BASE_URL')).toBe('https://api.example.cn/v1')
    expect(parsed.get('REAL_MODEL_TEXT_API_KEY')).toBe('sk-quoted')
    expect(parsed.get('REAL_MODEL_TEXT_MODEL_ID')).toBe('deepseek-v4.1-flash-free')
    expect(parsed.size).toBe(4)
  })

  it('无 = 行与非法键名跳过（不把说明行当配置）', () => {
    const parsed = lane.parseRealModelEnv([
      '文本模型接口文档：',
      'https://www.agnes-ai.cn/zh-Hans/docs/agnes-25-flash',
      '1BAD=x',
      '=novalue',
      'GOOD=1',
    ].join('\n'))
    expect([...parsed.keys()]).toEqual(['GOOD'])
  })

  it('重复键后者覆盖（同文件内改值即改行为，不需要删旧行）', () => {
    expect(lane.parseRealModelEnv('K=first\nK=second').get('K')).toBe('second')
  })

  it('值中的 = 与 # 保留（URL 查询串不被截断）', () => {
    expect(lane.parseRealModelEnv('K=https://x.cn/v1?a=1&b=2#frag').get('K')).toBe('https://x.cn/v1?a=1&b=2#frag')
  })

  it('CRLF 与行首尾空白归一（Windows 编辑器保存不受影响）', () => {
    expect(lane.parseRealModelEnv('K=v\r\n  J =  w  \r\n').get('K')).toBe('v')
    expect(lane.parseRealModelEnv('K=v\r\n  J =  w  \r\n').get('J')).toBe('w')
  })
})

describe('键映射', () => {
  it('映射表是 real-model.env 到测试环境变量的唯一真源，且目标名与消费方一致', () => {
    const targets = new Set(lane.REAL_MODEL_ENV_MAP.map(item => item.target))
    // 目标名必须与消费方 grep 结果逐字一致（改测试侧 env 名必须同步改这里）
    for (const name of [
      'INKMIND_TEST_MODEL_TARGET',
      'INKMIND_TEST_LLM_BASE_URL',
      'INKMIND_TEST_LLM_API_KEY',
      'INKMIND_TEST_LLM_MODEL_ID',
      'INKMIND_TEST_LLM_API',
      'INKMIND_TEST_CUSTOM_BASE_URL',
      'INKMIND_TEST_CUSTOM_API_KEY',
      'INKMIND_TEST_CUSTOM_MODEL_ID',
      'INKMIND_TEST_CUSTOM_API',
      'INKMIND_TEST_CUSTOM_HEADERS',
      'INKMIND_COVER_TEST_BASE_URL',
      'INKMIND_COVER_TEST_API_KEY',
      'INKMIND_COVER_TEST_MODEL',
      'INKMIND_COVER_TEST_TEXT_MODEL',
    ]) {
      expect(targets.has(name), `映射表缺少 ${name}`).toBe(true)
    }
  })

  it('缺省目标为 provider，未配置文本两项时 fail-closed', () => {
    const { env, missing } = lane.realModelLaneVariables(new Map())
    expect(missing).toEqual(['REAL_MODEL_TEXT_BASE_URL', 'REAL_MODEL_TEXT_MODEL_ID'])
    expect(env.INKMIND_TEST_MODEL_TARGET).toBe('provider')
  })

  it('mock 与已退役的免费通道目标一律拒绝', () => {
    for (const target of ['mock', 'free-1', 'free-2']) {
      const { env, missing } = lane.realModelLaneVariables(new Map([['REAL_MODEL_TARGET', target]]))
      expect(missing).toEqual([`REAL_MODEL_TARGET=${target} 非法（真实模型车道只允许 provider；禁止 mock 与付费模型）`])
      expect(env.INKMIND_TEST_MODEL_TARGET).toBe(target)
    }
  })

  it('provider 车道要求地址与模型两项（Key 可留空：本机免密网关），缺失即 fail-closed', () => {
    const { env, missing } = lane.realModelLaneVariables(new Map([
      ['REAL_MODEL_TARGET', 'provider'],
      ['REAL_MODEL_TEXT_BASE_URL', 'http://127.0.0.1:3425/v1'],
    ]))
    expect(missing).toEqual(['REAL_MODEL_TEXT_MODEL_ID'])
    // 已配置的项照常成形（missing 才是 fail-closed 依据），但整次运行必须被拒
    expect(env.INKMIND_TEST_MODEL_TARGET).toBe('provider')
    expect(env.INKMIND_TEST_LLM_BASE_URL).toBe('http://127.0.0.1:3425/v1')
  })

  it('provider 车道 Key 留空照常注入配置（免密端点匿名请求）', () => {
    const { env, missing } = lane.realModelLaneVariables(new Map([
      ['REAL_MODEL_TARGET', 'provider'],
      ['REAL_MODEL_TEXT_BASE_URL', 'http://127.0.0.1:3425/v1'],
      ['REAL_MODEL_TEXT_MODEL_ID', lane.REAL_MODEL_TEXT_MODEL_ID],
    ]))
    expect(missing).toEqual([])
    expect(env.INKMIND_TEST_LLM_MODEL_ID).toBe(lane.REAL_MODEL_TEXT_MODEL_ID)
    expect('INKMIND_TEST_LLM_API_KEY' in env).toBe(false)
  })

  it('配置齐备时逐项注入，空白值等同未配置', () => {
    const vars = new Map([
      ['REAL_MODEL_TARGET', 'provider'],
      ['REAL_MODEL_TEXT_BASE_URL', 'http://127.0.0.1:3425/v1'],
      ['REAL_MODEL_TEXT_API_KEY', 'sk-test'],
      ['REAL_MODEL_TEXT_MODEL_ID', lane.REAL_MODEL_TEXT_MODEL_ID],
      ['REAL_MODEL_COVER_TEXT_MODEL_ID', 'agnes-2.5-flash'],
      ['REAL_MODEL_IMAGE_MODEL_ID', '   '],
    ])
    const { env, missing } = lane.realModelLaneVariables(vars)
    expect(missing).toEqual([])
    expect(env.INKMIND_TEST_MODEL_TARGET).toBe('provider')
    expect(env.INKMIND_TEST_LLM_BASE_URL).toBe('http://127.0.0.1:3425/v1')
    expect(env.INKMIND_TEST_LLM_API_KEY).toBe('sk-test')
    expect(env.INKMIND_TEST_LLM_MODEL_ID).toBe(lane.REAL_MODEL_TEXT_MODEL_ID)
    // 封面测试的文本位另立键（须与图像端点同源，不复用文本车道）
    expect(env.INKMIND_COVER_TEST_TEXT_MODEL).toBe('agnes-2.5-flash')
    // 空白值不注入（半配置的图片车道自会 skip，不制造空串环境变量）
    expect('INKMIND_COVER_TEST_MODEL' in env).toBe(false)
  })

  it('缺文本模型时 missing 不重复计入（一键两映射去重）', () => {
    const { missing } = lane.realModelLaneVariables(new Map([
      ['REAL_MODEL_TARGET', 'provider'],
      ['REAL_MODEL_TEXT_BASE_URL', 'http://127.0.0.1:3425/v1'],
      ['REAL_MODEL_TEXT_API_KEY', 'sk-x'],
    ]))
    expect(missing).toEqual(['REAL_MODEL_TEXT_MODEL_ID'])
  })

  it('provider 地址或模型偏离固定目标时 fail-closed', () => {
    for (const baseUrl of ['https://x', 'http://127.0.0.1:3426/v1']) {
      const { missing } = lane.realModelLaneVariables(new Map([
        ['REAL_MODEL_TEXT_BASE_URL', baseUrl],
        ['REAL_MODEL_TEXT_MODEL_ID', lane.REAL_MODEL_TEXT_MODEL_ID],
      ]))
      expect(missing).toEqual(['REAL_MODEL_TEXT_BASE_URL 必须固定为 http://127.0.0.1:3425/v1'])
    }
    for (const model of ['opencode-go/hy4-flash', 'opencode-go/hungerg-free', 'opencode-go/subq-savant-1.4-free', 'minimax-m3.1-flash', 'deepseek-v4.1-flash-free']) {
      const { missing } = lane.realModelLaneVariables(new Map([
        ['REAL_MODEL_TEXT_BASE_URL', 'http://127.0.0.1:3425/v1'],
        ['REAL_MODEL_TEXT_MODEL_ID', model],
      ]))
      expect(missing).toEqual([`REAL_MODEL_TEXT_MODEL_ID 必须固定为 ${lane.REAL_MODEL_TEXT_MODEL_ID}`])
    }
  })

  it('已配置的自定义文本模型也必须免费；未配置仍保持可选语义', () => {
    const base = new Map([
      ['REAL_MODEL_TEXT_BASE_URL', 'http://127.0.0.1:3425/v1'],
      ['REAL_MODEL_TEXT_MODEL_ID', lane.REAL_MODEL_TEXT_MODEL_ID],
    ])
    expect(lane.realModelLaneVariables(base).missing).toEqual([])
    const paid = lane.realModelLaneVariables(new Map([...base, ['CUSTOM_TEXT_MODEL_ID', 'minimax-m3.1-flash']]))
    expect(paid.missing).toEqual(['CUSTOM_TEXT_MODEL_ID 必须明确免费（模型名需以 -free 或 :free 结尾）：minimax-m3.1-flash'])
    const free = lane.realModelLaneVariables(new Map([...base, ['CUSTOM_TEXT_MODEL_ID', 'opencode-go/hungerg-free']]))
    expect(free.missing).toEqual([])
    expect(free.env.INKMIND_TEST_CUSTOM_MODEL_ID).toBe('opencode-go/hungerg-free')
  })

  it('主测模型固定，自定义档位校验免费标识；图片与封面可选档不按名称猜测收费', () => {
    const { env, missing } = lane.realModelLaneVariables(new Map([
      ['REAL_MODEL_TEXT_BASE_URL', 'http://127.0.0.1:3425/v1'],
      ['REAL_MODEL_TEXT_MODEL_ID', lane.REAL_MODEL_TEXT_MODEL_ID],
      ['REAL_MODEL_COVER_TEXT_MODEL_ID', 'agnes-2.5-flash'],
      ['REAL_MODEL_IMAGE_MODEL_ID', 'paid-looking-image-model'],
    ]))
    expect(missing).toEqual([])
    expect(env.INKMIND_TEST_LLM_MODEL_ID).toBe(lane.REAL_MODEL_TEXT_MODEL_ID)
    expect(env.INKMIND_COVER_TEST_TEXT_MODEL).toBe('agnes-2.5-flash')
    expect(env.INKMIND_COVER_TEST_MODEL).toBe('paid-looking-image-model')
    expect(lane.isExplicitlyFreeTextModel(lane.REAL_MODEL_TEXT_MODEL_ID)).toBe(true)
    expect(lane.isExplicitlyFreeTextModel('vendor/model-FREE')).toBe(true)
    expect(lane.isExplicitlyFreeTextModel('vendor/free-model')).toBe(false)
  })
})

describe('凭据掩码', () => {
  it('只暴露前 4 位与长度，完整值不出现在摘要里', () => {
    const secret = 'sk-AtestOnlyFakeMaskingKey000000000000000000000000'
    const masked = lane.maskSecret(secret)
    expect(masked.startsWith('sk-A***')).toBe(true)
    expect(masked).toContain(`长度 ${secret.length}`)
    expect(masked).not.toContain(secret)
    expect(masked).not.toContain(secret.slice(4))
  })

  it('空值给可读占位', () => {
    expect(lane.maskSecret('')).toBe('(空)')
  })

  it('摘要含每个映射项的注入状态；凭据掩码、端点与模型名明文', () => {
    const secret = 'sk-AtestOnlyFakeMaskingKey000000000000000000000000'
    const vars = new Map([
      ['REAL_MODEL_TARGET', 'provider'],
      ['REAL_MODEL_TEXT_BASE_URL', 'http://127.0.0.1:3425/v1'],
      ['REAL_MODEL_TEXT_API_KEY', secret],
      ['REAL_MODEL_TEXT_MODEL_ID', lane.REAL_MODEL_TEXT_MODEL_ID],
    ])
    const headersSecret = 'Bearer super-secret-header-token'
    vars.set('REAL_MODEL_TEXT_HEADERS', JSON.stringify({ Authorization: headersSecret }))
    const { env } = lane.realModelLaneVariables(vars)
    const summary = lane.renderSummary(vars, env)
    expect(summary).toContain('REAL_MODEL_TEXT_API_KEY → INKMIND_TEST_LLM_API_KEY')
    expect(summary).toContain('已注入')
    expect(summary).toContain('未配置')
    expect(summary).toContain('[必填]')
    // 凭据绝不完整出现；端点与模型名不是密钥，明文便于核对
    expect(summary).not.toContain(secret)
    expect(summary).not.toContain(headersSecret)
    expect(summary).toContain('REAL_MODEL_TEXT_HEADERS → INKMIND_TEST_LLM_HEADERS  {"Au***')
    expect(summary).toContain('http://127.0.0.1:3425/v1')
    expect(summary).toContain(lane.REAL_MODEL_TEXT_MODEL_ID)
  })
})

describe('测试执行 JSON 报告', () => {
  it('为已知 Vitest / Playwright npm 脚本构造报告参数，未知脚本不伪装受保护', () => {
    const reportPath = join(tmpdir(), 'inkmind-report.json')
    expect(lane.buildTestReportOptions('test:unit', reportPath)).toEqual({
      runner: 'vitest',
      args: ['--reporter=json', `--outputFile=${reportPath}`],
      env: {},
    })
    expect(lane.buildTestReportOptions('test:e2e', reportPath)).toEqual({
      runner: 'playwright',
      args: ['--reporter=json'],
      env: { PLAYWRIGHT_JSON_OUTPUT_NAME: reportPath },
    })
    expect(lane.buildTestReportOptions('test:real', reportPath)).toBeNull()
  })

  it('Vitest 全 skip 与零用例均 fail-closed；混合通过 + skip 放行', () => {
    expect(lane.validateTestExecutionReport('vitest', { numTotalTests: 3, numPassedTests: 0, numFailedTests: 0 }).ok).toBe(false)
    expect(lane.validateTestExecutionReport('vitest', { numTotalTests: 0, numPassedTests: 0, numFailedTests: 0 }).ok).toBe(false)
    expect(lane.validateTestExecutionReport('vitest', { numTotalTests: 3, numPassedTests: 1, numFailedTests: 0 }).ok).toBe(true)
    expect(lane.validateTestExecutionReport('vitest', { numTotalTests: 3, numPassedTests: 0, numFailedTests: 1 }).ok).toBe(true)
    expect(lane.validateTestExecutionReport('vitest', {}).ok).toBe(false)
  })

  it('Playwright 全 skip 与零用例均 fail-closed；混合通过 + skip 放行，unexpected 保持失败', () => {
    const allSkipped = { stats: { expected: 0, skipped: 3, unexpected: 0 } }
    const mixed = { stats: { expected: 1, skipped: 2, unexpected: 0 } }
    const unexpected = { stats: { expected: 1, skipped: 0, unexpected: 1 } }
    expect(lane.validateTestExecutionReport('playwright', allSkipped).ok).toBe(false)
    expect(lane.validateTestExecutionReport('playwright', { stats: { expected: 0, skipped: 0, unexpected: 0 } }).ok).toBe(false)
    expect(lane.validateTestExecutionReport('playwright', mixed).ok).toBe(true)
    // expected=通过数：通过数与 skipped 相等也是有效执行（曾因 skipped+unexpected === expected 误判零执行）
    expect(lane.validateTestExecutionReport('playwright', { stats: { expected: 2, skipped: 2, unexpected: 0 } }).ok).toBe(true)
    expect(lane.validateTestExecutionReport('playwright', { stats: { expected: 1, skipped: 1, unexpected: 0 } }).ok).toBe(true)
    expect(lane.validateTestExecutionReport('playwright', unexpected).ok).toBe(false)
    expect(lane.validateTestExecutionReport('playwright', {}).ok).toBe(false)
  })

  it('报告缺失或损坏均 fail-closed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'inkmind-real-model-spec-'))
    try {
      expect(lane.checkTestExecutionReport('vitest', join(dir, 'missing.json')).ok).toBe(false)
      const broken = join(dir, 'broken.json')
      writeFileSync(broken, '{broken', 'utf-8')
      expect(lane.checkTestExecutionReport('vitest', broken).ok).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('原子进程原退出码优先，成功进程才接受报告裁决', () => {
    const skipped = { ok: false, reason: '全 skip' }
    expect(lane.resolveTestLaneExitCode(7, skipped)).toBe(7)
    expect(lane.resolveTestLaneExitCode(0, skipped)).toBe(1)
    expect(lane.resolveTestLaneExitCode(0, { ok: true, reason: '已执行' })).toBe(0)
  })

  it('失败取证：Vitest/Playwright JSON 失败用例逐条摘要；缺失或损坏报告返回空', () => {
    const dir = mkdtempSync(join(tmpdir(), 'inkmind-real-model-failure-'))
    try {
      const vitestPath = join(dir, 'vitest.json')
      writeFileSync(vitestPath, JSON.stringify({
        testResults: [{
          name: 'x.spec.ts',
          status: 'failed',
          assertionResults: [
            { status: 'passed', title: 'ok' },
            { status: 'failed', ancestorTitles: ['套件'], title: '用例', failureMessages: ['Error: boom\n    at x'] },
          ],
        }],
      }), 'utf-8')
      expect(lane.summarizeTestReportFailures('vitest', vitestPath)).toEqual(['套件 > 用例\n    Error: boom\n        at x'])

      const playwrightPath = join(dir, 'playwright.json')
      writeFileSync(playwrightPath, JSON.stringify({
        suites: [{
          specs: [{ title: '失败用例', ok: false, tests: [{ results: [{ errors: [{ message: 'expect failed\nstack' }] }] }] }],
          suites: [{ specs: [{ title: '通过用例', ok: true }] }],
        }],
      }), 'utf-8')
      expect(lane.summarizeTestReportFailures('playwright', playwrightPath)).toEqual(['失败用例\n    expect failed\n    stack'])
      expect(lane.summarizeTestReportFailures('vitest', join(dir, 'missing.json'))).toEqual([])
      const broken = join(dir, 'broken.json')
      writeFileSync(broken, '{broken', 'utf-8')
      expect(lane.summarizeTestReportFailures('vitest', broken)).toEqual([])
      expect(lane.summarizeTestReportFailures('unknown', vitestPath)).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('仓库内的真实模型配置', () => {
  it('tests/real-model.env（存在时）与模板均满足固定免密 provider 车道，且不配置付费模型', () => {
    const examplePath = join(process.cwd(), 'tests', 'real-model.env.example')
    const assertLaneConfig = (raw: string) => {
      const { env, missing } = lane.realModelLaneVariables(lane.parseRealModelEnv(raw))
      expect(missing).toEqual([])
      // 唯一文本目标 = 本机免密模型网关 + 指定免费模型
      expect(env.INKMIND_TEST_MODEL_TARGET).toBe('provider')
      expect(env.INKMIND_TEST_LLM_BASE_URL).toBe('http://127.0.0.1:3425/v1')
      // 免密车道：Key 留空不注入；主测模型必须逐字匹配固定目标
      expect('INKMIND_TEST_LLM_API_KEY' in env).toBe(false)
      expect(env.INKMIND_TEST_LLM_MODEL_ID).toBe(lane.REAL_MODEL_TEXT_MODEL_ID)
      expect(env.INKMIND_TEST_CUSTOM_MODEL_ID).toBeUndefined()
      expect(raw).not.toContain('minimax-m3.1-flash')
      expect(raw).not.toContain('deepseek-v4.1-flash\n')
      expect(env.INKMIND_TEST_ZHUQUE_API_KEY).toBeUndefined()
    }
    // 干净克隆（无 real-model.env）下仍校验模板，不允许出现「无断言通过」的空跑用例
    assertLaneConfig(readFileSync(examplePath, 'utf-8'))
    if (existsSync(REAL_MODEL_ENV_FILE)) assertLaneConfig(readFileSync(REAL_MODEL_ENV_FILE, 'utf-8'))
  })

  it('软件本体零引用 real-model.env（能力边界：应用不读测试凭据）', () => {
    // src/ 全目录不得出现 real-model.env 字样；引用只允许出现在 scripts/test（本车道）与 tests/
    const result = spawnSync('git', ['grep', '-l', 'real-model.env', '--', 'src'], {
      cwd: process.cwd(),
      encoding: 'utf-8',
    })
    expect(result.status === 0 || result.status === 1).toBe(true)
    expect((result.stdout ?? '').trim()).toBe('')
  })
})
