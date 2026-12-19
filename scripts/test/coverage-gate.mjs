#!/usr/bin/env node
// 覆盖率门禁：逐文件复核 vitest 覆盖率 json-summary，要求「行 + 函数」均 100%；
// 仅 scripts/test/coverage-exemptions.json 登记且未超声明上限的构造不可达缺口按警告放行。
// 口径 = vitest.config.ts 的 coverage.include/exclude（test:coverage 产出 coverage/coverage-summary.json）；
// 无可执行代码的文件（total === 0）视为达标。分支/语句不设门禁（仓库约定：行+函数 100%）。
// fail-closed：预期文件集由 vitest.config.ts 的 include/exclude 独立推导，摘要缺项/零文件/总体不足
// 一律判失败——否则「摘要为空」会被当成 100% 通过，门禁形同虚设；总体未达 100% 仅在缺口全部
// 来自已登记豁免时放行（规则详解见 docs/coverage.md）。
// 用法：node scripts/test/coverage-gate.mjs [summaryJson 路径]，缺省 coverage/coverage-summary.json。
//
// 构造不可达豁免：scripts/test/coverage-exemptions.json 登记「源码级证明不可达或单测无法稳定构造、
// 且刻意保留」的缺口（同一不变量的重复判定 / 安全纵深 / 状态机纵深）。门禁对其余文件仍严格
// fail-closed；豁免必须写明理由、不得超过声明上限、路径须存在于预期文件集，否则一律判失败（详见 loadExemptions）。
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { resolve, relative, join } from 'node:path'

const summaryPath = resolve(process.argv[2] ?? 'coverage/coverage-summary.json')
if (!existsSync(summaryPath)) {
  console.error(`[coverage-gate] 找不到覆盖率摘要：${summaryPath}（先运行 npm run test:coverage）`)
  process.exit(1)
}

const root = resolve(process.cwd())

/** 从 vitest.config.ts 文本取 coverage.include / coverage.exclude 字符串数组（配置文件由本仓维护，形态固定） */
function readCoveragePatterns() {
  const configPath = join(root, 'vitest.config.ts')
  if (!existsSync(configPath)) throw new Error(`找不到 vitest.config.ts：${configPath}`)
  const text = readFileSync(configPath, 'utf8').replace(/^﻿/, '')
  const anchor = text.indexOf('coverage: {')
  if (anchor < 0) throw new Error('vitest.config.ts 中未找到 coverage 段，无法推导预期文件集')
  const block = text.slice(anchor)
  const pick = (key) => {
    const match = new RegExp(`${key}:\\s*\\[([\\s\\S]*?)\\]`).exec(block)
    if (!match) return []
    return [...match[1].matchAll(/'([^']+)'/g)].map(item => item[1])
  }
  const include = pick('include')
  const exclude = pick('exclude')
  if (include.length === 0) throw new Error('vitest.config.ts 的 coverage.include 为空，无法推导预期文件集')
  return { include, exclude }
}

/** 展开「目录/递归通配/扩展名」形式的 include 模式（vitest 门禁只需这一种子集，拒绝无法推导的形态） */
function expandPattern(pattern) {
  const match = /^(.+)\/\*\*(.+)(\.[A-Za-z0-9]+)$/.exec(pattern)
  if (!match) throw new Error(`coverage.include 模式超出推导能力，需扩展 scripts/test/coverage-gate.mjs：${pattern}`)
  const [, dir, , ext] = match
  const base = join(root, dir)
  if (!existsSync(base)) return []
  const out = []
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && entry.name.endsWith(ext)) out.push(full)
    }
  }
  walk(base)
  return out
}

const { include, exclude } = readCoveragePatterns()
const excluded = new Set(exclude.map(item => resolve(root, item)))
const expected = new Set()
for (const pattern of include) {
  for (const file of expandPattern(pattern)) {
    if (excluded.has(file)) continue
    expected.add(file)
  }
}

