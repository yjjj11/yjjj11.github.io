## Development

When starting the dev server, use background mode:

```
npm run dev -- --background
```

Manage the background server with `astro dev stop`, `astro dev status`, and `astro dev logs`.

生产形态只有一种：`npm start`（= `node scripts/start.mjs serve`），
默认监听 `0.0.0.0:8080`（WSL2 下 Windows 侧才连得进来；要收窄就 `HOST=127.0.0.1`）。
`PORT` / `HOST` 都可以用环境变量覆盖。

## 配置与机密：两个文件，别搞混

**绝不把密钥写进 `.env`。** Vite 会在构建时把 `.env` 里的**每一个**变量序列化进
`dist/server`（SSR 那份 `import.meta.env`），写在那儿等于把密钥打进构建产物——
实测过：`dist/server/chunks/chat_*.mjs` 里出现过一行明文的 `DEEPSEEK_API_KEY`。
而且它还会架空军线上「改 systemd 的 `Environment=` 不用重新构建」这个设计，
因为 `process.env` 为空时兜底命中的正是那个被编译进去的旧值。

| 文件 | 放什么 | 进 dist？ |
| --- | --- | --- |
| `.env` | 非机密配置：API 地址、模型名、限额 | 会（等于公开） |
| `secrets.env` | `DEEPSEEK_API_KEY` 等机密 | 不会 |

`secrets.env` 刻意不叫 `.env.local` 之类——Vite 会读所有 `.env*`。两个文件都由
`scripts/start.mjs` 注入进程环境，所以 `npm run dev` / `npm start` 都会自动带上。
真进程环境优先于这两个文件，systemd 的 `Environment=` 因此能随时盖过它们。

改完 `.env` 记得重新构建（它是编译期的值）；改 `secrets.env` 只要重启进程。

## 登录 / 在线编辑

**只有一套构建，它就是公网那套。** 2026-09-24 之前分成 `npm run build`（公网）
和 `npm run build:edit`（本机编辑），因为写接口没有任何鉴权、只能靠「只监听 127.0.0.1」
兜底。现在写接口常驻，**登录**取代了那条物理约束。

登录成功后解锁三件事：改正文、发新内容、聊天不限次数。

- 账号存 **`data/site.db`**（和 `data/quiz.db` 同一个目录，同样不在 git 里）：
  `node scripts/admin.mjs set yjj 0000` / `list` / `del yjj`。
  口令用 `scrypt` 加盐哈希，会话表里存的是 token 的 sha256——**两者都不存明文**。
- **`data/` 丢了 = 账号没了**，要在新机器上重跑一次 `admin.mjs set`。
- 防线是三层，改任何一个都别拆掉另外两个：`src/middleware.ts` 拦 `/api/content/*`
  和 `/api/quiz/admin/*`（两个正则，见 `GUARDED` / `GUARDED_QUIZ`）→ 未登录 401；
  每个写路由内部各自再调一次 `requireAdmin()`；带 `Origin` 的跨站变更请求 403。
  登录接口本身按 IP 限流（连错 5 次锁 15 分钟）。
  ⚠️ 公开的四条 `/api/quiz/next` / `answer` / `list` / `item` **不在**守卫名单里，
  别把它们一起锁上——那是给未登录访客用的（刷题 + 总览）。
  写的那两条（`/api/quiz/admin/edit` / `import`）才在 `GUARDED_QUIZ` 里。
- 编辑器是否渲染的判据是 **`Astro.locals.admin`**（每个请求解析一次），
  不是任何构建期常量。以前那个 `__CONTENT_EDIT__` / `vite.define` 已经删了。
- **谁按请求渲染、谁预渲染，由 `astro.config.mjs` 的 `astro:route:setup` 决定**：

  | 页面 | 渲染 | 原因 |
  | --- | --- | --- |
  | 四个详情页（`blog`/`projects`/`solutions`/`notes` 的 `[...slug]`） | 按请求 | 改完正文刷新即见 |
  | 三个列表页（`blog`/`notes`/`solutions` 的 `index`） | 按请求 | 新建的内容要立刻出现在列表里 |
  | `/home/`（`pages/home.astro`，带卡片和搜索索引的首页） | 按请求 | 全局搜索索引是内联序列化进 HTML 的，不跟着走就是「新建了一篇，首页搜不到」 |
  | `/`（`pages/index.astro`，「按任意键」那一屏）、`/about/`、`/quiz/`、`/chat/`、`/projects/`、`/rss.xml`、`/robots.txt` | 预渲染 | 不显示内容列表，没有「新建了看不见」的问题 |

  **注意 `/projects/` 是预渲染的**：它不在可新建白名单里（项目页必填 github 链接和难度星级，
  手机上填不动），所以列表内容不会因为新建而变。但**项目的详情页是 SSR**，改正文照样立刻可见。
- 预渲染的页面拿不到登录态（产物在运行时就是个静态文件，中间件不参与，`locals.admin`
  恒为 `undefined`），所以「＋」新建按钮**不出现在那几页上**。要把某页也变成可编辑，
  就在 `astro:route:setup` 里给它加一条规则。
- **站点跑在明文 http 上**（无域名、无 HTTPS），所以会话 cookie **不能**加 `Secure`
  （加了浏览器不会回传，登录会静默失败）。将来上了 HTTPS 再打开 `COOKIE_SECURE=1`。
  密码和 cookie 目前是明文过网的，4 位口令 + 公网 = 会被扫，详见 `DEPLOY.md` 第九节。

## 本项目的两条硬约束

**`src/content/**` 不要改。** 已发布文章的正文一个字都不动。

**聊天页（`src/pages/chat.astro`）的类名不能改名。** `chat-msg` / `chat-msg--user` /
`chat-msg--ai` / `is-streaming` 这四个是那套 163 项 jsdom 断言的抓手，改名等于把回归网全撕了。

> 那套断言脚本当时放在 `/tmp/jstest/`，**现在已经不在了**（/tmp 会被清）。约束照旧有效，
> 但别以为还有一张网兜着——改这四个类名之前先手写一遍检查。

