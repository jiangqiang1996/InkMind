<template>
  <!-- 主题面板（设置窗专属）：配色风格选择卡片组。
       明暗外观不在此处（右上角明暗切换按钮承担，面板中不做第二入口）；卡片按出厂清单渲染，
       身份色点（主按钮色 + 强调色）让三套风格一眼可辨 -->
  <div class="theme-panel">
    <p class="theme-panel-lead">{{ UI.panelLead }}</p>
    <div class="theme-cards" role="radiogroup" :aria-label="UI.paletteGroupLabel" @keydown="handleGroupKeydown">
      <button
        v-for="p in palettes"
        :key="p.id"
        type="button"
        class="theme-card"
        role="radio"
        :aria-checked="palette === p.id"
        :tabindex="palette === p.id ? 0 : -1"
        :class="{ active: palette === p.id }"
        :data-testid="`theme-palette-${p.id}`"
        @click="setPalette(p.id)"
      >
        <span class="theme-card-swatches" aria-hidden="true">
          <span class="theme-swatch" :style="{ background: `var(--ink-palette-dot-${p.id})` }" />
          <span class="theme-swatch theme-swatch--accent" :style="{ background: `var(--ink-palette-accent-${p.id})` }" />
        </span>
        <span class="theme-card-text">
          <span class="theme-card-name">{{ p.label }}</span>
          <span class="theme-card-hint">{{ p.hint }}</span>
        </span>
        <n-icon v-if="palette === p.id" class="theme-card-check" :size="16"><Check /></n-icon>
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick } from 'vue'
import { Check } from '@vicons/tabler'
import { NIcon } from 'naive-ui'
import { C } from '@shared/app-config'
import { useTheme } from '../../composables/useTheme'
import { radiogroupNextIndex } from '../../utils/radiogroup-nav'

const { palette, setPalette } = useTheme()
const UI = C().theme.ui

/** 配色档：清单真源 = constants theme.palettes，标签/说明按 `palette<Id>` / `palette<Id>Hint` 约定取同名键
 *  （新增配色在 constants 补两个键 + variables.scss 补两个身份色点即可，组件零改动） */
const palettes = computed(() => C().theme.palettes.map(id => {
  const key = `palette${id.charAt(0).toUpperCase()}${id.slice(1)}`
  const ui = UI as unknown as Record<string, string>
  return { id, label: ui[key] ?? id, hint: ui[`${key}Hint`] ?? '' }
}))

/** WAI-ARIA radiogroup 键盘契约：组内只保留一个 Tab 停点，方向键换选并带走焦点 */
function handleGroupKeydown(event: KeyboardEvent): void {
  const list = palettes.value
  const next = radiogroupNextIndex(event.key, list.length, list.findIndex(item => item.id === palette.value))
  if (next === null) return
  event.preventDefault()
  const target = list[next]
  if (!target) return
  setPalette(target.id)
  const root = event.currentTarget as HTMLElement | null
  void nextTick(() => root?.querySelectorAll<HTMLElement>('[role="radio"]')[next]?.focus())
}
</script>

<style scoped>
.theme-panel {
  display: flex;
  flex-direction: column;
  gap: var(--ink-sp-3);
}
.theme-panel-lead {
  margin: 0;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-base);
}
.theme-cards {
  display: grid;
  gap: var(--ink-sp-2);
}
.theme-card {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-3);
  padding: var(--ink-sp-3);
  border: 1px solid var(--ink-border);
  border-radius: var(--ink-radius-md);
  background: var(--ink-surface-card);
  color: var(--ink-text);
  cursor: pointer;
  text-align: left;
  transition: background var(--ink-duration-fast) var(--ink-ease-out), border-color var(--ink-duration-fast) var(--ink-ease-out);
}
.theme-card:hover {
  background: var(--ink-surface-hover);
}
.theme-card.active {
  border-color: var(--ink-accent-line);
  background: var(--ink-accent-soft);
}
.theme-card:focus-visible {
  outline: 2px solid var(--ink-accent);
  outline-offset: 1px;
}
.theme-card-swatches {
  display: flex;
  flex: none;
  gap: 4px;
}
/* 身份色点：主按钮色（圆角方）+ 强调色（圆）；内描边保证浅色点在任何底上都有轮廓 */
.theme-swatch {
  width: 22px;
  height: 22px;
  border-radius: 8px;
  box-shadow: inset 0 0 0 1px var(--ink-border);
}
.theme-swatch--accent {
  border-radius: var(--ink-radius-pill);
}
.theme-card-text {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: var(--ink-sp-0);
}
.theme-card-name {
  font-size: var(--ink-fs-lg);
  font-weight: 600;
}
.theme-card-hint {
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-sm);
  line-height: 1.5;
}
.theme-card-check {
  flex: none;
  color: var(--ink-accent);
}
</style>
