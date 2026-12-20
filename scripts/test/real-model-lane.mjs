// 真实模型测试车道（开发工具，不进应用产物）
//
// 职责单一：读 tests/real-model.env（凭据唯一落点，AGENTS.md「凭据入库 + 清库确定性」「测试只用免费模型」）→ 把模型配置
// 以**环境变量参数**注入测试子进程 → 跑指定 npm 脚本。软件本体不读 real-model.env：
// main / preload / renderer / 打包链路均无引用，本脚本只在开发者手动跑测试时执行。
//
// 为什么不做成第三条 model-preflight 车道：凭据解析属开发工具职责，测试进程只应看到
// 已成形的环境变量；把文件解析塞进 model-preflight 会让「测试读取凭据文件」成为运行时
// 行为，边界模糊。这里保持 model-preflight 只读环境变量（现状零改动）。
//
// 用法：
//   node scripts/test/real-model-lane.mjs --check                     只校验配置并打印掩码摘要
//   node scripts/test/real-model-lane.mjs                             缺省运行 npm run test:integration（注入配置）
//   node scripts/test/real-model-lane.mjs test:e2e -- --grep opencode 指定目标 npm 脚本并透传参数
//
// 覆盖规则：注入只覆盖下方映射表里的键，其余环境变量原样透传；已存在的同名变量由
// real-model.env 的值覆盖（本脚本的存在意义就是「用真实模型跑测试」）。
// 真实模型测试车道固定使用本机 OpenCode Go 网关与指定免费模型，禁止切换候选、mock 或付费模型。

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'

/** 应用根（本文件在 scripts/test/ 下，上溯两级到仓库根） */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
/** 凭据文件唯一落点 */
const ENV_FILE = join(ROOT, 'tests', 'real-model.env')
/** 真实模型测试唯一允许的文本目标（AGENTS.md「真实模型测试」）。
 *  固定为网关当前服务的免费模型 `opencode-go/subq-savant-1.4-free`（pricing 0，`-free` 后缀）；
 *  模型 id 含斜杠与连字符，绑定串按 providerId:modelId 首冒号切分。 */
export const REAL_MODEL_TEXT_BASE_URL = 'http://127.0.0.1:3425/v1'
export const REAL_MODEL_TEXT_MODEL_ID = 'opencode-go/subq-savant-1.4-free'

/**
 * real-model.env 键 → 测试进程环境变量映射（单一真源）。
 *
 * 消费方（全仓 grep 可得，改测试侧 env 名必须同步改这里）：
 *   INKMIND_TEST_MODEL_TARGET  tests/helpers/model-preflight.ts（provider/mock）
 *   INKMIND_TEST_LLM_*         tests/helpers/model-preflight.ts（provider 车道；仅允许免费档；
 *                               BASE_URL/MODEL_ID 必填，API_KEY 可留空——本机网关无需密钥）
 *   INKMIND_TEST_CUSTOM_*      tests/helpers/model-preflight.ts（自定义供应商档位：
 *                               readEnvProviderProfile 读的前缀档位，供「自定义供应商」用例消费）
 *   INKMIND_COVER_TEST_*       tests/integration/real-cover.spec.ts、tests/e2e/cover-image-real.spec.ts
 *
 * 真实模型车道只允许 provider，文本目标固定为本机 OpenCode Go 网关与指定免费模型，Key 可留空。
 * BASE_URL/MODEL_ID 必填且必须逐字匹配固定目标；自定义供应商档位仍可选，但不得配置付费模型。
 */