## 测试：`npm run test`

**先 `npm run build`**（两个脚本验的都是构建产物 + 真服务，不是源码）：

```bash
npm run build && npm run test
```

| 脚本 | 覆盖什么 | 断言数 |
| --- | --- | --- |
| `scripts/test-auth.mjs` | 起真服务 + 临时 DATA_DIR，验登录、写接口鉴权、/admin/ 页面、题库接口（读公开 / 写要登录）、按学科分层的 facets、锁定 | 143 |
| `scripts/test-quiz-page.mjs` | 拿 `dist/client/quiz/index.html` 喂 jsdom，真的去点按钮 | 254 |
| `scripts/test-chat-page.mjs` | 拿 `dist/client/chat/index.html` 喂 jsdom，桩掉 `/api/chat` 与侧边栏接口，验请求协议、Agent 工具事件、`threadId`、重新生成、侧边栏新对话 / 切换 / 重命名 / 插件按钮 | 35 |

聊天页的内联脚本现在有一张基础回归网（`test-chat-page.mjs`），但原来那 163 项细粒度断言
（流式节流、消毒、停止等）没有重建；改聊天页四个类名抓手（`chat-msg` / `chat-msg--user` /
`chat-msg--ai` / `is-streaming`）前仍要手写检查。

两条纪律，改测试之前先读：

- **绝不拿真实内容当测试数据。** 以前出过事：测试往真笔记里写，把内容覆盖了。
  所以凡是「发写请求」的用例都刻意让它**死在参数校验上**（未知 collection → 400），
  既证明鉴权过了、又保证磁盘一个字节没动。跑完还会核对 `src/content` 和 `data/` 的文件清单。
- **触发锁定的用例必须放最后。** 限流是进程内存里按 IP 记的，而所有请求都来自 127.0.0.1
  同一个 IP——放中间会让后面所有登录都 429。

断言页面内容时用 `id="x"` / `class="x"` 这种**带引号**的写法，别用裸的 `x`：
scoped `<style>` 每次都会输出（里面有 `.admin-list {`），`<script is:inline>` 也在条件块外面，
裸字符串会出现**假绿**——元素根本没渲染，断言照样通过。

## 聊天 / Agent（LangGraph + RAG + 记忆）

2026-12 重构：`/api/chat` 不再是「把 messages 原样转发给 DeepSeek」，而是
**LangGraph ReAct Agent**，带服务端记忆、工具调用和 RAG。

- **依赖**：`@langchain/core` / `@langchain/deepseek` / `@langchain/langgraph`（用
  `prebuilt` 的 `createReactAgent`）/ `@langchain/textsplitters` / `zod` /
  `@huggingface/transformers`（本地 ONNX 嵌入，无需额外 key）。
- **文件**：
  - `src/server/chat.ts`：鉴权、每日额度、SSE 协议转换、超时看门狗（请求头结构没变，
    新增 `X-Chat-Thread`；每帧仍是 OpenAI 形状的 `choices[0].delta.content` /
    `reasoning_content`，另加 `{type:'tool_start'|'tool_end', name}` 事件帧）。
  - `src/server/agent.ts`：系统提示词、`runAgent()`（`streamEvents v2` 消费流式 chunk，
    同时把思维链和正文分开）、预热。
  - `src/server/agent-tools.ts`：三个工具 —— `search_knowledge`（RAG 检索）、
    `read_article`（读全文）、`list_articles`（列清单）。
  - `src/server/rag-store.ts` + `rag-embeddings.ts`：**向量库是 SQLite**
    `data/rag.db`（`node:sqlite`，暴力余弦相似度；语料只有几百块，毫秒级），
    套了 LangChain `VectorStore` / `Embeddings` 适配。**嵌入模型选
    `Xenova/bge-small-zh-v1.5`（q8，512 维）**，查询侧带 BGE 中文检索指令前缀。
  - `src/server/agent-memory.ts`：`data/agent.db` 里两张表——**对话表 `conversations`**
    （`id` / `visitor_id` / `title` / `title_auto` / `created_at` / `updated_at`）和
    **历史记录表 `chat_messages`**（`conversation_id` / `role` / `content` / `created_at`）。
    老库的 `thread_id` 列会在 `init()` 里自动重命名成 `conversation_id` 并回填 conversations。
    每次取最近 `AGENT_MEMORY_MESSAGES`（默认 20）条「用户 + 最终回答」，不存工具中间消息和思维链。
  - `src/server/chat-conversations.ts`（`GET/POST/PATCH /api/chat/conversations`）与
    `src/server/chat-history.ts`（`GET /api/chat/history`）：侧边栏对话列表的新建 / 列表 /
    重命名 / 按对话回显历史。用浏览器本地匿名 `visitorId`（localStorage `zyjs-chat-visitor`）
    隔离访客的对话；标题由第一条用户消息自动生成（24 字截断），手动重命名后 `title_auto=0` 不再自动改。
- **请求协议**：前端只发 `{ message, threadId, visitorId, userKey, regenerate }`，`threadId`
  就是对话表里的 `conversations.id`，存在浏览器 localStorage（`zyjs-chat-thread`）。
  侧边栏「新对话」/ 顶部「清空」都会换一个新对话 id（旧对话留在列表里）；
  `regenerate: true` 时服务端删掉该对话最后一条 assistant 消息、复用最后一条用户提问。
  兼容旧客户端：带 `messages` 数组时取最后一条 user 消息。
- **RAG 同步**：只读 `src/content/**`，绝不写。每次检索前按
  `(size, mtime, sha1)` 增量检查 34 篇内容，改过的文件重新分块（先按 `##`/`###` 切小节，
  再用 `RecursiveCharacterTextSplitter` 切长块）并嵌入；删掉的文件清掉对应块。
  `data/rag.db` / `data/agent.db` 和 `data/quiz.db` 一样不在 git 里。
