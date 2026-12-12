<script setup lang="ts">
import { computed } from 'vue'
import { darkTheme, NConfigProvider, NMessageProvider, NDialogProvider, NNotificationProvider } from 'naive-ui'
import { themeOverrides, inkLocale } from './styles/naive-theme'
import { useTheme } from './composables/useTheme'
// 视图级错误边界（白屏治理）：router-view 子树渲染异常降级为错误卡片 + 重试，整窗白屏不可达
import ErrorBoundary from './components/ErrorBoundary.vue'

const { theme, palette } = useTheme()
const isDark = computed(() => theme.value === 'dark')
// 两轴同源：外观决定 naive 明暗基础主题，配色决定覆盖色板（预生成缓存，见 naive-theme 的 themeOverrides）
const currentOverrides = computed(() => themeOverrides(theme.value, palette.value))
</script>

<template>
  <NConfigProvider :theme="isDark ? darkTheme : null" :theme-overrides="currentOverrides" :locale="inkLocale" class="app-config-provider">
    <NNotificationProvider>
      <NDialogProvider>
        <NMessageProvider>
          <!-- 路由切换不加过渡动画：三类窗口各自钉死单一路由（列表/设置/小说窗口由主进程分窗承载），
               窗口内导航仅兜底重定向可达；out-in 过渡的旧视图退场→新视图挂载间隙是白屏成因之一 -->
          <router-view v-slot="{ Component, route }">
            <!-- key 随路由重建错误边界：某视图渲染失败后的兜底导航不得让旧页面的错误卡片滞留 -->
            <ErrorBoundary :key="route.path">
              <component :is="Component" />
            </ErrorBoundary>
          </router-view>
        </NMessageProvider>
      </NDialogProvider>
    </NNotificationProvider>
  </NConfigProvider>
</template>

<style>
.app-config-provider {
  height: 100%;
}
</style>