/**
 * 构造不可达豁免清单（scripts/test/coverage-exemptions.json）。
 * 少数分支在源码级可证明构造不可达——同一不变量的重复判定，或刻意保留的安全/状态机纵深。
 * 这类分支写不出「有意义」的用例（只能靠裸调用或删除防线来凑），但直接删会拿掉真实防护，
 * 故显式登记为豁免：门禁照常逐文件复核，只把登记在案且不超过上限的缺口转为警告。
 *
 * fail-closed 三条硬约束（任一不满足即判失败，豁免不得成为绕门禁的后门）：
 *   ① 每条豁免必须有 reason，且长度不小于清单声明的 reasonMinLength；
 *   ② 缺口不得超过该条声明的 maxUncoveredLines / maxUncoveredFunctions 上限——
 *      超出说明出现了清单外的新的未覆盖代码，必须重新评审而非默默放行；
 *   ③ 豁免指向的文件必须真实存在于预期文件集，否则视为写错路径的静默豁免。
 * 另外输出「已被覆盖的豁免」提示：登记后该文件补齐到 100% 时提醒回收清单条目。
 */
function loadExemptions() {
  const exemptionPath = resolve(root, 'scripts/test/coverage-exemptions.json')
  if (!existsSync(exemptionPath)) return { entries: [], problems: [] }
  const problems = []
  let parsed
  try {
    parsed = JSON.parse(readFileSync(exemptionPath, 'utf8').replace(/^﻿/, ''))
  } catch (error) {
    return { entries: [], problems: [`豁免清单 JSON 解析失败：${error instanceof Error ? error.message : String(error)}`] }
  }
  const minLength = Number.isInteger(parsed.reasonMinLength) ? parsed.reasonMinLength : 40
  const entries = []
  for (const [index, raw] of (parsed.exemptions ?? []).entries()) {
    const where = `豁免清单第 ${index + 1} 条`
    if (!raw || typeof raw.file !== 'string' || raw.file === '') {
      problems.push(`${where}：file 缺失或非字符串`)
      continue
    }
    if (typeof raw.reason !== 'string' || raw.reason.trim().length < minLength) {
      problems.push(`${where}（${raw.file}）：reason 缺失或短于 ${minLength} 字，必须写明「为何构造不可达」与「为何不删」`)
      continue
    }
    const lines = Number.isInteger(raw.maxUncoveredLines) && raw.maxUncoveredLines >= 0 ? raw.maxUncoveredLines : null
    const functions = Number.isInteger(raw.maxUncoveredFunctions) && raw.maxUncoveredFunctions >= 0 ? raw.maxUncoveredFunctions : null
    if (lines === null || functions === null) {
      problems.push(`${where}（${raw.file}）：maxUncoveredLines / maxUncoveredFunctions 必须是 ≥0 的整数`)
      continue
    }
    entries.push({ file: raw.file, reason: raw.reason.trim(), maxLines: lines, maxFunctions: functions })
  }
  return { entries, problems }
}

const { entries: exemptions, problems: exemptionProblems } = loadExemptions()
const exemptionByFile = new Map(exemptions.map(entry => [resolve(root, entry.file), entry]))

const summary = JSON.parse(readFileSync(summaryPath, 'utf8').replace(/^﻿/, ''))
const offenders = []
const warnings = []
const covered = new Set()
let files = 0
for (const [key, entry] of Object.entries(summary)) {
  if (key === 'total') continue
  files += 1
  const absolute = resolve(key)
  covered.add(absolute)
  const { lines, functions } = entry
  const lineOk = lines.total === 0 || lines.pct === 100
  const fnOk = functions.total === 0 || functions.pct === 100
  if (lineOk && fnOk) continue
  const record = {
    file: relative(root, absolute).replaceAll('\\', '/'),
    lineMiss: lines.total - lines.covered,
    fnMiss: functions.total - functions.covered,
    lines: `${lines.pct}%（缺 ${lines.total - lines.covered}/${lines.total}）`,
    functions: `${functions.pct}%（缺 ${functions.total - functions.covered}/${functions.total}）`,
  }
  const exemption = exemptionByFile.get(absolute)
  if (!exemption) {
    offenders.push(record)
    continue
  }
  if (record.lineMiss > exemption.maxLines || record.fnMiss > exemption.maxFunctions) {
    offenders.push({
      ...record,
      exemptionOver: `超出豁免上限（行 ${record.lineMiss}/${exemption.maxLines} · 函数 ${record.fnMiss}/${exemption.maxFunctions}）`,
    })
    continue
  }
  offenders.push({ ...record, exempt: true, reason: exemption.reason })
}