- **模型缓存**在 `data/models/<模型 id>/`（不在 `node_modules`，`npm ci` 会清掉它）。
  首次启动会下载模型；本机访问 huggingface.co 需要代理时，先把文件下载到
  `data/models/Xenova/bge-small-zh-v1.5/`（`config.json` / `tokenizer.json` /
  `tokenizer_config.json` / `special_tokens_map.json` / `vocab.txt` /
  `onnx/model_quantized.onnx`）。预热在路由模块加载时触发，**`DATA_DIR` 被设成临时目录时
  跳过**（测试不下载模型、不碰真 data）。首次构建索引实测约 4 秒。
- **`.npmrc` 的 `onnxruntime_node_install=skip`**：`onnxruntime-node` 的 postinstall 在
  linux/x64 会去 NuGet 下 CUDA 12 二进制（我们只用 CPU，包内已带 `libonnxruntime.so`），
  网络不通时会让 `npm install` / `npm ci` 整个失败。npm 会对这个自定义键打一行
  `Unknown project config` 警告，是预期的。
- `astro.config.mjs` 的 `vite.ssr.external` 把 `@huggingface/transformers` /
  `onnxruntime-node` 等原生依赖留给运行时从 `node_modules` 解析，不要删。

## 题库 / 刷题页

题库是**从笔记派生出来的**：`src/content/notes/*.md` 里每个 `### 标题` 是一道题，
答案是它到下一个 `##`/`###` 之间的正文。派生只发生在服务端，**笔记文件一个字节都不改**。

- 数据落在 **`data/quiz.db`**（SQLite，用 Node 内置的 `node:sqlite`，没有新增任何依赖）。
  位置的理由：重发布是 `git pull && npm ci && npm run build`，`npm ci` 会删掉重建
  `node_modules/`、`astro build` 会覆盖 `dist/`——`data/` 是唯一能活过这一步的可写位置。
  代价是**它不在 git 里**，备份方式见 `DEPLOY.md`。
- **两个计数器是全局共享的一份**，不是每人一份。站点在公网，任何人点「会 / 不会」都会改这个
  数字，所以「正确率」是所有访问者合计的。这是明确选定的行为；要改成每人一份就加一张
  `(访客 id, 题 id)` 表，题目表本身不用动。
- ⚠️ **但页面上不再显示它们了**（2026-09-24 用户要求去掉「已刷 / 正确率 / 正确次数」）。
  页头那行 `.quiz-overview`（`paintOverview()`）现在**只留「待补充 N 题」**，
  题全补完就整行 `hidden`。**记账没停**：`/api/quiz/answer` 照旧 `times += 1`、
  `correct += knew`，两个列和 `overview()` 都还在——哪天想再把统计放回来
  （或做「每人一份」），数据是连续的，不会从今天断档。要连记账一起去掉是另一件事，
  得动 `quiz-answer.ts` 和那两列。
- 同步靠指纹短路（`meta.sync_fingerprint`），**每次请求都会检查一次**，所以改完笔记刷新即可
  生效，不用重启。指纹里带着 `SYNC_VERSION`——**改动提取逻辑或题型映射表时记得把它 +1**，
  否则新逻辑会被旧指纹挡住。判据只有库里那一行，进程内不另存缓存。
- 同步写库走 upsert，`SET` 里**绝不包含 `times` / `correct`**：笔记改一个字不能把刷题记录清零。
- `node:sqlite` 目前是实验性 API，启动时会打一行
  `ExperimentalWarning: SQLite is an experimental feature`——**预期内，刻意不抑制**。
  部署机可以这样验：`node -p "typeof require('node:sqlite').DatabaseSync"` 要打印 `function`。
- `node:sqlite` 是**懒加载 + 动态 import** 的。别把它提到模块顶层静态 import：那个模块被
  `/api/quiz/*` 静态引用，顶层抛错会让整个服务起不来，而不是只坏刷题页。
- **刷题页刻意不带页脚**（`BaseLayout` 的 `footer={false}`）。那一页是一屏一道题连着刷的，
  页脚的技术标签和版权行既不参与阅读，还压在手边碍事。页脚是 `BaseLayout` 渲染的、
  是 `.quiz-page` 的**兄弟**节点，带不上刷题页的 cid，所以走的是渲染开关而不是
  `footer { display:none }`（后者只能上 `is:global`，那种写法漏过样式，见 ChatWidget 先例）。
  其余 40 个页面照旧渲染页脚——**别把这条当 bug「修」回去**。

**布局**：`.quiz-layout` 是 `grid-template-columns: 15rem minmax(0, 1fr)`——左栏 `.quiz-side`
放三个常驻筛选：**学科 / 题型 / 章节**（`刷题 / 总览` 那个开关也在这儿），右栏 `.quiz-main`
放卡片和总览面板。三个筛选的候选项全是服务端算的 facets（没有第二份表）；
⚠️ **题型和章节是按学科列的**（学科 → 章节这条层级，见下面「章节」那一节）。
（15rem 是 2026-09-25 换浅色 UI 时从 13rem 加宽的：侧栏现在是一整块留白充足的白色面板，
而且登录后 `刷题 / 总览 / 导入题目` 是**三颗** chip，窄了会折行。窄屏不受影响——
下面那条媒体查询把整列压成 `1fr`。）
`minmax(0, 1fr)` 里的 `0` 是必须的：写成 `1fr` 的话答案里的长代码块会把整列撑破。
`@media (max-width: 720px)` 退回单列，侧边栏在 DOM 里靠前，自然落成卡片上方一行。
总览面板的**列表**放**主栏**，不放侧边栏——15rem 塞不下列表；
但**筛选留在侧边栏**，和刷题模式复用同一组参数 `subject` / `kind` / `chapter`（总览模式的
`#quiz-admin-state` 也挂在 `.quiz-filters` 里，理由就是复用那一组）。
⚠️ `#quiz-admin` 那个块（刷题 / 总览 chip 那一行）**自 2026-09-25 起对所有人常驻可见**，
模板里没有 `hidden`，脚本也不再有 `adminBox` 这个引用——别照着旧印象给它加回隐藏逻辑。

