// 剧本上下文材料包纯路径推导单测：设定/总纲/本集大纲/前后集/角色表/连续性/来源。
import { describe, it, expect } from 'vitest'
import { planScriptContext } from '../../../src/shared/script-context'
import { C } from '../../../src/shared/app-config'

const d = C().dirNames
const body = `${d.screenplay}/${d.screenplayBody}`
const outline = `${d.screenplay}/${d.screenplayOutline}`

function plan(overrides: Partial<Parameters<typeof planScriptContext>[0]> = {}) {
  return planScriptContext({
    anchorRelPath: `${body}/0002-夜雨.script`,
    mainOutlineFiles: [`${d.mainOutline}/00-总纲.md`],
    outlineFiles: [`${outline}/0001-开端.md`, `${outline}/0002-夜雨.md`, `${outline}/0003-转折.mind`],
    scriptFiles: [`${body}/0001-开端.script`, `${body}/0002-夜雨.script`, `${body}/0003-转折.script`],
    sources: [`${d.mainText}/0001-开端.txt`, `${d.mainText}/0002-雨夜.txt`],
    hasCharacterFile: true,
    hasContinuityFile: true,
    ...overrides,
  })
}

function itemOf(result: ReturnType<typeof plan>, kind: string) {
  return result.items.find(item => item.kind === kind)!
}

describe('script-context / 材料包', () => {
  it('锚点为剧本正文：设定/总纲/本集大纲/前后集/角色表/连续性/来源', () => {
    const result = plan()
    expect(result.unitNumber).toBe(2)
    expect(itemOf(result, 'scriptSettings').paths).toEqual([`${d.screenplay}/${d.screenplaySettingsFile}`])
    expect(itemOf(result, 'mainOutline').paths).toEqual([`${d.mainOutline}/00-总纲.md`])
    expect(itemOf(result, 'episodeOutline').paths).toEqual([`${outline}/0002-夜雨.md`])
    // 正文锚点只注入前后集；当前集由模型按需 read，不重复塞上下文
    expect(itemOf(result, 'scriptNeighbors').paths).toEqual([
      `${body}/0001-开端.script`,
      `${body}/0003-转折.script`,
    ])
    const withNonNumber = plan({ scriptFiles: [
      `${body}/0001-开端.script`, `${body}/0002-夜雨.script`, `${body}/0003-转折.script`, `${body}/番外.script`,
    ] })
    expect(itemOf(withNonNumber, 'scriptNeighbors').paths).toEqual([
      `${body}/0001-开端.script`,
      `${body}/0003-转折.script`,
    ])
    expect(itemOf(result, 'scriptCharacters').paths).toEqual([`${d.screenplay}/${d.screenplayCharacterFile}`])
    expect(itemOf(result, 'scriptContinuity').paths).toEqual([`${d.screenplay}/${d.screenplayContinuityFile}`])
    expect(itemOf(result, 'scriptSources').paths).toEqual([`${d.mainText}/0001-开端.txt`, `${d.mainText}/0002-雨夜.txt`])
  })

  it('锚点为剧本大纲：本集大纲取自身，前后集含同集正文', () => {
    const result = plan({ anchorRelPath: `${outline}/0002-夜雨.md` })
    expect(itemOf(result, 'episodeOutline').paths).toEqual([`${outline}/0002-夜雨.md`])
    expect(itemOf(result, 'scriptNeighbors').paths).toEqual([
      `${body}/0001-开端.script`,
      `${body}/0002-夜雨.script`,
      `${body}/0003-转折.script`,
    ])
  })

  it('缺件即缺省，各件互不影响', () => {
    const result = plan({
      mainOutlineFiles: [],
      outlineFiles: [],
      scriptFiles: [],
      sources: [],
      hasCharacterFile: false,
      hasContinuityFile: false,
    })
    expect(itemOf(result, 'mainOutline').paths).toEqual([])
    expect(itemOf(result, 'episodeOutline').paths).toEqual([])
    expect(itemOf(result, 'scriptNeighbors').paths).toEqual([])
    expect(itemOf(result, 'scriptCharacters').paths).toEqual([])
    expect(itemOf(result, 'scriptContinuity').paths).toEqual([])
    expect(itemOf(result, 'scriptSources').paths).toEqual([])
    expect(itemOf(result, 'scriptSettings').paths).toHaveLength(1)
  })

  it('非剧本锚点不推导集号与前后集', () => {
    const result = plan({ anchorRelPath: `${d.mainText}/0001-开端.txt` })
    expect(result.unitNumber).toBeNull()
    expect(itemOf(result, 'episodeOutline').paths).toEqual([])
    expect(itemOf(result, 'scriptNeighbors').paths).toEqual([])
  })
})
