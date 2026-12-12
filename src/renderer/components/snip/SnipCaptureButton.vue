<template>
  <!-- 截图贴图入口：三窗口右上角共用同一实现；全局快捷键之外的鼠标入口。
       点击后由主进程抓屏并弹出全屏选择层，贴图落在选区原位。 -->
  <button
    type="button"
    class="ink-icon-button"
    :title="label"
    :aria-label="label"
    :aria-busy="starting"
    data-testid="snip-capture-btn"
    @click="start"
  >
    <n-icon size="18"><Camera /></n-icon>
  </button>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { NIcon } from 'naive-ui'
import { Camera } from '@vicons/tabler'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
import { formatAccelerator } from '@shared/snip-format'

const UI = C().snip.ui
const starting = ref(false)
const isMac = /mac/i.test(navigator.platform || navigator.userAgent)
const label = computed(() => {
  const shortcut = formatAccelerator(C().snip.shortcut, isMac)
  return shortcut
    ? replacePlaceholder(UI.captureButtonTitleWithShortcut, '{shortcut}', shortcut)
    : UI.captureButtonTitle
})

async function start(): Promise<void> {
  if (starting.value) return
  starting.value = true
  try {
    await window.inkmind.snip.start()
  } catch {
    // 授权门禁/截图失败由主进程提示并落日志；这里不再产生渲染层 console 错误
  } finally {
    starting.value = false
  }
}
</script>