**卡片内部**（`.quiz-card`）是**普通块级流**，DOM 顺序 = 视觉顺序：
标签 `.quiz-meta` → 题干 `.quiz-question` → 按钮 `.quiz-actions` → 答案 `.quiz-answer`。

「会 / 不会」落在卡片**右下角**的做法是两条 CSS，不是网格：

- `.quiz-question { min-height: 7rem }`——题目区垫一块固定高度，卡片因此「长一点」，
  题干不再和按钮死死挨着（6rem → 7rem 是浅色 UI 那次跟着字号一起调的：题干从
  1.14em 长到 1.26em，行高也从 1.65 放到 1.72，垫的高度得同步涨，否则「三行题的余量」
  这个设计意图就没了）。**只断言 `≥ 4rem`**，所以调这个数不会碰红回归网；
- `.quiz-actions { justify-content: flex-end }`——按钮贴右缘。

⚠️ **别为了「按钮和标签并排」把卡片改成网格**（2026-09-24 试过）：按钮会跑到卡片的
**右上角**，用户当场退回来。用户要的是**右下角**——靠上面那两条，
不是靠把按钮挪到标签那一行。回归网里 §2 有一条 `declOf('.quiz-actions','grid-area') === null`
盯着这件事，还有一条断言题干区 `min-height ≥ 4rem`。

### 刷题页的浅色主题（`html.theme-light`）—— 全站唯一的第二种皮肤

**只有 `/quiz/` 是浅色**（2026-09-25 用户要求：「换个浅色的 UI…可以和整站风格完全不同，
要求动效和交互好看顺畅，颜色偏浅偏现代化」）。其余 40 个页面和聊天页**一个字没变**，
仍然是深色终端主题。做法是**换变量**，不是换样式：

- `global.css` 末尾有一个 `html.theme-light { … }` 块，把 `:root` 那套变量
  （`--bg` / `--bg-panel` / `--border` / `--accent` / `--green` / `--red` / 三档阴影…）
  重新赋一遍**同名**的值。全站样式几乎都是变量驱动的，所以页头、导航、`.btn`、`.chip`、
  表单控件、`.prose` 排版、代码块这些共享组件**自动**跟着变浅，不需要各写一份。
- 开关是 `BaseLayout` 的 `theme` 属性（`quiz.astro` 传 `theme="theme-light"`）。
  ⚠️ 那个类必须落在 **`<html>`** 上（`BaseLayout` 里是 `class={theme}`）：`--*` 定义在
  `:root`，也就是 `<html>`，变量得在**同一个元素**上被覆盖，`<html>` 级的规则
  （`color-scheme`、`scrollbar-color`）才会跟着走。
- ⚠️ **新增变量时两边都要加，而且名字必须 1:1。** 浅色块里只该出现**值**的不同，
  不该出现「浅色下这个变量不存在」——那样引用它的地方会静默回落到深色值。
- 颜色是**按对比度选的，不是按好看选的**：`--accent: #5b4bf5`（白底 5.6:1，能当正文色用）、
  `--green: #047857`（5.0:1）、`--red: #dc2626`（4.8:1）。深色主题那两个绿红直接搬过来
  在白底上只有 2.2:1 / 3.6:1，站点那个琥珀色 `#e3b341` 更是 1.9:1——**别搬**。
- 浅色块里所有规则都带 `html.theme-light` 前缀（或用 `.quiz-page .xxx` 限定），
  **不许写裸选择器**：那会漏进 `.chat-page` 和其它页面。
- 这一页的动效（换题、答案展开、浮层出入场、chip 弹一下、列表行 hover）**全都要**在
  `prefers-reduced-motion: reduce` 下关掉。两个块各管一摊：scoped 的管页面结构里的节点，
  `is:global` 里的管 `createElement` 出来的列表行——**改了动效记得两边都看**。

### ⚠️ `[hidden]` 有一层优先级陷阱（真实踩过）

浏览器内置的 `[hidden] { display: none }` 优先级是**最低**的，作者样式里任何一句
`display:` 都能把它盖掉。`.quiz-admin-panel` / `.quiz-overlay` / `.quiz-modal` / `.quiz-item-view`
全都是 `display: flex`，所以 `hidden` 设上了元素照样显示——
2026-09-24 真实表现：**未登录访客在刷题页上看见了导入表单和答案编辑器**。
兜底规则在 `quiz.astro` 末尾的 `<style is:global>` 里，**别删**：

```css
.quiz-page [hidden] { display: none !important; }
```

`test-quiz-page.mjs` 的 §0 节盯着它：解析产物 CSS 找出所有 `[hidden]` + `display:none !important`
的规则，再拿 jsdom 的 `el.matches()` 逐个验证每个可隐藏节点都被罩住（节点清单是 `HIDEABLE`，
新增带 `hidden` 的节点要往那张表里加一条）。反过来，**常驻可见的节点绝不能进那张表**——
表里每个节点都得**初始带 `hidden`**，塞一个永远可见的进去，那一节会立刻红。
`#quiz-chapter` 就是这种「常驻」的（§10b 有一条反向断言盯着它没有 hidden）。
**别把它改成行为测试**：jsdom 让 UA 的 `[hidden]` 盖过作者样式，和真浏览器相反，
`getComputedStyle` 永远返回 `none`，是个假绿——只能做结构断言。

### 题库总览（列题 / 看答案）—— 对所有人开放

**总览是公开的**（2026-09-25 用户要求：「把管理换成总览，所有人都可以看到并且筛选」）。
所以侧边栏那行 `刷题 / 总览 / 导入题目` 里，**前两颗对所有人常驻可见**，
只有第三颗（`#quiz-import-open`）是登录后才出现的。切到「总览」后**右侧先是列表**——
筛选（学科/题型/章节/答案状态）在左侧边栏，点列表里的一条**弹出浮层**。
浮层有**两态**：

