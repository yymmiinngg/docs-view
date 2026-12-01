import { dirname, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { scanDocTree, buildSidebar, buildRewrites } from '../../src/docs.mjs'
import { DEFAULT_HOME_SOURCE } from '../../src/constants.mjs'

// 构建用的 .md 镜像目录由 serve.mjs 通过环境变量传入；原始 DOCS_ROOT 不放程序文件
const DOCS_ROOT = process.env.DOCSVIEW_DOCS_ROOT
  ? resolvePath(process.env.DOCSVIEW_DOCS_ROOT)
  : dirname(fileURLToPath(import.meta.url)) + '/..'
const HOME_SOURCE = process.env.DOCSVIEW_HOME_SOURCE || DEFAULT_HOME_SOURCE

// 文档树只扫描一次：sidebar 与 rewrites 共用，和服务端扫描规则同源
const TREE = scanDocTree(DOCS_ROOT, { homeSource: HOME_SOURCE })

/**
 * Vue 会把 markdown 文本里的 {{ ... }} 当 JS 表达式编译，遇到模板语法
 * （{{>toc}}、{{#if}}、{{else}}、{{@index}}、Jinja 的 {{ x if y else z }} 等）
 * 就抛错，整次构建失败。
 *
 * 这里不用前缀枚举，而是逐个表达式交给 JS 解析器试编译：
 * - 语法非法 → 包 v-pre，原文显示，构建不再中断
 * - 语法合法 → 保留，正常按 Vue 插值渲染
 * 代码块和行内代码里的内容不经过 text token；行内代码另补 v-pre。
 */
function isJsExpression(expr) {
  try {
    // 只编译不执行：语法错误会抛 SyntaxError
    new Function(`return (${expr})`)
    return true
  } catch {
    return false
  }
}

/**
 * 语法合法但明显不是 Vue 表达式的写法：
 * - {{! ...}} 是 Handlebars 注释（!x 在 JS 里是合法取反）
 * - range / template / block / define 是 Go template 关键字（合法标识符）
 * - this / this.x 是 Handlebars 当前上下文
 * - 单个 | 是 Jinja/Liquid 过滤器（|| 是逻辑或，不算）
 * - $x 是 Jinja/Go 变量，但 $frontmatter 这类是 VitePress 内置，放行
 */
function looksLikeTemplate(raw, expr) {
  const s = expr.trim()
  if (/^\{\{!/.test(raw)) return true
  if (/^(range|template|block|define|end)\b/.test(s)) return true
  if (/^this\b/.test(s)) return true
  if (/(^|[^|])\|([^|]|$)/.test(s)) return true
  if (/^\$/.test(s) &&
      !/^\$(frontmatter|params|site|theme|page|title|description|lang|event)\b/.test(s)) return true
  return false
}

const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** 不支持的语法统一用这个提示块展示：原文保留、带「不支持」标签、v-pre 不参与编译 */
const inlineBadge = (text) =>
  `<span class="dv-unsupported" v-pre><span class="dv-unsupported-tag">不支持</span><code>${escapeHtml(text)}</code></span>`
const blockBadge = (text) =>
  `<div class="dv-unsupported dv-unsupported-block" v-pre><span class="dv-unsupported-tag">不支持的模板语法</span><pre>${escapeHtml(text)}</pre></div>\n`

function protectTemplateSyntax(md) {
  const SPLIT = /(\{\{[\s\S]*?\}\})/g

  // 1) 独占一行的 {% ... %}、{# ... #}、[TOC]、[[_TOC_]]：这些会被 markdown-it-attrs
  //    解析成 HTML 属性（{% if x %} → <p %="" if="" x="">），必须在 block 阶段拦下。
  //    只匹配整行，行内代码和正文里的同款写法不受影响。
  md.block.ruler.before('html_block', 'docsview_unsupported_block', (state, startLine, endLine, silent) => {
    if (state.sCount[startLine] - state.blkIndent >= 4) return false
    const pos = state.bMarks[startLine] + state.tShift[startLine]
    const max = state.eMarks[startLine]
    const line = state.src.slice(pos, max).trim()
    if (!/^(?:\{%[\s\S]*?%\}|\{#[\s\S]*?#\}|\[toc\]|\[\[_toc_\]\])$/i.test(line)) return false
    if (silent) return true

    const token = state.push('html_block', '', 0)
    token.content = blockBadge(line)
    token.map = [startLine, startLine + 1]
    state.line = startLine + 1
    return true
  })

  // 2) {{ ... }}：语法非法或明显是模板语法的，标异常
  md.core.ruler.push('docsview_unsupported_templates', (state) => {
    for (const token of state.tokens) {
      // {{< shortcode >}} 这类会被 markdown 当 HTML 块，进不了 text token
      if (token.type === 'html_block' && token.content.includes('{{')) {
        token.content = blockBadge(token.content)
        continue
      }
      if (token.type !== 'inline' || !token.children) continue
      const out = []
      for (const child of token.children) {
        // 行内的 HTML 片段同样可能夹带 {{ }}
        if (child.type === 'html_inline' && child.content.includes('{{')) {
          out.push({ type: 'html_inline', content: inlineBadge(child.content), level: child.level })
          continue
        }
        // 行内代码是示例，原样保留，只补 v-pre 防被 Vue 吃掉
        if (child.type === 'code_inline' && child.content.includes('{{')) {
          child.attrSet('v-pre', '')
          out.push(child)
          continue
        }
        if (child.type !== 'text' || !child.content.includes('{{')) {
          out.push(child)
          continue
        }
        for (const part of child.content.split(SPLIT)) {
          if (!part) continue
          const m = /^\{\{([\s\S]*)\}\}$/.exec(part)
          const isTemplate = m && (!isJsExpression(m[1]) || looksLikeTemplate(part, m[1]))
          out.push(isTemplate
            ? { type: 'html_inline', content: inlineBadge(part), level: child.level }
            : { type: 'text', content: part, level: child.level })
        }
      }
      token.children = out
    }
  })
}

// 导出普通对象而非 defineConfig(...)，这样文档根目录放到项目外时
// 配置文件不依赖从该目录解析 vitepress 包。
export default {
  lang: 'zh-CN',
  title: 'docs-view',
  description: '文档查看工具 — VitePress',
  base: '/docs/',
  srcDir: DOCS_ROOT,
  cleanUrls: true,
  // 首页和缺 index.md 的目录用内部名生成列表，构建时输出为对应目录的 index.html
  rewrites: buildRewrites(DOCS_ROOT, { homeSource: HOME_SOURCE }),
  ignoreDeadLinks: true,
  lastUpdated: true,
  appearance: true,
  head: [
    ['style', {}, `
      html { overflow-y: scroll; }
      :root { --vp-layout-max-width: 1440px; }
      .vp-doc .container,
      .VPDoc .container,
      .VPDoc .content,
      .VPDoc .content-container,
      .content-container {
        max-width: 1600px !important;
      }
    `],
    // 首屏渲染前应用上次选的字号，避免先大后小的闪烁
    ['script', {}, `
      try {
        var s = Number(localStorage.getItem('docsview-font-size'));
        if (s >= 13 && s <= 20) {
          document.documentElement.style.setProperty('--dv-font-size', s + 'px');
        }
      } catch (e) {}
    `],
  ],
  markdown: {
    config: protectTemplateSyntax,
  },
  vite: {
    server: {
      allowedHosts: ['qchan.digitpartner.ltd'],
    },
  },
  themeConfig: {
    nav: [{ text: '首页', link: '/' }],
    sidebar: buildSidebar(TREE),
    // 右侧 On this page 显示 h2、h3、h4 三层
    outline: [2, 4],
    search: { provider: 'local' },
    socialLinks: [],
  },
}
