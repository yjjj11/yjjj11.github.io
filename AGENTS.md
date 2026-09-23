## Development

When starting the dev server, use background mode:

```
astro dev --background
```

Manage the background server with `astro dev stop`, `astro dev status`, and `astro dev logs`.

## 本项目的两条硬约束

**`src/content/**` 不要改。** 已发布文章的正文一个字都不动。

**聊天页（`src/pages/chat.astro`）的类名不能改名。** `chat-msg` / `chat-msg--user` /
`chat-msg--ai` / `is-streaming` 这四个是 `/tmp/jstest/chat.mjs` 那 163 项断言的抓手，
改名等于把回归网全撕了。

## Vue 的边界

全站只有**一个** Vue 岛：`src/components/TerminalBot.vue`（`/home/` 终端窗格里的站长形象）。
`astro.config.mjs` 里那句 `vue()` 就是为它一个组件加的，`/home/` 会因此多出约 29 KB gzip
（Vue runtime 24.9 KB + 岛 1.0 KB + 引导 3.4 KB），走 `client:visible` 不进关键路径。

**这个 SFC 不写 `<style>`**，视觉全在 `global.css` 的 `.term-bot*` 里。两个原因：SSR 首帧
即最终样子（不用等 CSS chunk）；样式不会跟着组件的引用范围扩散出去——组件里的 `<style>`
只要被 layout 引入就会漏进全站共享 chunk（ChatWidget 当年就是这么漏的）。新增视觉请继续
写在 `global.css`。

**聊天页刻意保持原生 JS**，不迁 Vue。那页的流式渲染、XSS 消毒、停止/重生成/复制全是内联
脚本（`is:inline`），因为内联脚本 jsdom 会真的执行，那 163 项断言才跑得起来；打包版脚本
jsdom 不执行（marked 的入口因此只能做成一个 `window.__marked` 桥接 + `zyj:md-ready` 事件）。

## 样式的作用域陷阱

**runtime `createElement` 出来的节点匹配不到 Astro 的 scoped 样式**（那些规则带
`data-astro-cid-xxx`）。聊天页里所有 JS 生成的内容（`.chat-md` 及其子孙、`.chat-think`、
`.chat-actions`）都写在 `<style is:global>` 里，并带 `.chat-page` 前缀。

另外：**组件根元素会吃到父组件的 scope**，子组件自己的元素不会。所以 `.term-bot` 的样式
不能指望 `TerminalHero.astro` 的 scoped 块。

## 文档

Full documentation: https://docs.astro.build

Consult these guides before working on related tasks:

- [Adding pages, dynamic routes, or middleware](https://docs.astro.build/en/guides/routing/)
- [Working with Astro components](https://docs.astro.build/en/basics/astro-components/)
- [Using React, Vue, Svelte, or other framework components](https://docs.astro.build/en/guides/framework-components/)
- [Adding or managing content](https://docs.astro.build/en/guides/content-collections/)
- [Adding styles or using Tailwind](https://docs.astro.build/en/guides/styling/)
- [Supporting multiple languages](https://docs.astro.build/en/guides/internationalization/)
