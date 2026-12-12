import { defineConfig } from 'electron-vite'
import vue from '@vitejs/plugin-vue'
import AutoImport from 'unplugin-auto-import/vite'
import Components from 'unplugin-vue-components/vite'
import { NaiveUiResolver } from 'unplugin-vue-components/resolvers'
import type { Plugin } from 'vite'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))

// CSP 生产收敛（renderer/index.html connect-src 注释约定的脚本侧落地）：
// dev serve 保留 ws://localhost:*（Vite HMR WebSocket 连本机），build 产物剔除该源，
// 打包态不再遗留「本机任意端口 WS 出网面」。
// 按指令名解析改写（不做整串匹配）：index.html 的指令顺序、空白或新增源变动都不会让收敛静默失效；
// meta 标签或 connect-src 指令缺失即抛错中止构建——构建期失败优于产物带出网面
const DEV_WS_SOURCE = 'ws://localhost:*'
const CSP_META = /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"/
const cspProdHarden: Plugin = {
  name: 'inkmind-csp-prod-harden',
  transformIndexHtml(html, ctx) {
    if (ctx.server) return html
    const matched = CSP_META.exec(html)
    if (!matched) throw new Error('CSP 生产收敛失败：renderer/index.html 未找到 Content-Security-Policy meta 标签')
    const [tag, content] = matched
    const directives = content.split(';').map(part => part.trim())
    const connectIndex = directives.findIndex(directive => directive.split(/\s+/)[0] === 'connect-src')
    if (connectIndex < 0) throw new Error('CSP 生产收敛失败：renderer/index.html 的 CSP 缺少 connect-src 指令')
    const sources = directives[connectIndex].split(/\s+/).filter(source => source !== DEV_WS_SOURCE)
    directives[connectIndex] = sources.join(' ')
    // 回调式替换：CSP 源串按字面插入，不经 `$&` 等替换模式解释
    return html.replace(tag, tag.replace(content, () => directives.join('; ')))
  }
}

export default defineConfig({
  main: {
    build: {
      outDir: 'out/main',
      // 主进程产物压缩（防盗版方案 P0-2）：抬高「解包改代码」档破解成本；renderer 保持 vite 默认
      // 注：vite 8 的 esbuild 压缩器已拆成独立包（transformWithEsbuild 需自备 esbuild），
      // 官方迁移口径是内置 oxc 压缩器——minify: 'oxc'，不再依赖已不在依赖树里的 esbuild。
      minify: 'oxc',
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/index.ts')
        },
        // 降得快 / 朱雀检测已改为宿主内置工具（src/main/tools/*，随主进程一同打包），
        // 不再有独立分发的服务进程入口，故主构建只剩应用入口一个条目。
        // koffi 必须外置：它的 ESM 入口在模块顶层声明 `const require = createRequire(...)`，
        // 与 rolldown 的 ESM 产物注入的 chunk 级 `require` 同名冲突——打包器不重命名模块级
        // 词法声明，产物直接是非法 JS（SyntaxError: Identifier 'require' has already been declared），
        // 压缩阶段才报出来。外置后由 Node 在运行时从 node_modules 解析（与 dsh-fs-local 等
        // 官方包加载 koffi 的路径一致），原生二进制仍走 electron-builder 的 smartUnpack。
        external: ['electron', 'koffi']
      }
    },
    resolve: {
      alias: {
        '@main': resolve(__dirname, 'src/main'),
        '@shared': resolve(__dirname, 'src/shared')
      }
    }
  },
  preload: {
    build: {
      outDir: 'out/preload',
      // 与 main 同口径压缩（防盗版方案 P0-2）；electron-vite 6 的缺省改为 minify:false
      // （v5 继承 vite 默认压缩器），显式钉住，否则 preload 产物会静默不压缩。
      minify: 'oxc',
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/preload/index.ts') },
        external: ['electron'],
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs'
        }
      }
    },
    resolve: {
      alias: {
        '@shared': resolve(__dirname, 'src/shared')
      }
    }
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    build: {
      outDir: resolve(__dirname, 'out/renderer'),
      // 渲染层压缩：electron-vite 6 的缺省改为 minify:false（v5 继承 vite 默认压缩器），
      // 显式钉住，否则 renderer 产物会静默不压缩（首屏体积与防盗版两头受损）。
      minify: 'oxc',
      // 让 Rollup 按真实依赖图自动拆包：手工把 naive-ui / codemirror 钉成固定 vendor chunk
      // 会把「仅编辑器路由用到的 CodeMirror」并进入口的静态依赖（入口 modulepreload 曾拖 689KB），
      // 且 @vue/runtime 等共享模块会被卷进任意同名 chunk。按需路由 + 自动拆包首屏更轻。
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
          // 截图贴图的两个轻量入口：不加载主 SPA/Pinia/router，避免全屏选择层拉起整套应用
          snip: resolve(__dirname, 'src/renderer/snip.html'),
          pin: resolve(__dirname, 'src/renderer/pin.html')
        }
      }
    },
    resolve: {
      alias: {
        '@renderer': resolve(__dirname, 'src/renderer'),
        '@shared': resolve(__dirname, 'src/shared')
      }
    },
    plugins: [
      vue(),
      AutoImport({
        imports: ['vue', 'vue-router', 'pinia'],
        resolvers: [NaiveUiResolver()],
        dts: 'auto-imports.d.ts'
      }),
      Components({
        resolvers: [NaiveUiResolver()],
        dts: 'components.d.ts'
      }),
      cspProdHarden
    ],
    css: {
      preprocessorOptions: {
        scss: {
          api: 'modern-compiler'
        }
      }
    }
  }
})
