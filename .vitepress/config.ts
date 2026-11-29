import {
  type ContentData,
  type PageData,
  type Route,
  type SiteConfig,
  type TransformPageContext,
  type UserConfig,
  type VitePressData,
  createContentLoader,
  defineConfig,
} from 'vitepress'
import type { Sidebar, SidebarItem, SidebarMulti } from 'vitepress-sidebar/types'
import { readFile, writeFile } from 'node:fs/promises'
import { readFileSync, readdirSync } from 'node:fs'
import { Feed } from 'feed'
import { fileURLToPath } from 'node:url'
import { generateSidebar } from 'vitepress-sidebar'
import { pagefindPlugin } from 'vitepress-plugin-pagefind'
import { parse } from 'node-html-parser'
import path from 'node:path'

const hostname = 'https://persephone-s-waltz.liuli.moe'

/** 将侧边栏中的 readme 链接改写为 index，并移除被替换掉的 readme 条目 */
function aliasSidebarItems(items: SidebarItem[]): SidebarItem[] {
  return items.map((item) => {
    if (!item.items) {
      return item
    }
    const readmeIndex = item.items.findIndex((child) => child.link?.endsWith('/readme'))
    if (readmeIndex === -1) {
      return item
    }
    const readme = item.items[readmeIndex]
    return {
      ...item,
      link: readme.link?.replace('readme', 'index'),
      items: item.items.filter((child) => child !== readme),
    }
  })
}

function aliasReadmeToIndex(sidebar: Sidebar): Sidebar {
  if (Array.isArray(sidebar)) {
    return aliasSidebarItems(sidebar)
  }
  const result: SidebarMulti = {}
  for (const [base, item] of Object.entries(sidebar)) {
    const items = aliasSidebarItems(item.items)
    result[base] = { ...item, items }
  }
  return result
}

function readVolumeTitle(root: string, dir: string): string | undefined {
  const file = fileURLToPath(new URL(`../${root}/${dir}/readme.md`, import.meta.url))
  const line = readFileSync(file, 'utf8')
    .split('\n')
    .find((it) => it.startsWith('# '))
  return line?.slice(2).trim()
}

function restoreSidebarItems(items: SidebarItem[], root: string): SidebarItem[] {
  return items.flatMap((it) => {
    if (!it.items) {
      // scan 根的 readme 链接相对 scanStartPath（'readme'），其余 readme 链接以 /readme 结尾
      if (it.link === 'readme' || it.link?.endsWith('/readme')) {
        return []
      }
      return [it]
    }
    const dir = it.text ?? ''
    if (!/^\d+$/.test(dir)) {
      return [it]
    }
    return [{ ...it, text: readVolumeTitle(root, dir) ?? dir }]
  })
}

/** 卷索引方面 vitepress-sidebar 只认 index.md，readme.md 卷首页会让分组标题回退成文件夹名；
 *  从卷首页一级标题恢复标题，并移除站点首页（readme.md）在侧边栏中的多余条目 */
function restoreVolumeTitles(sidebar: Sidebar, root: string): Sidebar {
  if (Array.isArray(sidebar)) {
    return restoreSidebarItems(sidebar, root)
  }
  const result: SidebarMulti = {}
  for (const [base, item] of Object.entries(sidebar)) {
    result[base] = { ...item, items: restoreSidebarItems(item.items, root) }
  }
  return result
}

/** documentRootPath 为仓库根时 vitepress-sidebar 会把 scanStartPath 段从链接中剥掉；
 *  locale 页面 URL 需要该段作为前缀，对侧边栏的分组键与各级链接统一补回 */
function prefixSidebarLinks(items: SidebarItem[], prefix: string): SidebarItem[] {
  return items.map((it) => ({
    ...it,
    ...(it.link && { link: `${prefix}${it.link}` }),
    ...(it.items && { items: prefixSidebarLinks(it.items, prefix) }),
  }))
}

function prefixSidebar(sidebar: Sidebar, prefix: string): Sidebar {
  if (Array.isArray(sidebar)) {
    return prefixSidebarLinks(sidebar, prefix)
  }
  const result: SidebarMulti = {}
  for (const [base, item] of Object.entries(sidebar)) {
    // 分组键即 URL 前缀（SidebarMultiItem 无 link 属性），补前缀后整体浅拷贝
    result[`${prefix}${base}`] = { ...item, items: prefixSidebarLinks(item.items, prefix) }
  }
  return result
}