export const REAL_MODEL_ENV_MAP = [
  { key: 'REAL_MODEL_TARGET', target: 'INKMIND_TEST_MODEL_TARGET', required: false },
  { key: 'REAL_MODEL_TEXT_BASE_URL', target: 'INKMIND_TEST_LLM_BASE_URL', required: false, requiredForProvider: true },
  // Key 可留空（本机 OpenCode Go 网关免密）：provider 车道必填项只有 BASE_URL 与 MODEL_ID
  { key: 'REAL_MODEL_TEXT_API_KEY', target: 'INKMIND_TEST_LLM_API_KEY', required: false },
  { key: 'REAL_MODEL_TEXT_MODEL_ID', target: 'INKMIND_TEST_LLM_MODEL_ID', required: false, requiredForProvider: true },
  { key: 'REAL_MODEL_TEXT_API', target: 'INKMIND_TEST_LLM_API', required: false },
  // 供应商级附加请求头（网关路由必需时使用；禁止借此接入付费模型）
  { key: 'REAL_MODEL_TEXT_HEADERS', target: 'INKMIND_TEST_LLM_HEADERS', required: false },
  // 封面测试用同一端点的文本模型出提示词（图像端点与文本车道不同源，故另立键）
  { key: 'REAL_MODEL_COVER_TEXT_MODEL_ID', target: 'INKMIND_COVER_TEST_TEXT_MODEL', required: false },
  { key: 'REAL_MODEL_IMAGE_BASE_URL', target: 'INKMIND_COVER_TEST_BASE_URL', required: false },
  { key: 'REAL_MODEL_IMAGE_API_KEY', target: 'INKMIND_COVER_TEST_API_KEY', required: false },
  { key: 'REAL_MODEL_IMAGE_MODEL_ID', target: 'INKMIND_COVER_TEST_MODEL', required: false },
  // 自定义供应商档位（可选组，缺失只影响「自定义供应商」用例：整组跳过，不牵连默认车道）
  { key: 'CUSTOM_TEXT_BASE_URL', target: 'INKMIND_TEST_CUSTOM_BASE_URL', required: false },
  { key: 'CUSTOM_TEXT_API_KEY', target: 'INKMIND_TEST_CUSTOM_API_KEY', required: false },
  { key: 'CUSTOM_TEXT_MODEL_ID', target: 'INKMIND_TEST_CUSTOM_MODEL_ID', required: false },
  { key: 'CUSTOM_TEXT_API', target: 'INKMIND_TEST_CUSTOM_API', required: false },
  { key: 'CUSTOM_TEXT_HEADERS', target: 'INKMIND_TEST_CUSTOM_HEADERS', required: false },
]

/**
 * 最小 dotenv 解析：KEY=VALUE 行、`#` 注释与空行跳过、可选 `export ` 前缀、
 * 值两侧配对引号剥离、重复键后者覆盖。无 `=` 的行跳过（非配置行）。
 * 不依赖外部包（与 scripts/pack/*.mjs、scripts/test/coverage-gate.mjs 同款零依赖纪律）。
 */
export function parseRealModelEnv(text) {
  const out = new Map()
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    const withoutExport = line.startsWith('export ') ? line.slice('export '.length).trim() : line
    const eq = withoutExport.indexOf('=')
    if (eq <= 0) continue
    const key = withoutExport.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    let value = withoutExport.slice(eq + 1).trim()
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1)
    }
    out.set(key, value)
  }
  return out
}

/** 掩码：只暴露前 4 位与长度，凭据值永不完整进入终端与日志 */
export function maskSecret(value) {
  if (value === '') return '(空)'
  return `${value.slice(0, 4)}***（长度 ${value.length}）`
}

/** 该键是否是凭据/敏感头（含 KEY / SECRET / TOKEN / PASSWORD / HEADERS）：是则掩码，否则明文（Base URL 与模型名不是密钥） */
function isCredentialKey(key) {
  return /(KEY|SECRET|TOKEN|PASSWORD|HEADERS)/i.test(key)
}

