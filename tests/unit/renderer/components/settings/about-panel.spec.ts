// @vitest-environment jsdom
/**
 * AboutPanel 组件渲染契约单测：作者信息、版本号、仓库链接与四张支持方式图片。
 *
 * 面板文案全部来自 constants 真源（settings.ui.about/sections/appVersion），组件只做装配；
 * 这里钉住「真源变化会如实反映到界面」与「四张随包图片都进入 DOM」两条可观察契约，
 * 图片能否真正解码由 e2e（settings-ia H2）在真实 Chromium 里以 naturalWidth 复核。
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createApp, h, type App } from 'vue'
import AboutPanel from '@renderer/components/settings/AboutPanel.vue'
import { C } from '@shared/app-config'

let app: App | null = null
let root: HTMLElement

function mount(): HTMLElement {
  root = document.createElement('div')
  document.body.appendChild(root)
  app = createApp(AboutPanel)
  // naive-ui 经 unplugin 按需注入（vitest 无该插件）；本面板只用原生元素与 SettingsSection，
  // 无需额外组件桩
  app.mount(root)
  return root
}

beforeEach(() => {
  // 版本号经 window.inkmind.app.version 取数：给固定值，断言版本行走真实渲染路径
  window.inkmind = { app: { version: vi.fn(async () => ({ version: '9.9.9' })) } } as unknown as typeof window.inkmind
})

afterEach(() => {
  app?.unmount()
  app = null
  root?.remove()
})

describe('AboutPanel', () => {
  it('渲染作者信息、版本号与仓库链接（文案真源 = settings.ui.about）', async () => {
    const ui = C().settings.ui
    const text = mount().textContent ?? ''
    expect(text).toContain(ui.sections.about)
    expect(text).toContain(ui.about.intro)
    expect(text).toContain(ui.about.authorLabel)
    expect(text).toContain(ui.about.authorName)
    expect(text).toContain(ui.about.linksTitle)
    expect(text).toContain(ui.about.repoLabel)
    // 版本号异步取数落定后显示
    await vi.waitFor(() => expect(root.textContent).toContain('9.9.9'))
    const link = root.querySelector('.about-repo-link') as HTMLAnchorElement | null
    expect(link?.getAttribute('href')).toBe(ui.about.repoUrl)
    expect(link?.getAttribute('target')).toBe('_blank')
    expect(link?.getAttribute('rel')).toContain('noopener')
  })

  it('渲染四张支持方式图片，标题与抖音补充说明取自常量', () => {
    const ui = C().settings.ui.about
    mount()
    const titles = [...root.querySelectorAll('.about-support-title')].map(node => node.textContent?.trim())
    expect(titles).toEqual([
      ui.rewardTitle,
      ui.officialAccountTitle,
      ui.wechatChannelsTitle,
      ui.douyinTitle,
    ])
    const images = [...root.querySelectorAll<HTMLImageElement>('.about-support-image')]
    expect(images).toHaveLength(4)
    for (const image of images) {
      expect(image.getAttribute('alt')).toBeTruthy()
      expect(image.getAttribute('src')).toBeTruthy()
    }
    expect(root.querySelector('.about-support-hint')?.textContent?.trim()).toBe(ui.douyinHint)
  })
})