/** 生成某一侧的侧边栏。中文文档根为 books/（vitepress-sidebar 生成的链接相对文档根，
 *  恰与 rewrites 剥离 books/ 前缀后的站点 URL 匹配）；英文文档根为仓库根限定扫描 original/，
 *  链接保留 /original/ 前缀，与 locale 路径一致 */
function buildSidebar(root: 'books' | 'original'): Sidebar {
  return restoreVolumeTitles(
    aliasReadmeToIndex(
      generateSidebar({
        documentRootPath: root === 'books' ? '/books' : '/',
        ...(root === 'original' && { scanStartPath: root }),
        useTitleFromFileHeading: true,
        useTitleFromFrontmatter: true,
        useFolderTitleFromIndexFile: true,
        useFolderLinkFromIndexFile: true,
      }),
    ),
    root,
  )
}

/** 收集某一侧的页面：键为配对标识（索引页按目录、章节按数字前缀），
 *  值为 rewrites 之后的站点相对路径 */
function collectLocalePages(dir: 'books' | 'original'): Map<string, string> {
  const root = fileURLToPath(new URL(`../${dir}`, import.meta.url))
  const pages = new Map<string, string>()
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((it) => it.endsWith('.md'))
  for (const file of files) {
    const rel = file.replaceAll('\\', '/')
    const slash = rel.lastIndexOf('/')
    const folder = slash === -1 ? '' : rel.slice(0, slash)
    const name = rel.slice(slash + 1)
    // readme 在站点中被重写为 index：站点首页与各卷首页按所在目录配对
    const stem = name === 'readme.md' ? 'index' : name.slice(0, -'.md'.length)
    const dest = `${folder ? `${folder}/` : ''}${stem}.md`
    const key = stem === 'index' ? folder : `${folder}/${stem.split('-')[0]}`
    pages.set(key, dir === 'books' ? dest : `${dir}/${dest}`)
  }
  return pages
}

/** 中英两侧文件名不同（中文标题 vs 英文 slug），语言切换不能靠替换 locale 前缀；
 *  按卷目录与章节编号把两边的页面配对，生成双向对照表 */
function buildI18nPaths(): Record<string, string> {
  const enPages = collectLocalePages('original')
  const result: Record<string, string> = {}
  for (const [key, zhPath] of collectLocalePages('books')) {
    const enPath = enPages.get(key)
    if (enPath) {
      result[zhPath] = enPath
      result[enPath] = zhPath
    }
  }
  return result
}

/** 无 frontmatter description 的页面从正文提取，行为与 vitepress-plugin-twitter-card 一致 */
function extractDescription(content: string, maxLength: number): string {
  const lines = content.split('\n')
  let start = lines.findIndex((it) => it.startsWith('# '))
  if (start === -1) {
    start = lines.findIndex((it) => it.startsWith('---'))
  }
  const text = lines
    .slice(start + 1)
    .filter((it) => !it.startsWith('#') && !it.startsWith('---') && !it.startsWith('![') && !it.startsWith('['))
    .join(' ')
    .trim()
  if (text.length <= maxLength) {
    return text
  }
  return `${text.slice(0, maxLength).trim()}...`
}

function getAbsPath(outDir: string, rel: string): string {
  if (rel.endsWith('.html')) {
    return path.join(outDir, rel)
  }
  if (rel.endsWith('/')) {
    return path.join(outDir, rel, 'index.html')
  }
  return rel
}

async function cleanHtml(html: string, baseUrl: string): Promise<string | undefined> {
  const dom = parse(html).querySelector('main > .vp-doc > div')
  for (const img of dom?.querySelectorAll('img') ?? []) {
    const src = img.getAttribute('src')
    if (src) {
      img.setAttribute('src', new URL(src, baseUrl).toString())
    }
  }
  return dom?.innerHTML
}

/** 章节 md 无 frontmatter.title，与 mark-magic 一致地从第一个 h1 提取标题 */
function findTitle(html: string): string | undefined {
  const h1 = parse(html).querySelector('h1')
  return h1?.textContent.replace(/\u200b/g, '').trim()
}

function compareUrl(left: ContentData, right: ContentData): number {
  if (left.url < right.url) {
    return -1
  }
  if (left.url > right.url) {
    return 1
  }
  return 0
}

