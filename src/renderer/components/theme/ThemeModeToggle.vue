<template>
  <!-- 明暗切换（三窗口右上角唯一常驻主题入口）：点击直接切换，不展开菜单。
       配色风格在设置窗「主题」面板选择（界面风格是低频决策，不进日常操作路径）。
       触发器沿用 .ink-icon-button 全局工具类，宿主无需重复实现样式 -->
  <button
    type="button"
    class="ink-icon-button"
    :title="label"
    :aria-label="label"
    data-testid="theme-mode-toggle-btn"
    @click="toggleTheme"
  >
    <n-icon size="18"><Sun v-if="isDark" /><Moon v-else /></n-icon>
  </button>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { Moon, Sun } from '@vicons/tabler'
import { NIcon } from 'naive-ui'
import { C } from '@shared/app-config'
import { useTheme } from '../../composables/useTheme'

const { theme, toggleTheme } = useTheme()
const UI = C().theme.ui
const isDark = computed(() => theme.value === 'dark')
/** 按钮语义 = 点击后到达的目标态（暗色时显示太阳 + 「切换到亮色模式」） */
const label = computed(() => (isDark.value ? UI.toggleToLight : UI.toggleToDark))
</script>