const total = summary.total
const missing = [...expected].filter(file => !covered.has(file))
console.log(`[coverage-gate] 预期文件 ${expected.size} · 摘要文件 ${files} · 总行覆盖 ${total.lines.pct}% · 总函数覆盖 ${total.functions.pct}%`)

let failed = false
if (expected.size === 0 || files === 0) {
  console.error(`[coverage-gate] ✖ 覆盖率摘要无任何文件条目（预期 ${expected.size} 个），无法证明门禁达成`)
  failed = true
}
if (missing.length > 0) {
  console.error(`[coverage-gate] ✖ 摘要缺少 ${missing.length} 个预期文件（未被覆盖率统计，门禁不成立）：`)
  for (const file of missing) console.error(`  ${relative(root, file).replaceAll('\\', '/')}`)
  failed = true
}
for (const problem of exemptionProblems) {
  console.error(`[coverage-gate] ✖ ${problem}`)
  failed = true
}
for (const item of exemptions) {
  const target = resolve(root, item.file)
  if (!expected.has(target)) {
    console.error(`[coverage-gate] ✖ 豁免清单指向的文件不在预期文件集内（路径写错或该文件已被 exclude）：${item.file}`)
    failed = true
  }
}
// 豁免条目已登记但本次未产生缺口（含「豁免被拒绝、该文件另行判失败」的情形）：
// 提示回收清单条目，避免豁免长期挂账掩盖新缺口
for (const [absolute, entry] of exemptionByFile) {
  if (!covered.has(absolute)) continue
  const seen = offenders.find(o => resolve(root, o.file) === absolute)
  if (seen && seen.exempt) continue
  warnings.push(`${entry.file} 本次未产生可豁免缺口（原豁免失效或该文件另行判失败），请复核 coverage-exemptions.json 条目`)
}

const hardOffenders = offenders.filter(o => !o.exempt)
const exemptOffenders = offenders.filter(o => o.exempt)
for (const warning of warnings) {
  console.warn(`[coverage-gate] ⚠ ${warning}`)
}
if (hardOffenders.length > 0) {
  console.error(`[coverage-gate] 未达 100%（行+函数）的文件 ${hardOffenders.length} 个：`)
  for (const o of hardOffenders) {
    console.error(`  ${o.file}  行 ${o.lines}  函数 ${o.functions}${o.exemptionOver ? `  ← ${o.exemptionOver}` : ''}`)
  }
  failed = true
}
if (exemptOffenders.length > 0) {
  console.warn(`[coverage-gate] 构造不可达豁免 ${exemptOffenders.length} 个（保留防线，不计入失败）：`)
  for (const o of exemptOffenders) {
    console.warn(`  ${o.file}  行 ${o.lines}  函数 ${o.functions}`)
    console.warn(`    理由：${o.reason}`)
  }
}
if (total.lines.pct !== 100 || total.functions.pct !== 100) {
  const toleratedLines = exemptOffenders.reduce((sum, o) => sum + o.lineMiss, 0)
  const toleratedFns = exemptOffenders.reduce((sum, o) => sum + o.fnMiss, 0)
  // 总体未达 100% 仅在「差额全部来自已登记豁免」时可接受：非豁免缺口已在上面单独判失败
  if (toleratedLines === 0 && toleratedFns === 0) {
    console.error(`[coverage-gate] ✖ 总体覆盖未达 100%：行 ${total.lines.pct}% · 函数 ${total.functions.pct}%`)
    failed = true
  } else {
    console.warn(`[coverage-gate] 总体覆盖行 ${total.lines.pct}% · 函数 ${total.functions.pct}%，差额全部来自 ${exemptOffenders.length} 个已登记的构造不可达豁免（行 ${toleratedLines} 行 / 函数 ${toleratedFns} 个）`)
  }
}
if (failed) process.exit(1)
const summaryText = exemptOffenders.length > 0
  ? `全部非豁免文件行+函数覆盖率 100%，另有 ${exemptOffenders.length} 个已登记构造不可达豁免按上限放行`
  : '全部文件行+函数覆盖率 100%'
console.log(`[coverage-gate] ${summaryText}，门禁通过`)
