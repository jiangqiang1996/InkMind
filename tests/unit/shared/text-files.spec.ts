/**
 * 文本文件判定单元测试（src/shared/text-files.ts）
 * 覆盖：扩展名白名单命中、无扩展名文件（LICENSE）、点文件（lastIndexOf('.') === 0）、
 * 大小写混合扩展名、多点文件名只看最后一段、非文本扩展名拒绝、白名单形状不变量与只读类型契约、
 * 章节源谓词与编辑模式裁决。
 */
import { afterEach, describe, it, expect, expectTypeOf } from 'vitest'
import { isTextFileName, textFileExtensions, editorFileModeOf, hasKnownFileExtension } from '../../../src/shared/text-files'
import { C, setAppConstants } from '../../../src/shared/app-config.js'
import type { AppConstants } from '../../../src/shared/app-constants.js'

/** 出厂常量引用：常量覆盖用例用完即归位（覆盖层不外泄到其它用例） */
const FACTORY = C()

afterEach(() => setAppConstants(FACTORY))

describe('isTextFileName', () => {
  it('白名单内每个扩展名对应的文件名都判定为文本', () => {
    for (const ext of textFileExtensions()) {
      // 逐个扩展名驱动判定，保证白名单登记即全链路生效（模块契约）
      expect(isTextFileName(`示例文件${ext}`), `示例文件${ext}`).toBe(true)
    }
  })

  it('无扩展名文件按文本处理（IDEA 同口径）', () => {
    expect(isTextFileName('LICENSE')).toBe(true)
    expect(isTextFileName('Makefile')).toBe(true)
    expect(isTextFileName('README')).toBe(true)
  })

  it('点文件（lastIndexOf(".") === 0）即使后缀不在白名单也按文本处理', () => {
    expect(isTextFileName('.gitignore')).toBe(true)
    expect(isTextFileName('.npmrc')).toBe(true)
    expect(isTextFileName('.DS_Store')).toBe(true)
  })

  it('扩展名大小写混合不影响判定（统一小写后对白名单比较）', () => {
    expect(isTextFileName('NOTES.TXT')).toBe(true)
    expect(isTextFileName('Readme.Md')).toBe(true)
    expect(isTextFileName('script.PS1')).toBe(true)
    expect(isTextFileName('PHOTO.PNG')).toBe(false)
  })

  it('多点文件名只看最后一段扩展名', () => {
    expect(isTextFileName('archive.tar.gz')).toBe(false) // .gz 不在白名单
    expect(isTextFileName('notes.md.bak')).toBe(false)  // .bak 不在白名单
    expect(isTextFileName('config.backup.json')).toBe(true) // 最后一段 .json 在白名单
    expect(isTextFileName('v1.2.3.log')).toBe(true)
  })

  it('图片/Office 文档/压缩包等非文本扩展名被拒绝', () => {
    expect(isTextFileName('photo.png')).toBe(false)
    expect(isTextFileName('document.docx')).toBe(false)
    expect(isTextFileName('sheet.xlsx')).toBe(false)
    expect(isTextFileName('archive.zip')).toBe(false)
    expect(isTextFileName('app.exe')).toBe(false)
    expect(isTextFileName('video.mp4')).toBe(false)
  })

  it('以点结尾的文件名扩展名为空串，不在白名单，被拒绝', () => {
    expect(isTextFileName('weird.')).toBe(false)
  })

  it('大纲格式（.mind/.tl）不依赖扩展名白名单：覆盖层陈旧缺项时仍判为可打开文本（json 模式）', () => {
    // 模拟旧工作空间覆盖层：files.textExtensions / markdownExtensions / jsonExtensions 均未同步 .mind/.tl
    setAppConstants({
      ...FACTORY,
      files: {
        ...FACTORY.files,
        textExtensions: FACTORY.files.textExtensions.filter(ext => ext !== '.mind' && ext !== '.tl'),
        markdownExtensions: FACTORY.files.markdownExtensions.filter(ext => ext !== '.mind' && ext !== '.tl'),
        jsonExtensions: FACTORY.files.jsonExtensions.filter(ext => ext !== '.mind' && ext !== '.tl'),
      },
    } as AppConstants)

    expect(isTextFileName('大纲.mind')).toBe(true)
    expect(isTextFileName('轴.tl')).toBe(true)
    expect(isTextFileName('大纲.MIND')).toBe(true)
    expect(editorFileModeOf('大纲.mind')).toBe('json')
    expect(editorFileModeOf('轴.tl')).toBe('json')
    // 非图格式、又不在白名单的扩展名不受影响
    expect(isTextFileName('photo.png')).toBe(false)
    expect(editorFileModeOf('photo.png')).toBe('txt')

    setAppConstants(FACTORY)
  })
})