- **看**（`#quiz-item-view`，所有人）：题干（纯文本，`#quiz-edit-question`）+ **md 渲染后的答案**
  （`#quiz-item-answer`，走 `/api/quiz/item`）；答案框标题行右边那颗**`#quiz-edit-toggle`
  「修改答案」只有 canAdmin 才露出来**——就是用户说的「在答案显示框的旁边增加一个修改答案」。
- **改**（`#quiz-edit-form`，默认 `hidden`）：点那颗按钮才切过来，里面还是原来那套编辑器。

浮层的 id 仍然叫 `quiz-edit-*`（`#quiz-edit-overlay` / `#quiz-edit-question` …）：
它是回归网里的一整族抓手，为了改名去动二十几条断言不划算，而且这层**确实**还是那个编辑浮层。
新的那几个节点用诚实的新名字：`#quiz-item-view` / `#quiz-item-answer` / `#quiz-item-empty` /
`#quiz-item-source-wrap` / `#quiz-item-msg` / `#quiz-edit-toggle`。

**结论：读公开，写要登录。** `/api/quiz/list`（列题，原 `/api/quiz/admin/list`）和
`/api/quiz/item`（点开一道，渲染答案）是公开的；`/api/quiz/admin/edit` / `import`
（补答案 / 改章节 / 删题 / 导入）一个字没动，仍然要登录。
`#quiz-edit-toggle` 只是**显示开关，不是安全边界**，真正的门在服务端。

⚠️ **「看」那一态**拿答案走的是 `/api/quiz/item` 而不是把答案塞进列表：列表一页 50 条、
手填答案上限 512KB，每次翻页渲染 50 份 markdown 是白烧 CPU。
列表请求回来是**连着点**的，所以 `openItem()` 里有个递增的 `itemSeq` 挡迟到的响应
（回来先比对序号，不一致就整个丢弃）——否则上一题的答案会盖到刚点开的那道题上。

### 题库管理（导入题目 / 补答案）

导入表单同理（点「导入题目」才弹）。两个表单都不用常驻版面。

**两个表单是悬浮层**（`#quiz-import-overlay` / `#quiz-edit-overlay`），位置有两层讲究：

- 它们是 `.quiz-page` 的直接子节点，在 `.quiz-layout` **外面**。为什么不放主栏里？
  因为它们 `position: fixed`，本来就脱离文档流，放哪儿视觉上都一样；放在 layout 外面
  才能保证「版面上看不见」是**结构事实**，而不是「碰巧被 fixed 挪走了」。
- `.quiz-overlay` 是 `position: fixed; inset: 0` 的 flex 容器 + `justify-content/align-items: center`
  ——这就是「悬浮在屏幕中央」。 `.quiz-modal` 自己 `max-height` + `overflow-y: auto`，
  答案很长时关闭按钮不会被顶出屏幕。
- 关闭有三条路：右上角 `×`、点背景、按 Esc。点弹窗**内部**不关（只有背景才算点外面），
  实现是 `dismissOnBackdrop(overlay, close)`：`e.target === overlay` 才关。

按「刷题」或「总览」切模式时 `setMode()` 会顺手 `closeEditor()` + `closeImport()`——
在总览里开着悬浮层再切回刷题模式，两个表单必须一起收掉
（`test-quiz-page.mjs` §22 先开着再切，断言这一点）。

**`ready` 就是「有没有答案」那一列，不要另加一列。** 它由 `substantial(answer)` 算出来
（`quiz-extract.ts`）：答案里只要有一行「非空且不以 `>` 开头」就是 1。没答案的题答案是
`> **待补充**` 这类写在笔记正文里的占位符，`ready = 0`。再加一列「是否有答案」只会造出
第二个真相来源。

⚠️ **但 `ready = 0` 不再是「抽不到」的意思**（2026-09-25 改的）。
用户要求「原来没有答案的题目统统可以出现在刷题和总览界面，只不过答案显示框为空，
并在框外提示管理员还没有设置答案」——所以：

- `drawQuestion` 里**不再有** `WHERE ready = 1`，没答案的题照样抽得到。
  代价：`idx_draw(ready, subject, kind)` 的前导列用不上了（88 行的表全表扫是微秒级，
  刻意不重建索引）。
- 抽到之后**框照常露出来但是空的**：`/api/quiz/answer` 加了一个 `ready` 字段，
  `ready = 0` 时 `answerHtml` 是**空串**（不发 `> **待补充**` 的渲染结果，不然框里会冒出
  一个引用块），页面据此把 `#quiz-empty-note`（卡片里）/ `#quiz-item-empty`（浮层里）
  露出来，文案就是用户那句原话「管理员还没有设置答案」，位置在**框外**。
  ⚠️ **不能改成把 `.quiz-answer` 整块藏掉**：键盘处理里「已经答过了」的判据就是
  `!aEl.hidden`，框藏了按 1 会再判一次「会」，这道题被重复计两次
  （`test-quiz-page.mjs` §12b 有一条专门盯这个）。
- `ready` 仍然是**页面**上那两处的真相：「待补充 N 题」数的就是 `ready = 0` 的总数；
  侧边栏三个筛选后面的括号**改成了题数总数**（`f.total`，不再是 `f.ready`）——
  能抽到的池子既然是全库，数字就得和它一致。
  ⚠️ `fillSelect` 里那个「和上次一样就别重建」的指纹**也要用 `f.total`**，
  两边口径必须一致，否则总数涨了而可刷数没变时下拉不刷新。

「同步不许碰」的几列（四个列 + 两个计数器，**都靠 `migrate()` 给老库补**）：

| 列 | 含义 |
| --- | --- |
| `origin` | `'note'` = 笔记派生；`'manual'` = 我导入的。老库默认 `'note'` |
| `manual_answer` | **我填的答案**。非 NULL 时永远压过 `answer`；读答案一律走 `answerOf(row)` |
| `chapter` | **我定的章节**（人工维护，笔记里根本没有对应的东西，见下节）。默认 `'未分类'` |
| `times` / `correct` | 两个全局计数器，`/api/quiz/answer` 记账用（页面上已经不显示了） |