/** 复刻 vitepress-plugin-twitter-card：首页使用站点信息，其余页面从正文提取描述 */
async function twitterMeta(
  pageData: PageData,
  ctx: TransformPageContext,
): Promise<{ title?: string; description?: string }> {
  if (pageData.frontmatter.layout === 'home') {
    return { title: ctx.siteConfig.site.title, description: ctx.siteConfig.site.description }
  }
  let description: string | undefined = pageData.frontmatter.description
  if (!description && pageData.filePath) {
    const content = await readFile(path.resolve(ctx.siteConfig.root, pageData.filePath), 'utf8')
    description = extractDescription(content, 160)
  }
  return { title: pageData.title, description }
}

// 在 transformHtml 中收集构建产物 html，供 buildEnd 生成 RSS 时把正文图片重写为绝对地址
const htmlMap: Record<string, string> = {}

/** 单条 RSS 内容：正文去掉零宽字符，图片重写为绝对地址 */
async function rssItemHtml(siteConfig: SiteConfig, it: ContentData): Promise<string | undefined> {
  let html = it.html?.replaceAll('&ZeroWidthSpace;', '')
  if (it.html?.includes('<img')) {
    const raw = htmlMap[getAbsPath(siteConfig.outDir, it.url)]
    if (raw) {
      html = await cleanHtml(raw, path.posix.join(hostname, siteConfig.site.base))
      it.html = html
    }
  }
  return html
}

// 英文侧边栏独立生成：scanStartPath 限扫 original/，其链接是相对路径（无前导斜杠），
// 补 /original/ 前缀后与 locale 页面 URL 匹配
const enSidebar = prefixSidebar(buildSidebar('original'), '/original/')

const i18nPaths = buildI18nPaths()

// 插件默认执行 `npx pagefind`，在某些 Windows/沙箱环境下 npx 会解析到工作区外的错误路径；
// 直接调用本地安装的 pagefind 可避开 npx，且 CI 与本地行为一致
const pagefindBin = fileURLToPath(new URL('../node_modules/pagefind/lib/runner/bin.cjs', import.meta.url))
const pagefindOutDir = fileURLToPath(new URL('../dist/docs', import.meta.url))
const pagefindCommand = `node "${pagefindBin}" --site "${pagefindOutDir}" --exclude-selectors "div.aside, a.header-anchor"`

