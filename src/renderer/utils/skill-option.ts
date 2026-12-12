// 技能下拉的「不可用项」呈现：内置代理配置面板与自定义代理面板共用同一份实现，
// 两处若各写一份，改一处忘另一处就会出现「一处置灰、一处照选」的不一致。
//
// 口径：已停用（off）的技能在运行时不发布，因此在下拉里置灰不可选并带出原因后缀——
// 让「为什么点不了」当场可读。
//
// 呈现方式：走 n-select 选项的 `label` 渲染函数，**不用 render-option**。
// render-option 会整体替换 naive-ui 的选项壳，连带丢掉它的内边距、悬停底色与
// 选中态，选项会退化成一列没有交互反馈的裸文字；label 渲染函数只换壳内的内容，
// 外壳由 naive-ui 保留，禁用态的置灰也由它自己的 option--disabled 类负责。
import { h, type VNodeChild } from 'vue'
import type { SelectOption } from 'naive-ui'
import { C } from '@shared/app-config'
import type { SkillManifest } from '@shared/types/skills'

/** n-select 的普通选项 + 本模块追加的不可用原因后缀。
 *  label 收窄为渲染函数：内容形态由 renderSkillLabel 统一产出 */
interface SkillSelectOption extends Omit<SelectOption, 'label'> {
  label: () => VNodeChild
}

/** 选项壳内的内容：展示名 +（不可用时）灰色原因后缀 */
export function renderSkillLabel(label: string, reason: string): () => VNodeChild {
  return () => {
    const children: VNodeChild[] = [h('span', { class: 'skill-option-name' }, label)]
    if (reason) children.push(h('span', { class: 'skill-option-reason' }, reason))
    return h('span', { class: 'skill-option' }, children)
  }
}

/** 技能清单 → n-select 选项：逐项算禁用态与原因后缀 */
export function skillSelectOptions(skills: readonly SkillManifest[]): SkillSelectOption[] {
  const ui = C().skills.ui
  return skills.map(skill => {
    const reason = skill.disabledState === 'off' ? ui.bindingOptionOff : ''
    return {
      value: skill.id,
      disabled: reason !== '',
      label: renderSkillLabel(skill.name, reason),
    }
  })
}