⚠️ **同步里那三处 DELETE 的 `origin = 'note'` 限定绝不能去掉。** 手工导入的题不属于任何
笔记，`note_id` 是分组名——去掉限定它们会被下一次同步静默清掉，页面上只表现为「我导的题没了」。
`scripts/test-auth.mjs` 的 7e 节专门盯这一条（删掉 `meta` 里的指纹强制全量重同步再断言还在）；
实测把那个限定去掉，那一节会红 8 项。

- 同步 UPSERT 的 `SET` 里同样**绝不出现** `manual_answer` / `origin` / `chapter` / `times` / `correct`
  ——「我的东西同步不许碰」。`ready` 那一格用
  `CASE WHEN questions.manual_answer IS NOT NULL THEN 1 ELSE excluded.ready END`，
  这样笔记改一个字不会把我填过的题打回待补充。
  7e2 节盯着 `chapter` 这一半（给一道**派生的**题定个章节 → 强制全量重同步 → 断言还在）。

### 章节（`chapter`）：一列人工维护的分类

**它不是笔记派生的**——这是它和 `subject` / `kind` 的根本区别，也是唯一容易想错的地方：

- `subject` 来自笔记 frontmatter 的 `category`，`kind` 来自写死的 `KIND_BY_NOTE`，两者每次同步
  都会按笔记内容重写；
- 笔记里**只有 `##` 小节**（数据表示 / 存储系统 / …），和课程章节只是「大体对得上」：`processes`
  那篇把几道「数据通路」的题放在 `## 指令系统` 下，按课程口径该算第 5 章；DB 里存的又只有 H3 的
  `anchor` 短名，**根本没有小节这一层**。何况还有 33 道手工导入的题压根不在任何笔记里。

所以它是**人工维护**的一列：默认 `'未分类'`，改它只有两条路——刷题页总览里点开一道题之后的编辑浮层
（导入表单 / 改答案那两个下拉），或者重跑 `scripts/quiz-chapters.mjs`。也正因如此，它**不需要**（也绝不能）进 UPSERT 的 SET，
`SYNC_VERSION` 不用 +1，不触发任何全量重同步。

- 标签带序号：`第2章 数据表示和运算` / `第3章 存储系统` / `第4章 指令系统` /
  `第5章 中央处理器` / `第6章 总线` / `第7章 IO`（用户定的口径）。带序号是有意的——
  服务端就是靠那个前缀排课程顺序，**按「第N章」里的那个数字排**（不在 SQL 里，在
  `quiz-db.ts` 的 `chapterRank()`），所以「第10章」不会插到「第2章」前面（2026-09-25 改的；
  光 `ORDER BY name` 逐位比较，机组七章看不出来，操作系统那种十几章的书立刻乱套）。
  序号认**两种写法**，因为两门课的口径本来就不一样：
  `第2章 数据表示和运算`（阿拉伯数字，机组）和 `第一章：操作系统概述`（汉字数字，
  操作系统那批 2026-09-25 导入的题用的就是它）。汉字的要拆十位个位（`十二`→12、`二十`→20），
  SQL 里得叠三层 `instr`/`substr`，所以这一段刻意放在 TS 里、而不是写成 `CASE`
  （只按名字排的那几个 facet 仍在 SQL 里 `ORDER BY`）。
  认不出这个形状的（`未分类`、手工敲的别的叫法，比如光写「进程管理」）一律排到最后。
  ⚠️ **加新章请沿用「第N章 …」这个形状**，否则它会掉到列表最后去（不是最前——
  这条规则 2026-09-25 之前是「排最前」，现在是「排最后」）。
  ⚠️ **学科选「全部」时两个学科的章节是混在一张表里排的**（`第一章：操作系统概述` 会和
  `第2章 数据表示和运算` 挨着，两条编号序列交错的）。这是「章节 facet 不跟 subject 限定」
  的直接后果，筛起来仍然是对的，只是读着别扭；真要治就得在没选学科时按学科分组或加前缀。
- ⚠️ **章节是按学科各有一套的**（2026-09-25 改的，为加操作系统做准备）。
  用户原话：「会造成学科筛选为操作系统的情况下，章节筛选都是机组的章节」。
  计算机组成原理有「第3章 存储系统」，操作系统会有「第3章 进程管理」，两门课共用同一张
  questions 表和同一个 `chapter` 列——所以 `overview({ subject })` 里 **`kinds` 和
  `chapters` 两个 facet 跟着 `subject` 限定**（`subjects` 反过来永远不带筛选，
  不然选了一门课就换不回别的了）。选「全部」时章节就是全库的。
  筛选的层级是 **学科 → 章节**；题型横着切过去（一章里各种题型都有），
  所以学科限定题型和章节，而 `chapter` / `state` **谁也不限定自己**——
  一个 facet 把自己筛掉，就永远只剩当前那一个选项了。
  客户端那一半：换学科时**清掉题型和章节**（旧学科的取值在新学科里多半不存在），
  清在本地、只发一次请求（`quiz.astro` 的 `subjectSel` change；7d3 那节盯着服务端，
  前端那两条在 test-quiz-page 的 §20）。
- 88 道题的分章结果**存档在 `scripts/quiz-chapters.mjs` 的 `MAP` 里**（键是题干原文）。这个脚本
  既是当初的回填，也是 `data/` 丢了之后的恢复手段：`node scripts/quiz-chapters.mjs` 幂等，
  没映射到的题会**列出来提醒**（新加进笔记的题会落成「未分类」，在那儿等着被归章）。
  ⚠️ 它直接写**线上那份** `data/quiz.db`（只有一条 `UPDATE ... SET chapter`）。
  库里出现重复题干时它会先 `exit 1`——题干是那张映射的键，重复了就没法可靠匹配。
  这个脚本里有一张**写死的「认得的章节」白名单**，但它是**按学科分组**的
  （`CHAPTERS_BY_SUBJECT`，现在只有机组的六章）：**加操作系统就是往里加一行**，
  再把它的题加进 MAP。运行期一个字不用改——刷题页那个下拉是拿 facets 现算的。
  MAP 里出现白名单之外的章节名会 `exit 1`（拦手滑打错字）；库里出现了白名单之外的
  章节名则只是 `ⓘ` 报一句（手工敲的新章 / 新学科还没登记）。
