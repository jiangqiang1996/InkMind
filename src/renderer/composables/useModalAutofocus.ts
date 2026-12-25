// 弹窗打开后把焦点交给首个可交互控件（n-modal @after-enter 时机）。
//
// 为什么需要：naive-ui 的 n-modal 不管理初始焦点，键盘工作流打开表单弹窗后要先 Tab 数次
// 才能到达输入框；@after-enter 时内容已挂载且过渡完成，是唯一稳定的聚焦时机（onMounted
// 与 show 的 watch 都可能抢在模态内容插入 DOM 之前）。
//
// 用法（与 CommandPalette/CreateEntryDialog 的既有手动聚焦同口径，抽出共用）：
//   const focusName = useModalAutofocus(nameInputRef)   // ref<InputInst>()
//   <n-modal @after-enter="focusName" ...>
// 目标未渲染（条件分支/降级视图）时静默跳过，焦点留在原处。
import { nextTick, type Ref } from 'vue'

/** 目标控件只需暴露 focus()（n-input/n-button/原生 input 均满足） */
export function useModalAutofocus(target: Ref<{ focus: () => void } | null | undefined>): () => void {
  return (): void => {
    void nextTick(() => {
      // after-enter 晚于过渡结束触发：过渡期间用户已把焦点移入当前弹窗控件时不得抢回首个字段，
      // 否则正在输入的内容会被导向首个字段（例如目录选择后已在填写 API Key）。
      if (typeof document !== 'undefined') {
        const active = document.activeElement as Element | null
        if (active && active !== document.body && typeof active.closest === 'function' && active.closest('.n-modal')) return
      }
      target.value?.focus()
    })
  }
}
