// 预设目录清单节点形状（design-catalog 查询函数与 constants.json designCatalog 段共用契约）。
// 清单数据本身是业务配置：唯一取值来源 defaults/constants.json（工作空间可覆盖），
// 本文件只声明形状，禁止出现任何目录名/描述取值。
// 清单仅作预设建议（新建目录候选/tooltip/提示词指南/初始目录模板），不构成任何操作约束。

export interface CatalogNode {
  /** 目录名（不含路径） */
  name: string
  /** 新建小说时自动创建该目录；默认 false */
  autoCreate?: boolean
  /** 目录作用描述（用于新建目录预设提示和目录树 tooltip） */
  description?: string
  children?: CatalogNode[]
}