describe('hasKnownFileExtension', () => {
  it('已带已知扩展名（文本/图片/图格式）返回 true', () => {
    expect(hasKnownFileExtension('0001-开端.txt')).toBe(true)
    expect(hasKnownFileExtension('大纲.md')).toBe(true)
    expect(hasKnownFileExtension('导图.mind')).toBe(true)
    expect(hasKnownFileExtension('轴.tl')).toBe(true)
    expect(hasKnownFileExtension('封面.png')).toBe(true)
  })

  it('无扩展名 / 未知扩展名（含尾点）返回 false（此时才按所选格式补后缀）', () => {
    expect(hasKnownFileExtension('0001-开端')).toBe(false)
    expect(hasKnownFileExtension('随笔.unknownext')).toBe(false)
    expect(hasKnownFileExtension('a.')).toBe(false)
    expect(hasKnownFileExtension('')).toBe(false)
  })
})

describe('textFileExtensions', () => {
  it('白名单形状不变量：每项以点开头、全小写、长度大于 1（isTextFileName 小写比较的前提）', () => {
    const list = textFileExtensions()
    expect(list.length).toBeGreaterThan(0)
    for (const ext of list) {
      expect(ext.startsWith('.'), ext).toBe(true)
      expect(ext, ext).toBe(ext.toLowerCase())
      expect(ext.length, ext).toBeGreaterThan(1)
    }
  })

  it('白名单为只读数组类型（编译期契约：消费方不得 push/改写）', () => {
    // readonly 由 TS 编译期保证（运行期未冻结）；此类型断言在 typecheck 下守住契约，
    // 运行期仅锚定导出物与判定函数同源（内容不变量见上一用例）
    expectTypeOf(textFileExtensions()).toEqualTypeOf<readonly string[]>()
    expect(isTextFileName(`a${textFileExtensions()[0]}`)).toBe(true)
  })
})

describe('角色关系图（.rel）判定', () => {
  it('默认常量登记后：可作文本预览、按 JSON 编辑模式打开、已带已知扩展名', () => {
    expect(isTextFileName('角色关系图.rel')).toBe(true)
    expect(isTextFileName('角色关系图.REL')).toBe(true)
    expect(editorFileModeOf('角色关系图.rel')).toBe('json')
    expect(hasKnownFileExtension('角色关系图.rel')).toBe(true)
  })

  it('覆盖层陈旧缺项（files 白名单未同步 .rel）时仍按图格式兜底识别', () => {
    setAppConstants({
      ...FACTORY,
      files: {
        ...FACTORY.files,
        textExtensions: FACTORY.files.textExtensions.filter(ext => ext !== '.rel'),
        jsonExtensions: FACTORY.files.jsonExtensions.filter(ext => ext !== '.rel'),
      },
    } as AppConstants)

    expect(isTextFileName('角色关系图.rel')).toBe(true)
    expect(editorFileModeOf('角色关系图.rel')).toBe('json')
    expect(hasKnownFileExtension('角色关系图.rel')).toBe(true)
    // 非图格式、又不在白名单的扩展名不受影响
    expect(isTextFileName('photo.png')).toBe(false)

    setAppConstants(FACTORY)
  })
})