/** 值是否可当密钥用：非空且非纯空白 */
function usable(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/** 自定义供应商文本档位必须带明确免费标识；图片/封面档位不参与名称或价格猜测 */
export function isExplicitlyFreeTextModel(value) {
  // 免费档标识有两种真实形态：`-free` 后缀（如 subq-savant-1.4-free）与 `:free` 后缀
  // （网关模型名，如 commandcode/...:free）。两者都明确表示免费档，不得用价格猜测。
  return typeof value === 'string' && /[-:]free$/i.test(value.trim())
}

/**
 * 由 real-model.env 键表算出待注入的环境变量。
 * 返回 { env, missing }：missing 是必填缺失、真实文本目标偏离固定值或自定义付费模型的清单（fail-closed 依据）。
 */
export function realModelLaneVariables(vars) {
  const env = {}
  const missing = []
  const target = (vars.get('REAL_MODEL_TARGET') ?? '').trim().toLowerCase() || 'provider'
  if (target !== 'provider') {
    missing.push(`REAL_MODEL_TARGET=${target} 非法（真实模型车道只允许 provider；禁止 mock 与付费模型）`)
  }
  env.INKMIND_TEST_MODEL_TARGET = target
  for (const item of REAL_MODEL_ENV_MAP) {
    const value = vars.get(item.key)
    const required = item.required === true || (item.requiredForProvider === true && target === 'provider')
    if (!usable(value)) {
      // 必填缺失即拒跑；optional 缺失只是该车道不注入（模型配置不全时对应测试自会 skip）
      if (required && !missing.includes(item.key)) missing.push(item.key)
      continue
    }
    env[item.target] = value
  }
  const customModel = vars.get('CUSTOM_TEXT_MODEL_ID')
  if (usable(customModel) && !isExplicitlyFreeTextModel(customModel)) {
    missing.push(`CUSTOM_TEXT_MODEL_ID 必须明确免费（模型名需以 -free 或 :free 结尾）：${customModel.trim()}`)
  }
  if (target === 'provider') {
    const baseUrl = vars.get('REAL_MODEL_TEXT_BASE_URL')
    if (usable(baseUrl) && baseUrl.trim() !== REAL_MODEL_TEXT_BASE_URL) {
      missing.push(`REAL_MODEL_TEXT_BASE_URL 必须固定为 ${REAL_MODEL_TEXT_BASE_URL}`)
    }
    const modelId = vars.get('REAL_MODEL_TEXT_MODEL_ID')
    if (usable(modelId) && modelId.trim() !== REAL_MODEL_TEXT_MODEL_ID) {
      missing.push(`REAL_MODEL_TEXT_MODEL_ID 必须固定为 ${REAL_MODEL_TEXT_MODEL_ID}`)
    }
  }
  return { env, missing }
}

/**
 * 渲染掩码摘要（--check 与启动前留痕共用）。
 * 只打印「值前 4 位 + 长度」，可安全进终端与日志（AGENTS.md「日志落盘」要求可定位，
 * 但凭据值不进日志文件——本脚本不 tee，只写 stdout）。
 */
export function renderSummary(vars, env) {
  const lines = []
  const target = (env.INKMIND_TEST_MODEL_TARGET ?? '').trim().toLowerCase() || 'provider'
  for (const item of REAL_MODEL_ENV_MAP) {
    const raw = vars.get(item.key)
    // 凭据类掩码，端点与模型名明文（它们不是密钥，明文反而便于核对配置）
    const shown = !usable(raw) ? '未配置' : (isCredentialKey(item.key) ? maskSecret(raw) : raw)
    const targetState = item.target in env ? '已注入' : '未注入'
    const requiredLabel = item.required === true
      ? '  [必填]'
      : (item.requiredForProvider === true ? (target === 'provider' ? '  [必填]' : '  [provider 车道必填]') : '')
    lines.push(`  ${item.key} → ${item.target}  ${shown}  ${targetState}${requiredLabel}`)
  }
  return lines.join('\n')
}

/** 可直接把 JSON 报告参数附加到测试命令尾部的已知 npm 脚本（复合脚本不伪装受保护） */
export const TEST_REPORT_RUNNERS = {
  'test:unit': 'vitest',
  'test:integration': 'vitest',
  'test:coverage:integration': 'vitest',
  'test:e2e': 'playwright',
  'test:e2e:import': 'playwright',
  'test:e2e:skill:real': 'playwright',
  'test:e2e:workflow': 'playwright',
  'test:e2e:real:outline': 'playwright',
  'test:e2e:visual': 'playwright',
  'test:e2e:visual:update': 'playwright',
  'test:e2e:layout': 'playwright',
  'test:e2e:coverage': 'playwright',
  'test:e2e:acceptance': 'playwright',
}

/** 构造测试子进程环境：先清空父进程残留的所有目标键（含 INKMIND_TEST_MODEL_TARGET），再注入本次凭据映射，
 *  避免父进程旧配置在 real-model.env 未覆盖某键时渗入测试进程（如残留 API_KEY/HEADERS 串到别的供应商车道）。 */
export function buildRealModelLaneChildEnv(baseEnv, laneEnv, reportEnv) {
  const env = { ...baseEnv }
  delete env.INKMIND_TEST_MODEL_TARGET
  for (const item of REAL_MODEL_ENV_MAP) delete env[item.target]
  return { ...env, ...laneEnv, ...(reportEnv ?? {}) }
}

/** 构造报告参数；纯函数，单测无需安装或启动 npm / Vitest / Playwright */
export function buildTestReportOptions(scriptName, reportPath) {
  const runner = TEST_REPORT_RUNNERS[scriptName]
  if (runner === 'vitest') {
    return { runner, args: ['--reporter=json', `--outputFile=${reportPath}`], env: {} }
  }
  if (runner === 'playwright') {
    // JSON reporter 默认写 stdout；官方环境变量把同一份报告落到临时文件，保持 stdio: inherit。
    return { runner, args: ['--reporter=json'], env: { PLAYWRIGHT_JSON_OUTPUT_NAME: reportPath } }
  }
  return null
}

function nonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0
}

