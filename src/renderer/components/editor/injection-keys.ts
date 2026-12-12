import type { InjectionKey, Ref } from 'vue'

/**
 * EditorLayout 向下提供的类型化注入 key（替代裸字符串，注入方获得类型约束）。
 * provide 侧：EditorLayout.vue；inject 侧：FileTreeNode.vue（catalogDescriptions）。
 */
export const CATALOG_DESCRIPTIONS_KEY: InjectionKey<Ref<Record<string, string>>> = Symbol('catalogDescriptions')
