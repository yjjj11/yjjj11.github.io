# 依赖清单

把项目拉下来之后要装什么、每条是干什么用的、哪些其实是白装的。

**版本只写到主版本号**，具体到补丁号以 `package-lock.json` 为准——那份文件是锁死的，
`npm ci` 照它装，装出来的东西每次都一样。这里写宽一点是为了这份文档不用跟着每次小升级改。

## 先决条件

| | 要求 | 为什么 |
| --- | --- | --- |
| Node.js | **≥ 22.12** | 这个下限是 Astro 7 自己声明的（`astro` 的 `engines`）。另外服务端用到了 `AbortSignal.any`（需要 Node ≥ 20.3）——聊天中止那条链路靠它 |
| npm | ≥ 9.6.5 | 同样是 Astro 7 声明的下限 |

装 Node 的方式见 `DEPLOY.md` 第一节。

## 一条命令

```bash
npm ci
```

`npm ci` 而不是 `npm install`：前者严格照 `package-lock.json` 装，而且会先删掉
`node_modules` 重来，能保证服务器上装出来的和你本地一模一样。

## 装什么

| 包 | 版本 | 干什么的 | 用在哪 |
| --- | --- | --- | --- |
| `astro` | 7 | 框架本体：页面、内容集合、构建、字体 | 全部 |
| `@astrojs/node` | 11 | SSR adapter（standalone）。服务器上跑的就是它产出的 `dist/server/entry.mjs` | `astro.config.mjs` |
| `@astrojs/markdown-remark` | 7 | 在**服务端**把 Markdown 渲染成 HTML | `src/server/` 下 5 个文件——正文在线编辑保存后要立刻拿到渲染结果，不能等下一次构建 |
| `@astrojs/mdx` | 7 | 让内容集合认 `.mdx` | `src/content.config.ts` 里四个集合的 glob 写的是 `**/*.{md,mdx}` |
| `@astrojs/rss` | 4 | 生成 `/rss.xml` | `src/pages/rss.xml.js` |
| `@astrojs/sitemap` | 3 | 生成 `sitemap-index.xml` | `astro.config.mjs` |
| `@astrojs/vue` + `vue` | 7 / 3 | 全站唯一一个 Vue 岛 | `/home/` 上的站长形象 `src/components/TerminalBot.vue` |
| `marked` | 18 | 在**浏览器**里把流式 Markdown 渲染成 HTML | `/chat/`，见 `src/pages/chat.astro` |
| `sharp` | 0.35 | Astro 的图片处理后端 | `src/layouts/BlogPost.astro` 里的 `<Image>` |

## 几条要说明的

### 全都放在 `dependencies` 里，没有 `devDependencies`

这是刻意的。这个项目没有任何一条「只在开发时用得上」的依赖，而生产环境可能用
`npm ci --omit=dev` 装——放错地方会直接构建失败。不要为了「看着整洁」把
`@astrojs/*` 挪进 devDependencies。

### `sharp` 目前其实没在干活

`heroImage` 是 `src/content.config.ts` 里一个**可选**字段，而 33 篇正文里**一篇都没设**，
所以 `<Image>` 那个分支从来没渲染过，sharp 在构建期一次都没被调用。

但它不该删：一旦有哪篇正文填了 `heroImage`，缺了它 Astro 会退回空操作图片服务
（图不会报错，只是不做优化）。何况它本来就是 `astro` 自己的依赖，删掉这一行
`npm ci` 照样会把它装进来——留在这里只是把「这个版本我用过」写明白。

### `marked` 的版本是锁死的

`package.json` 里它写的是精确版本（没有 `^`），其余都是 `^`。因为它被用在
**运行时解析模型输出**这条路径上，而那套渲染/消毒代码（`safeHref`、`scrubAttrs`、
`configureMarked` 覆盖 renderer）跟 marked 的 renderer 签名是绑死的。
主版本一动，`html` / `code` / `link` 这几个 renderer 的参数形状就变，渲染管线会静默走样。
升级它的时候请连着 `/tmp/jstest/chat.mjs` 那 163 项断言一起跑。

### 没有任何 CSS 框架

样式是手写的，编译进 `src/styles/global.css`。不要引入 Tailwind 之类的——
这个站的深色终端观感是一整套手调的值，混进工具类只会两套体系打架。

### 新增依赖的规矩

`vue` / `@astrojs/vue` 是唯一一次例外，为的是 `/home/` 上那一个岛，代价是
`/home/` 多出约 29 KB gzip。**这个边界不要再放宽**：聊天页刻意保持原生 JS，
理由写在 `AGENTS.md`。要加新依赖之前先确认它真的省不掉。