/** 判定报告是否证明至少一个用例真正执行过；缺失、损坏与全 skip 一律 fail-closed */
export function validateTestExecutionReport(runner, report) {
  if (runner === 'vitest') {
    const total = report?.numTotalTests
    const passed = report?.numPassedTests
    const failed = report?.numFailedTests
    if (![total, passed, failed].every(nonNegativeInteger)) {
      return { ok: false, reason: 'Vitest JSON 报告缺少有效的 numTotalTests / numPassedTests / numFailedTests' }
    }
    if (total <= 0 || passed + failed <= 0) {
      return { ok: false, reason: `Vitest 零执行（总计 ${total}，通过 ${passed}，失败 ${failed}；跳过不计）` }
    }
    return { ok: true, reason: `Vitest 实际执行 ${passed + failed} 个用例（总计 ${total}）` }
  }
  if (runner === 'playwright') {
    const expected = report?.stats?.expected
    const skipped = report?.stats?.skipped
    const unexpected = report?.stats?.unexpected
    if (![expected, skipped, unexpected].every(nonNegativeInteger)) {
      return { ok: false, reason: 'Playwright JSON 报告缺少有效的 stats.expected / skipped / unexpected' }
    }
    if (unexpected > 0) {
      return { ok: false, reason: `Playwright 有 ${unexpected} 个非预期结果，保持失败` }
    }
    // Playwright stats.expected = 通过数（不是用例总数）：只要存在通过用例即非零执行；
    // 全 skip 的报告 expected=0，已由上一分支拒绝（skipped 与 expected 分桶，不能相加比较）。
    if (expected <= 0) {
      return { ok: false, reason: `Playwright 零执行（通过 ${expected}，跳过 ${skipped}，非预期 ${unexpected}）` }
    }
    return { ok: true, reason: `Playwright 实际通过 ${expected} 个用例（跳过 ${skipped}）` }
  }
  return { ok: false, reason: `未知测试报告类型：${String(runner)}` }
}

