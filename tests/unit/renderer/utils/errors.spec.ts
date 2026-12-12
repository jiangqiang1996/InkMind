/**
 * errors 单测（src/renderer/utils/errors.ts）
 *
 * describeThrown 覆盖：取值优先级 Error.message → null/undefined → 字符串 → message/name → String(e) → fallback，
 * 以及各处空值归一（错误文案不得为空）。
 * isMissingFileError 覆盖：main 侧 ENOENT 归一文案的裸 Error 与 Electron IPC 包装形态命中；
 * 其它错误/非 Error 抛出物/仅有 code 的载荷（渲染层不见 Error.code）不命中。
 */
import { describe, it, expect } from 'vitest'
import { C } from '@shared/app-config'
import { describeThrown, isMissingFileError } from '@renderer/utils/errors'

describe('describeThrown', () => {
  it('Error 取 message；message 为空串归一 fallback', () => {
    expect(describeThrown(new Error('磁盘已满'))).toBe('磁盘已满')
    expect(describeThrown(new Error(''))).toBe('未知错误')
    expect(describeThrown(new Error(''), '保存模板失败')).toBe('保存模板失败')
  })

  it('Error 子类同样命中 instanceof 分支', () => {
    expect(describeThrown(new TypeError('类型不符'))).toBe('类型不符')
  })

  it('null/undefined 归一 fallback', () => {
    expect(describeThrown(null)).toBe('未知错误')
    expect(describeThrown(undefined)).toBe('未知错误')
    expect(describeThrown(undefined, '加载失败')).toBe('加载失败')
  })

  it('字符串原样返回；空串归一 fallback', () => {
    expect(describeThrown('桥接层拒绝')).toBe('桥接层拒绝')
    expect(describeThrown('')).toBe('未知错误')
    expect(describeThrown('', '保存失败')).toBe('保存失败')
  })

  it('普通对象优先取 message（IPC 抛出物常见形态）', () => {
    expect(describeThrown({ message: '主进程错误', name: 'IpcError' })).toBe('主进程错误')
  })

  it('message 缺失或非字符串/空串时退到 name', () => {
    expect(describeThrown({ name: 'AbortError' })).toBe('AbortError')
    expect(describeThrown({ message: 123, name: 'AbortError' })).toBe('AbortError')
    expect(describeThrown({ message: '', name: 'AbortError' })).toBe('AbortError')
  })

  it('message/name 均缺时 String(e)；结果为空串再归一 fallback', () => {
    expect(describeThrown(42)).toBe('42')
    expect(describeThrown({ code: 'EBUSY' })).toBe('[object Object]')
    // String(e) 为空串的唯一路径：自定义 toString 返回空串
    expect(describeThrown({ toString: () => '' })).toBe('未知错误')
    expect(describeThrown({ toString: () => '' }, '转换失败')).toBe('转换失败')
  })

  it('String(e) 自身抛错（无原型对象/恶意 toString）回退 fallback，不在 catch 分支内二次崩溃', () => {
    // Object.create(null) 无 ToPrimitive：String() 抛 TypeError
    expect(describeThrown(Object.create(null))).toBe('未知错误')
    expect(describeThrown(Object.create(null), '保存模板失败')).toBe('保存模板失败')
    // 覆写 toString 抛错：兜底 try 必须拦住，否则击穿 ErrorBoundary 等防御点
    expect(describeThrown({ toString: () => { throw new Error('toPrimitive 失败') } })).toBe('未知错误')
  })
})

describe('describeThrown：跨进程传输噪声（IPC 通道前缀 + 错误类名）整段剥掉', () => {
  it('剥掉 Electron invoke 包装与错误类名，只留主进程给的中文原因', () => {
    // 用户报出的缺陷：干跑预览显示「Error invoking remote method 'pipeline:plan': PipelineHostReadError: 清单文件不存在或已被移动」
    expect(describeThrown(new Error("Error invoking remote method 'pipeline:plan': PipelineHostReadError: 清单文件不存在或已被移动")))
      .toBe('清单文件不存在或已被移动')
    // 裸 Error（无 IPC 包装）同样剥掉类名前缀
    expect(describeThrown(new Error('Error: 清单文件不存在或已被移动'))).toBe('清单文件不存在或已被移动')
    expect(describeThrown(new TypeError('类型不符'))).toBe('类型不符')
  })

  it('剥完为空即回落 fallback（不得显示空白提示）', () => {
    expect(describeThrown(new Error("Error invoking remote method 'x': "), '编译计划失败')).toBe('编译计划失败')
    expect(describeThrown(new Error('Error:'), '编译计划失败')).toBe('编译计划失败')
  })

  it('非错误类名的英文前缀保留（不误伤正常文案）', () => {
    expect(describeThrown(new Error('ENOENT: 没有那个文件'))).toBe('ENOENT: 没有那个文件')
    expect(describeThrown(new Error('步骤 2: 校验失败'))).toBe('步骤 2: 校验失败')
  })

  it('非 Error 载荷同样按同口径剥噪声（IPC 抛出物常见形态）', () => {
    expect(describeThrown({ message: "Error invoking remote method 'x': Error: 清单文件不存在" })).toBe('清单文件不存在')
    // 剥完为空即回落 fallback，不得显示空白提示
    expect(describeThrown({ message: "Error invoking remote method 'x': " }, '编译计划失败')).toBe('编译计划失败')
  })

  it('剥噪声不动授权门禁的判定口径（文案子串仍在）', () => {
    // 门禁判定按配置文案子串匹配：剥掉包装后仍须命中（跨契约不回归）
    const message = '工作空间未初始化，请先选择目录'
    expect(describeThrown(new Error(`Error invoking remote method 'settings:model:list': Error: ${message}`))).toContain(message)
    expect(isMissingFileError(new Error(`Error invoking remote method 'editor:read-file': Error: ${C().uiMessages.fileMissing}：正文/0001-甲.txt`))).toBe(true)
  })
})

describe('isMissingFileError', () => {
  it('命中：读盘 ENOENT 归一文案（裸 Error 与 Electron IPC 包装形态）', () => {
    const missing = C().uiMessages.fileMissing
    expect(isMissingFileError(new Error(`${missing}：正文/0001-甲.txt`))).toBe(true)
    // ipcMain.handle 拒绝经 Electron 包装后渲染层收到的形态（includes 判定据此设计）
    expect(isMissingFileError(new Error(`Error invoking remote method 'editor:read-file': Error: ${missing}：正文/0001-甲.txt`))).toBe(true)
  })

  it('不命中：其它错误、非 Error 抛出物与仅有 code 的载荷（渲染层不见 Error.code）', () => {
    expect(isMissingFileError(new Error('磁盘已满'))).toBe(false)
    expect(isMissingFileError(new TypeError('类型不符'))).toBe(false)
    expect(isMissingFileError(null)).toBe(false)
    expect(isMissingFileError(undefined)).toBe(false)
    expect(isMissingFileError('')).toBe(false)
    // 跨 IPC 后 code 不随错误体保留：仅凭 code 的载荷不得被误判为「文件不存在」
    expect(isMissingFileError({ code: 'ENOENT' })).toBe(false)
  })
})