- 前端的抓手（改这些 id 等于撕掉回归网）：侧边栏 `#quiz-chapter`、卡片徽章 `#quiz-chapter-badge`、
  导入表单 `#quiz-import-chapter` + `#quiz-chapter-list`、编辑浮层 `#quiz-edit-chapter`
  （列表行里那个 `.quiz-admin-ch` 是 `createElement` 建的，样式在 `is:global` 块里）。
- 章节下拉**不校验白名单**（`chapters` facet 就是全部真相），所以新章节名从导入表单敲进去即可，
  下次列表刷新它就出现在下拉里。编辑浮层那个 `<select>` 的选项 = 「未分类」+ 当前 facets +
  **当前值兜底**：当前值不在 facets 里时必须补一条进去，否则 `<select>` 会把 value 落回第一项，
  一打开浮层就等于悄悄改了这道题的章节。
- 改章节在编辑浮层里是 **change 即存**（`{action:'chapter'}`），不和答案共用一个「保存」按钮：
  两者互不相关，混在一起会让人分不清哪个动作生效了。失败时把下拉**拨回原值**。
- 撤销（`revert`）**必须自己重算 `ready`**，不能指望「下次同步会纠正」：同步被指纹挡着，
  笔记没动时它根本不跑。
- 手工导入的题没有「出自」链接（`sourceOf` 返回 `url: null`），页面把那一行藏掉。
  ⚠️ 不能只把 `href` 置空——`a.href = null` 会变成字面量 `"null"` 这个相对地址。
- **两个写接口**在 **`adminIntegration`** 里注册（不是 `quizApiIntegration`，因为它们要登录）：
  `/api/quiz/admin/edit` / `import`，被 `middleware.ts` 的 `GUARDED_QUIZ` 守着。
  读的那四条（`next` / `answer` / `list` / `item`）留在 **`quizApiIntegration`**，公开。
  ⚠️ **别把 `GUARDED` 放宽成 `/^\/api\/quiz\//`**：那四条是给未登录访客用的
  （刷题页 + 总览），一起锁上当场全挂。`test-auth.mjs` 7b 节有一整批反向断言盯这个。
- **`/quiz/` 仍然是预渲染页**，所以页面拿不到 `Astro.locals.admin`，登录态是客户端
  `fetch('/api/auth/me')` 问出来的。那**只是显示开关，不是安全边界**——真正的门是
  中间件的 `GUARDED_QUIZ` 和两个写路由各自的 `requireAdmin`。别为了「服务端直接渲染出按钮」
  把这一页改成 SSR：那会同时废掉 `test-quiz-page.mjs`（它读的就是静态产物）。
  ⚠️ 401 的处理**只收起那两颗要登录的按钮**（导入 / 修改答案），**不再**把总览面板藏掉、
  把卡片翻出来——总览是公开的，会话过期不该把人赶出去（`test-quiz-page.mjs` §24 盯着）。
- 总览列表里的 `<li>` 是 `createElement` 建的，吃不到 scoped 样式，所以样式写在
  `quiz.astro` 末尾那个 `<style is:global>` 里并带 `.quiz-page` 前缀。列表内容一律
  `textContent` 渲染纯文本（题干是任意输入，不走 `innerHTML`）。
  一条列表行里有两个小标签：**章节**（`.quiz-admin-ch`，虚线框、恒定浅灰）和**答案状态**
  （`.quiz-admin-tag`，实线框、没答案时变红）。刻意做成两种样子——章节和「有没有答案」无关，
  不该跟着 ready 变色；但它在列表里必须看得见，不然「按章节筛出来的对不对」没法核对。
- **批量导入的标题认两种写法**：`### 标题`（和笔记正文一致）和手写的 `++标题` / `+标题`。
  规则卡得很细，`quiz-extract.ts` 的 **`normalizePastedHeadings()`** 里有张表：

  | 写法 | 算不算标题 | 为什么 |
  | --- | --- | --- |
  | `++标题` / `++ 标题` | 算 | `++` 后面空格可有可无 |
  | `+标题` | 算 | 单个 `+` **后面没空格**，是手写漏了一个加号 |
  | `+ 标题` | **不算** | 带空格是 Markdown 的无序列表项，不能当标题 |
  | `++` / `+++` 单独一行 | **不算** | 后面得跟点东西，否则粘一段 diff 就满地是题 |

  转换在**切分之前**做纯文本改写——切分器仍然只有 `splitQuestions` 一个。
  ⚠️ **别把 `++` 分支加进 `splitQuestions` 里**：那个函数同时是 `extractQuestions` 的
  切分器，改它等于改**笔记的派生规则**（要 +1 `SYNC_VERSION`、要触发全量重同步）。
  改写是**围栏感知**的（代码块里的 `++i` 是内容不是标题），因此它自带一套围栏状态机；
  状态机规则和 `splitQuestions` 的必须一致（同字符、不短于开启）。
  同理，光一个 `++`（后面什么都没有）不算标题——不然粘一段 diff 就满地是题。
- **导入的题只进 `data/quiz.db`，`src/content/**` 一个字节不改。** 代价是它不在 git 里。
  ⚠️ 批量导入按**题干**建题（id 是 `manual::<分组>::<题干>`），所以**题干和笔记里的题不一样
  就会多出一道重复题**，而不是把答案补到原来那道题上。要补答案就走「总览列表里点那道题 →
  改答案 → 保存」（写 `manual_answer`），别指望导入去认亲。

### 加一门新学科（操作系统）要做的事