/** 失败取证：从 Vitest/Playwright JSON 报告提取失败用例与原因（独立进程退出码非 0 时打印，临时报告随后照常清理） */
export function summarizeTestReportFailures(runner, reportPath) {
  let report
  try {
    report = JSON.parse(readFileSync(reportPath, 'utf-8'))
  } catch {
    return []
  }
  const lines = []
  if (runner === 'vitest') {
    for (const file of Array.isArray(report?.testResults) ? report.testResults : []) {
      const fileFailed = file?.status === 'failed' && !Array.isArray(file?.assertionResults)
      if (fileFailed) lines.push(`${String(file?.name ?? 'unknown')}: ${String(file?.message ?? '测试文件失败').split('\n')[0]}`)
      for (const test of Array.isArray(file?.assertionResults) ? file.assertionResults : []) {
        if (test?.status !== 'failed') continue
        const message = (Array.isArray(test.failureMessages) ? test.failureMessages.join('\n') : '').split('\n').slice(0, 6).join('\n    ')
        lines.push(`${Array.isArray(test.ancestorTitles) && test.ancestorTitles.length ? `${test.ancestorTitles.join(' > ')} > ` : ''}${String(test.title ?? 'unknown')}${message ? `\n    ${message}` : ''}`)
      }
    }
    return lines.slice(0, 20)
  }
  if (runner === 'playwright') {
    const walk = (suite) => {
      for (const spec of Array.isArray(suite?.specs) ? suite.specs : []) {
        if (spec?.ok === false) {
          const errors = (Array.isArray(spec.tests) ? spec.tests : [])
            .flatMap(test => Array.isArray(test?.results) ? test.results : [])
            .flatMap(result => Array.isArray(result?.errors) ? result.errors : [])
            .map(error => String(error?.message ?? error?.value ?? '').split('\n').slice(0, 5).join('\n    '))
            .filter(Boolean)
          lines.push(`${String(spec.title ?? 'unknown')}${errors.length ? `\n    ${errors[0]}` : ''}`)
        }
      }
      for (const child of Array.isArray(suite?.suites) ? suite.suites : []) walk(child)
    }
    for (const suite of Array.isArray(report?.suites) ? report.suites : []) walk(suite)
    return lines.slice(0, 20)
  }
  return []
}

/** 原子进程退出码优先；仅当子进程成功时才让报告缺失/零执行把结果改为失败 */
export function resolveTestLaneExitCode(exitCode, reportResult) {
  if (exitCode !== 0) return exitCode
  return reportResult?.ok === false ? 1 : 0
}

/** 读取并校验报告；文件缺失或 JSON 损坏也视为零执行 */
export function checkTestExecutionReport(runner, reportPath) {
  let text
  try {
    text = readFileSync(reportPath, 'utf-8')
  } catch (error) {
    return { ok: false, reason: `测试 JSON 报告缺失：${reportPath}（${error instanceof Error ? error.message : String(error)}）` }
  }
  try {
    return validateTestExecutionReport(runner, JSON.parse(text))
  } catch (error) {
    return { ok: false, reason: `测试 JSON 报告损坏：${reportPath}（${error instanceof Error ? error.message : String(error)}）` }
  }
}

/** 读取并解析凭据文件；文件缺失或必填缺失返回错误原因清单 */
function loadLane() {
  let text
  try {
    text = readFileSync(ENV_FILE, 'utf-8')
  } catch (error) {
    return { ok: false, reason: `凭据文件读不到：${ENV_FILE}（${error instanceof Error ? error.message : String(error)}）` }
  }
  const vars = parseRealModelEnv(text)
  const { env, missing } = realModelLaneVariables(vars)
  if (missing.length > 0) {
    return {
      ok: false,
      reason: `真实模型配置校验未通过：${missing.join('、')}（文件 ${ENV_FILE}；请按 AGENTS.md 的固定目标修正后重试）`,
    }
  }
  return { ok: true, vars, env }
}

/**
 * 解析 npm-cli.js 路径：npm 以脚本方式拉起本文件时注入的 npm_execpath 最可靠；
 * 直接 `node scripts/test/real-model-lane.mjs` 运行时按 Node 安装目录回退。
 * 拿不到就 fail-closed，不回落需要 shell 的 npm.cmd。
 */