const config: UserConfig = {
  title: '魔法少女小圆 - 珀耳塞福涅的华尔兹',
  description:
    '在一次次拯救鹿目圆失败之后，晓美焰愈发绝望……直到「绑架圆、把她锁进地下室、直到沃尔普吉斯之夜结束为止」——这样的点子听起来已经不算疯狂了。',
  sitemap: { hostname },
  ignoreDeadLinks: true,
  // srcDir 上移到仓库根后，排除仓库根下的非站点 md（根 README、分析文档、参考克隆）
  srcExclude: ['**/draft-*.md', 'readme.md', 'docs/**', 'mark-magic/**'],
  rewrites: {
    // 中文内容物理位于 books/ 下：剥掉 books/ 前缀使站点 URL 与现网一致（外链/RSS/评论不破坏）；
    // readme 规则必须在通配 .md 规则之前命中
    'books/readme.md': 'index.md',
    'books/:a/readme.md': ':a/index.md',
    'books/:a/:b/readme.md': ':a/:b/index.md',
    'books/:a/:b.md': ':a/:b.md',
    // original/（英文 locale 目录）的 readme 由以下通配规则重写
    ':a/readme.md': ':a/index.md',
    ':a/:b/readme.md': ':a/:b/index.md',
  },
  markdown: {
    breaks: true,
    attrs: false,
  },
  themeConfig: {
    nav: [
      { text: 'GitHub', link: 'https://github.com/KaiHuaDou/persephone-s-waltz' },
      {
        text: '社区',
        items: [
          { text: '原文（AO3）', link: 'https://archiveofourown.org/works/577310' },
          {
            text: 'epub 电子书',
            link: 'https://github.com/KaiHuaDou/persephone-s-waltz/releases/latest',
          },
        ],
      },
    ],
    sidebar: buildSidebar('books'),
    // 随 themeConfig 一并序列化到客户端，供 i18nRouting 查表
    i18nPaths,
    /** 两侧文件名不同，默认的「替换 locale 前缀」会指向对侧不存在的页面；
     *  按当前页 relativePath 查双向映射表，查不到时回到目标语言首页。
     *  该函数会被 toString 序列化后注入客户端，不能引用模块级变量 */
    i18nRouting(
      data: VitePressData<{ i18nPaths?: Record<string, string> }>,
      route: Route,
      targetLocale: string,
    ): string {
      const home = targetLocale === 'root' ? '/' : `/${targetLocale}/`
      const target = data.theme.value.i18nPaths?.[route.data.relativePath]
      if (!target) {
        return home
      }
      return `/${target.replace(/index\.md$/, '').replace(/\.md$/, data.site.value.cleanUrls ? '' : '.html')}`
    },
  },
  // 多 locale 时 vitepress 自动渲染语言切换器；locale 级配置深度叠加在根配置之上，
  // nav/中文侧边栏自动继承。root = 中文译文（books/），/original/ = 英文原文；
  // 英文侧 UI 文案即默认主题的英文默认值，只需设置标题与侧边栏；
  // 中文侧 UI 文案与 vitepress 官方 zh 文档的翻译一致
  locales: {
    root: {
      label: '简体中文',
      lang: 'zh-CN',
      themeConfig: {
        docFooter: { prev: '上一页', next: '下一页' },
        outline: { label: '页面导航' },
        lastUpdated: { text: '最后更新于' },
        langMenuLabel: '多语言',
        returnToTopLabel: '回到顶部',
        sidebarMenuLabel: '菜单',
        darkModeSwitchLabel: '主题',
        lightModeSwitchTitle: '切换到浅色模式',
        darkModeSwitchTitle: '切换到深色模式',
        skipToContentLabel: '跳转到内容',
        notFound: {
          title: '页面未找到',
          quote: '但如果你不改变方向，并且继续寻找，你可能最终会到达你所前往的地方。',
          linkLabel: '前往首页',
          linkText: '带我回首页',
        },
      },
    },
    original: {
      label: 'English',
      lang: 'en-US',
      // /original/ 页面导航栏标题显示英文书名，点击由默认主题导航到 locale 根 /original/
      title: "Persephone's Waltz",
      themeConfig: { sidebar: enSidebar },
    },
  },
  vite: {
    publicDir: './static',
    plugins: [
      pagefindPlugin({
        indexingCommand: pagefindCommand,
        customSearchQuery: (input: string) => {
          const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' })
          const result: string[] = []
          for (const it of segmenter.segment(input)) {
            if (it.isWordLike) {
              result.push(it.segment)
            }
          }
          return result.join(' ')
        },
        btnPlaceholder: '搜索',
        placeholder: '搜索文档',
        emptyText: '空空如也',
        heading: '共：{{searchResult}} 条结果',
      }),
    ],
  },
  outDir: './dist/docs',
  async transformPageData(pageData, ctx): Promise<void> {
    pageData.frontmatter.head ??= []
    const { head } = pageData.frontmatter
    if (head.some((it: [string, Record<string, string>]) => it[1]?.name === 'twitter:card')) {
      return
    }
    const meta = await twitterMeta(pageData, ctx)
    head.push(
      ['meta', { name: 'twitter:card', content: 'summary' }],
      ['meta', { name: 'twitter:title', content: meta.title }],
      ['meta', { name: 'twitter:description', content: meta.description }],
    )
  },
  transformHtml(code, id): void {
    if (!/[\\/]404\.html$/.test(id)) {
      htmlMap[id] = code
    }
  },
  async buildEnd(siteConfig): Promise<void> {
    const feed = new Feed({
      id: hostname,
      title: siteConfig.site.title,
      description: siteConfig.site.description ?? '',
      copyright: 'Copyright © 2026 ErinPtah. Built with feed.',
      link: hostname,
    })
    // RSS 仅收录中文译文（books/），英文原文 original/ 天然不在 glob 范围内
    const posts = await createContentLoader('books/**/*.md', {
      excerpt: true,
      render: true,
      globOptions: {
        ignore: ['**/99/**'],
      },
    }).load()
    // 排序副本而非原地排序：toSorted 依赖 ES2023 lib，oxlint 的类型检查不认 tsconfig 的 ESNext lib
    const latest = [...posts].sort(compareUrl).slice(posts.length - 10)
    for (const it of latest) {
      const html = await rssItemHtml(siteConfig, it)
      feed.addItem({
        title: it.frontmatter.title ?? findTitle(it.html ?? ''),
        id: `${hostname}${it.url}`,
        link: `${hostname}${it.url}`,
        content: html,
        date: it.frontmatter.date,
      })
    }
    await writeFile(path.join(siteConfig.outDir, 'rss.xml'), feed.rss2())
  },
}

export default defineConfig(config)