2026-09-25 用户预告过这件事，下面这张单子是按「加完之后每一处都还成立」列的：

1. **笔记**放 `src/content/notes/`，frontmatter 的 `category: 操作系统`——`subject` 就是它，
   **运行期不用改任何代码**（`quiz-extract.ts` 那行注释：「新增学科不用改这个文件」）。
2. **题型**：`quiz-extract.ts` 的 `KIND_BY_NOTE` 是**按笔记 id 写死**的，新笔记不加就落进
   `KIND_DEFAULT`（「未分类」）。加了就必须 **`SYNC_VERSION` +1**（不改提取逻辑、只是加映射
   也算——映射参与 id/分类结果），否则旧指纹把整次同步短路掉。
3. **章节**：新题一律落成「未分类」，归章有两条路——刷题页总览里一道道点开改（
   `{action:'chapter'}`），或者往 `scripts/quiz-chapters.mjs` 里加：`CHAPTERS_BY_SUBJECT`
   加一行 + `MAP` 加题目。脚本只认白名单里的章节名，加之前先加那一行。
   ⚠️ `scripts/quiz-chapters.mjs` **直接写线上那份 `data/quiz.db`**，改它之前先备份。
4. **筛选下拉**：不用动。`overview({ subject })` 现算，而且**按学科分层**
   （选了操作系统，章节下拉就是操作系统的章；见「章节」那一节）。
5. **`/quiz/` 是预渲染页**，但下拉是接口来的，所以改完刷新即见——不需要为它重新构建。
   （`data/` 是唯一活得过重发布的位置，笔记本身要 `npm run build` 才进 dist。）

## 浏览量（自建，不蒜子已摘掉）

**2026-10-09 换的。** 摘掉不蒜子不是喜好问题——它已经**彻底不工作**，而且是两处独立的
故障叠在一起，所以浏览量**在线上也一直是 0**（不是「只有本地不显示」）：

1. 元素 id 少了 `value_` 中缀。它的脚本是按 `"busuanzi_value_" + key` 去 `getElementById`
   的（key 只有 `site_pv` / `site_uv` / `page_pv`），而页面写的是 `busuanzi_site_pv` /
   `busuanzi_page_pv`——一次都匹配不上，写死在 HTML 里那个 `0` 永远不变。
2. 它依赖的 `cdn.busuanzi.cc` 后端死了：`POST /api.php` 连续四次全是 524。
   脚本本身能下下来（那只是 CDN 上的静态缓存），但计数要回调的源站不响应。

现在的形态：

- **计数**：`/api/views`（`src/server/views.ts`，注册在 `viewsApiIntegration` 里）。
  **公开接口**，每个访客的每次浏览都要计数，而绝大多数访客没有账号——所以那里是
  **限流而不是鉴权**（每分钟每 IP 30 次；超了照样返回数字、只是不 +1，统计不该把页面弄坏）。
  ⚠️ 它**不在** `middleware.ts` 的两条守卫正则里，也不匹配它们，所以不用改中间件。
- **库**：`data/views.db`，和 `quiz.db` / `site.db` 并列的第三个库（三者互不 JOIN）。
  只有一张 `pageviews` 表，**没有「全站总量」那一列**——总量是 `SUM(pv)` 现算的，
  免得「总量」和「各页之和」对不上。
- **占位元素**：侧边栏 `#site-views`、文章页 `#page-views`。
  ⚠️ 这两个 id 是 `BaseHead.astro` 里那段内联脚本的抓手，改名等于把计数静默改成永远不显示。
  初值是 `—` 不是 `0`：`0` 是个具体断言（真的没人看过），而那时其实只是「还没问到」。
- **一次页面加载只发一次 POST**：侧边栏的「总浏览」和文章页的「N 阅读」经常**同页共存**，
  各自发一次会把同一次浏览记两遍。所以响应里两个数字一起返回，谁在页面上就填谁。
- 那段脚本在 `<head>` 里，执行时 body 还没解析出来，所以**查元素之前要等一个
  `readyState`**——不然 `getElementById` 全是 null，数字永远填不上去。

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

⚠️ **同一个 `parent child` 选择器写在 scoped 块里，只要 `child` 是 `innerHTML` 塞进去的，
就是死代码**——编译时 cid 会被追加到**最后一个简单选择器**上，写成
`.quiz-answer[data-astro-cid-x] .prose[data-astro-cid-x]`，而注入的 `.prose` 上没有那个属性。
`#quiz-answer-body` / `#quiz-item-answer` 里的 markdown 全是这么来的，所以刷题页答案的
排版规则（`.quiz-page .quiz-answer .prose`）只能放 `is:global` 块。改完 grep 一下编译产物
（`dist/client/_astro/*.css`）确认那条规则**没有** cid 尾巴，比肉眼看源码可靠。

**同一个坑的第二副面孔：文件末尾追加的规则会盖掉前面的媒体查询。** 同优先级下后写的赢，
而写在文件末尾就等于排在 `@media (max-width: 720px)` **后面**——窄屏那几条会失效。
改版时踩过：`.quiz-layout` 的列宽、`.quiz-card` / `.quiz-modal` 的内边距都同时出现在
基础规则和末尾的浅色块里，窄屏规则被静默压掉。**响应式相关的声明改在基础规则里**，
别在末尾再写一遍（`.quiz-question` 那个 min-height 就是这么处理的）。

## 文档

Full documentation: https://docs.astro.build

Consult these guides before working on related tasks:

- [Adding pages, dynamic routes, or middleware](https://docs.astro.build/en/guides/routing/)
- [Working with Astro components](https://docs.astro.build/en/basics/astro-components/)
- [Using React, Vue, Svelte, or other framework components](https://docs.astro.build/en/guides/framework-components/)
- [Adding or managing content](https://docs.astro.build/en/guides/content-collections/)
- [Adding styles or using Tailwind](https://docs.astro.build/en/guides/styling/)
- [Supporting multiple languages](https://docs.astro.build/en/guides/internationalization/)