function resolveNpmCli() {
  const fromEnv = process.env.npm_execpath
  if (fromEnv && existsSync(fromEnv)) return fromEnv
  const guess = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  return existsSync(guess) ? guess : undefined
}

async function main() {
  const argv = process.argv.slice(2)
  const checkOnly = argv.includes('--check')
  const passthroughIndex = argv.indexOf('--')
  const rest = passthroughIndex >= 0 ? argv.slice(passthroughIndex + 1) : []
  const scriptName = argv.find((arg, index) => !arg.startsWith('--') && (passthroughIndex < 0 || index < passthroughIndex)) ?? 'test:integration'

  const lane = loadLane()
  if (!lane.ok) {
    console.error(`[real-model-lane] ${lane.reason}`)
    process.exitCode = 1
    return
  }
  console.log(`[real-model-lane] 凭据文件：${ENV_FILE}`)
  console.log(renderSummary(lane.vars, lane.env))

  if (checkOnly) {
    console.log('[real-model-lane] --check 通过：配置齐备，未运行任何测试。')
    return
  }
  const npmCli = resolveNpmCli()
  if (npmCli === undefined) {
    console.error('[real-model-lane] 找不到 npm-cli.js，拒绝启动测试子进程')
    process.exitCode = 1
    return
  }
  const tempDir = TEST_REPORT_RUNNERS[scriptName] === undefined
    ? null
    : mkdtempSync(join(tmpdir(), 'inkmind-real-model-'))
  const reportPath = tempDir === null ? null : join(tempDir, 'test-report.json')
  const reportOptions = reportPath === null ? null : buildTestReportOptions(scriptName, reportPath)
  const cleanup = () => {
    if (tempDir !== null) rmSync(tempDir, { recursive: true, force: true })
  }
  // 显式 process.exit 也带走临时报告；正常路径最后由 finally 清理并移除监听。
  process.once('exit', cleanup)
  try {
    const reportArgs = reportOptions?.args ?? []
    console.log(`[real-model-lane] 运行：npm run ${scriptName}${rest.length > 0 || reportArgs.length > 0 ? ` -- ${[...rest, ...reportArgs].join(' ')}` : ''}`)
    const code = await new Promise((resolve, reject) => {
      // 统一 node + npm-cli.js，参数数组传递、不经 shell，Windows 上同样可用。
      const child = spawn(process.execPath, [npmCli, 'run', scriptName, ...(rest.length > 0 || reportArgs.length > 0 ? ['--', ...rest, ...reportArgs] : [])], {
        cwd: ROOT,
        stdio: 'inherit',
        env: buildRealModelLaneChildEnv(process.env, lane.env, reportOptions?.env),
      })
      child.once('error', reject)
      child.once('exit', exitCode => resolve(exitCode ?? 1))
    })
    if (code !== 0) {
      if (reportOptions !== null && reportPath !== null) {
        const failureLines = summarizeTestReportFailures(reportOptions.runner, reportPath)
        if (failureLines.length > 0) {
          console.error(`[real-model-lane] 失败用例（${failureLines.length} 条）：`)
          for (const line of failureLines) console.error(`  ✗ ${line}`)
        }
      }
      process.exitCode = resolveTestLaneExitCode(code, null)
      return
    }
    if (reportOptions !== null && reportPath !== null) {
      const result = checkTestExecutionReport(reportOptions.runner, reportPath)
      if (!result.ok) console.error(`[real-model-lane] ${result.reason}`)
      else console.log(`[real-model-lane] ${result.reason}；JSON 报告校验通过。`)
      process.exitCode = resolveTestLaneExitCode(code, result)
      return
    }
    process.exitCode = 0
  } catch (error) {
    console.error(`[real-model-lane] 启动失败：${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  } finally {
    cleanup()
    process.removeListener('exit', cleanup)
  }
}

// 仅直接执行时跑 main（被单测 import 时不执行，避免测试进程 fork 出 npm）
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(`[real-model-lane] 启动失败：${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
