# 部署到自己的服务器（Ubuntu / Debian）

**这个站只有一种部署形态：自己的服务器 + Node SSR。** 用的是 `@astrojs/node` 适配器，`/api/chat` 和整页聊天 `/chat/` 常驻，不存在「静态版没有聊天功能」这种分支了（2026-09-23 之前还支持一个发 GitHub Pages 的纯静态目标，已经拆掉，见文末「关掉 GitHub Pages」）。

站点**只有一套构建**：`npm run build`。产物 `dist/client/` + `dist/server/`，服务器上跑的就是这份，你本机跑的也是这份。2026-09-24 之前还有个 `npm run build:edit`（本机编辑专用），现在没有了——在线编辑改成**登录后用**，见第九节。

---

## 一、服务器上装 Node

Astro 7 需要 Node ≥ 22.12，推荐用 nvm：

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
source ~/.bashrc
nvm install 22
nvm alias default 22
node -v          # 应显示 v22.x

# 刷题页依赖内置的 node:sqlite，验一下这个版本带不带（要打印 function）：
node -p "typeof require('node:sqlite').DatabaseSync"
```

> **这个模块免 flag 需要 Node ≥ 22.13.0**（22.5 引入但当时要 `--experimental-sqlite`）。
> `package.json` 的 `engines` 写的是 `>=22.12.0`，那是站点其余部分的底限——正好卡在这条线下方
> 的版本上，站点照常跑、只有刷题页会返回一句「当前 Node 没有可用的内置 node:sqlite」。
> 这是故意的降级（DB 是懒加载的，坏一个页面不拖垮整个服务），但能升就升到 22.13+。
> `nvm install 22` 拿到的是 22.x 最新版，正常不会落在这个缝里。
>
> 启动日志里那一行 `ExperimentalWarning: SQLite is an experimental feature` 是**预期内的**，
> 不是配置问题——`node:sqlite` 目前仍是实验性 API（连 24.x 都还在打这行）。刻意没有抑制它。

> 国内服务器如果拉不下来，可以把上面的 nvm 安装脚本换成 `gitee` 镜像，或者直接用 `apt` 装 NodeSource 源。

## 二、把代码放到服务器

方式 A —— 直接从 GitHub clone（仓库是公开的）：

```bash
mkdir -p /srv && cd /srv
git clone https://github.com/yjjj11/yjjj11.github.io.git blog
cd blog
```

方式 B —— 在本地打包上传（clone 太慢时用）：

```bash
# 本地执行（在 /root/code 下）：打包时去掉依赖和构建产物
tar --exclude=node_modules --exclude=dist --exclude=.git -czf blog.tar.gz blog
scp blog.tar.gz root@你的服务器IP:/srv/

# 服务器上执行
cd /srv && tar -xzf blog.tar.gz && cd blog
```

## 三、写密钥（两个文件，别搞混）

```bash
cd /srv/blog
cp .env.example .env          # 非机密配置，默认值就能跑
chmod 600 .env

printf 'DEEPSEEK_API_KEY=%s\n' '你的真实密钥' > secrets.env
chmod 600 secrets.env         # 只有 root 能读
```

**密钥只能放 `secrets.env`，绝不能放 `.env`。** 理由不是洁癖：Vite 会在构建时把
`.env` 里的**每一个**变量序列化进 `dist/server`，实测产物里出现过一行明文的
`DEEPSEEK_API_KEY`——放那儿等于把密钥打进构建产物。`secrets.env` 这个名字刻意不叫
`.env.local` 之类（Vite 会读所有 `.env*`），它匹配不上 `*.env*` 的规则，永远进不了产物。

两个文件都被 `scripts/start.mjs` 在启动时读进进程环境，所以 `npm run dev` / `npm start`
都会自动带上；真进程环境优先，systemd 的 `Environment=` 因此能随时盖过它们。

> 改 `.env` 里的值（API 地址 / 模型名 / 限额）**需要重新构建**——它们是编译期被读进去的。
> 改 `secrets.env` 只要 `systemctl restart blog`。

```bash
git check-ignore .env secrets.env   # 两个都该被忽略；没输出就是没忽略，别提交
```

## 四、构建并试跑

```bash
npm ci
SITE_URL=http://你的服务器IP:3000 npm run build
PORT=3000 HOST=0.0.0.0 node ./dist/server/entry.mjs
```

浏览器打开 `http://你的服务器IP:3000/chat/` 就能聊天；从首页 `http://你的服务器IP:3000/` 按任意键也会进到这里。

> **`SITE_URL` 必须显式传。** 它决定 canonical、RSS、sitemap 和 `robots.txt` 里的绝对地址。不传的话会退回 `http://localhost:3000`——这是故意挑的一个**明显不对**的兜底值：本地构建时它就是正确答案，而生产上忘了传，地址栏和搜索引擎那边一眼就能看出问题。以后有域名了改成 `https://你的域名` 再重新构建。

## 五、做成开机自启的服务

新建 `/etc/systemd/system/blog.service`：

```ini
[Unit]
Description=ZYJs Blog (Astro SSR)
After=network.target

[Service]
Type=simple
WorkingDirectory=/srv/blog
# 密钥在 secrets.env 里就够了；也可以在这里覆盖任意配置，改完 systemctl restart blog 即可，不用重新构建
# Environment=DEEPSEEK_MODEL=deepseek-flash
# Environment=CHAT_FREE_LIMIT=20
# 上游超时（毫秒）。两个分开设是有意的：
#   CONNECT_MS 管「连上了却不吐第一个字」，超了直接报错，前端还没开始画
#   IDLE_MS    管「吐了一半卡住」，超了由服务端发一条错误帧收尾，
#              前端把那半截回答留着并标「已停止」，而不是一直转圈
# 两者都不退还当日额度——上游那边已经开始计费了。
# Environment=CHAT_UPSTREAM_CONNECT_MS=15000
# Environment=CHAT_UPSTREAM_IDLE_MS=45000
Environment=PORT=3000
Environment=HOST=0.0.0.0
Environment=NODE_ENV=production
ExecStart=/root/.nvm/versions/node/vXX.YY.Z/bin/node ./dist/server/entry.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

`ExecStart` 里的 node 路径用 `which node` 查到的实际路径替换（nvm 装的 node 在 systemd 里不会自动进 PATH，必须写全路径）。

```bash
systemctl daemon-reload
systemctl enable --now blog
systemctl status blog        # 看是否 active (running)
journalctl -u blog -f        # 看日志
```

以后更新网站：

```bash
cd /srv/blog && git pull && npm ci && npm run build && systemctl restart blog
```

## 六、开放端口

- 云控制台**安全组**里放行你选的端口（如 3000）
- 服务器本机防火墙：

```bash
ufw allow 3000/tcp        # 或者 firewall-cmd --add-port=3000/tcp --permanent
```

### 关于端口和备案

- 大陆服务器**不备案**的情况下，**80 / 443 端口是被封的**，用不了；所以用 3000、8080 这类非标准端口走 IP 访问是可行的，不需要备案。
- 没有域名就没有 HTTPS，浏览器地址栏会显示"不安全"。自己用无所谓；想让别人访问时可以后面再买域名（买了域名 + 备案后才能上 80/443 和 HTTPS）。
- 站点仍然是**公网可访问**的，所以：不蒜子浏览量正常计数；`/api/chat` 也会被公网访问到，因此限流（`CHAT_FREE_LIMIT`，默认每 IP 每天 20 次，超了提示访客填自己的 key）是有意义的，别把额度设太大。
- **写接口现在也在公网上了**（`/api/content/save` / `create` / `meta`），开门的是**登录**，不再是「只监听 127.0.0.1」。这意味着 `/admin/` 和登录接口本身也会被扫描器碰到——限流就是为这个准备的，见第九节。

## 七、常见问题

| 现象 | 原因 / 处理 |
| --- | --- |
| 页面能打开但样式全丢 | 多半是 `dist/` 是旧的纯静态产物。重新 `npm run build`，服务器只认 `dist/client/` + `dist/server/` 这一套 |
| 聊天报"服务端未配置密钥" | `.env` 里 `DEEPSEEK_API_KEY` 没填，或 systemd 的 `WorkingDirectory` 不是 `/srv/blog` |
| 聊天报 502 | 服务器连不上 `api.deepseek.com`，检查出网/防火墙 |
| 改 `.env` 不生效 | 重启服务：`systemctl restart blog` |
| 想换模型 | `.env` 里改 `DEEPSEEK_MODEL=deepseek-v4-pro`（更强、更贵） |
| 聊天记录 | 界面历史仍在访客浏览器 localStorage（`zyjs-chat-history`）；服务端记忆按 `threadId` 存在 `data/agent.db`，RAG 向量在 `data/rag.db`。换服务器后界面历史还在，服务端记忆丢失 |
| 聊天报「模型服务出错」且日志里有 `fetch failed` | 首次启动要下载嵌入模型（默认 `Xenova/bge-small-zh-v1.5`）到 `data/models/`。服务器不能直连 huggingface.co 时，手动把模型文件放进 `data/models/Xenova/bge-small-zh-v1.5/`（文件清单见 `AGENTS.md` 聊天 / Agent 一节） |
| 聊天答到一半自己停了，显示"已停止生成" | 上面那条 `CHAT_UPSTREAM_IDLE_MS`（默认 45s）到了：模型吐了一半就不动了。已收到的部分会留在对话里，也进了服务端记忆，可以让它"继续" |
| 点了停止，额度还是扣了 | 是故意的。服务端是在**调用上游之前**计数的，上游那时已经开始计费。只有"根本没连上上游"那一条路径会退回额度 |
| 重新生成比别的操作贵 | 同理，会再扣一次当日额度。按钮上写了这句提示，别当成 bug |
| 登录成功但一刷新又变回未登录 | cookie 被浏览器丢了。九成是因为它带了 `Secure` 而站点是明文 http——检查 `COOKIE_SECURE` 是不是被设成了 `1` |
| 登录报「尝试次数过多，15 分钟后再试」 | 同一 IP 连错 5 次会锁 15 分钟。**锁的是来源不是账号**，所以这期间正确口令也进不去、换个账号也没用。等一会儿，或者重启服务（计数在内存里，重启即清） |
| 登录后还是看不到「编辑正文」 | 那一页是**预渲染**的（`/about/` `/quiz/` `/chat/`），拿不到登录态。去首页或任意文章页就能看到 |
| 刷题页上看不到「导入题目」/「修改答案」按钮 | 刷题页是**预渲染**的，「刷题 / 总览」两颗对所有人恒定显示，只有这两颗要登录的按钮是页面加载后问一次 `/api/auth/me` 才出现的。先确认登录状态没过期，再刷新一次 |
| 访客（未登录）点开一道题，答案框是空的 | 不是 bug，是**管理员还没填**。框外那句「管理员还没有设置答案」就是给这个情况的；没答案的题现在也抽得到、也列在总览里（2026-09-25 起） |
| 只有刷题页是浅色的，其它页都是深色的 | 故意的（2026-09-25 用户要求那一页换浅色现代风，且明确说可以和整站不同）。机制是 `BaseLayout` 的 `theme` 属性 + `global.css` 末尾的 `html.theme-light` 变量块，只有 `/quiz/` 传了这个属性 |
| 总览里导入成功了，但过一阵没了 | 不该发生——手工导入的题不会被重新同步清掉（`quiz-db.ts` 那三处 DELETE 有 `origin='note'` 限定）。真出现就是那个限定被改掉了，跑 `npm run test` 看 7e 那节 |
| 分好的章节全变回「未分类」了 | 不该发生——章节是人工维护的，同步 UPSERT 的 `SET` 里没有它。真出现就是有人把 `chapter` 写进了 `SET`，跑 `npm run test` 看 7e2 那节。恢复分类：`node scripts/quiz-chapters.mjs` |
| 题库里多了一堆「未分类」的题 | 新加进笔记的题本来就会落成「未分类」（同步不猜章节）。登录后在刷题页「总览」里点开它 → 「修改答案」→ 用表单里的章节下拉归章；或者把它补进 `scripts/quiz-chapters.mjs` 的 `MAP` 再跑一次（不动它也不会丢）。加操作系统那门课时会是**整个学科**都这样，见上面备份那节 |
| 学期/学科变了，章节下拉里的章要对不上 | 章节是**按学科**列的（选「操作系统」就只列操作系统的章），不是一份全局列表。要是选着操作系统却看见机组的章，那是有人把 facets 的 subject 限定去掉了——`npm run test` 看 7d3 那一节 |
| 章节下拉的顺序乱了（「第十二章」排到「第二章」前面） | 排序键是 `quiz-db.ts` 的 `chapterRank()`，认 `第N章` 这个形状（阿拉伯数字和汉字数字都认，`第十二章`→12）。乱序就是它被改回纯 `ORDER BY name` 了——`npm run test` 看 7d3 那一节 |
| 改了内容但刷新没变 | 详情页 / 列表页 / 首页都是按请求渲染的，本来就该立刻变。还不变就查是不是改到了别处，别看浏览器缓存 |
| 管理员账号丢了（`data/site.db` 没了） | 重建：`node scripts/admin.mjs set <账号> <口令>`。它不在 git 里，所以不会随 `git pull` 回来 |

### 关于新依赖

`marked`（Markdown 渲染）和 `vue` + `@astrojs/vue`（`/home/` 上那一个站长形象岛）都在
`dependencies` 里，不是 `devDependencies`——**运行时要用的东西一律不放 devDependencies**，
生产环境将来可能用 `npm ci --omit=dev`，放错地方会直接构建失败。`npm ci` 一把装齐，没有额外步骤。

> `devDependencies` 里只有一样：`jsdom`，给 `npm run test` 跑 `scripts/test-quiz-page.mjs` 用。
> 它**不进 `dist/`、不参与部署**，所以「线上零新增依赖」这句话仍然成立——
> 但 `package.json` 里确实多了一行，别自欺。生产机器上 `npm ci --omit=dev` 会跳过它，
> 那也没关系：测试是开发时跑的，不是部署时跑的。**测试也不是构建的一部分**，
> `npm run build` 不会碰它。

代价是明确的：`/home/` 会多出约 29 KB gzip 的 Vue runtime（走 `client:visible`，滚动到可见才水合，
不进关键路径）。**只有那一个岛用 Vue，聊天页是原生 JS**，边界和理由写在 `AGENTS.md`。

## 八、这个功能里密钥的安全性

- 密钥只存在于服务端（`.env` 或 systemd 环境变量），**不会发到浏览器**，也不会被编译进 `dist/`
- 前端调用的是同源的 `/api/chat`，由服务端转发给 DeepSeek；浏览器里看不到密钥
- 访客如果填了自己的 key，只会存在**自己的** localStorage 里，请求时随 body 传给服务端用一次，不落库
- 服务端只透传白名单字段（role / content，单条截断 8000 字符、最多 50 条），防止被当成任意参数的代理滥用

## 九、在线写内容（登录后可用）

编辑功能就在**线上那一份产物**里，不用另跑一个本机版本。两个功能：

1. **改已有的正文**——四个分区（文章 `/blog`、项目 `/projects`、问题解决 `/solutions`、笔记 `/notes`）的详情页上点「编辑正文」，改完保存，页面刷一下就能看到新的渲染结果。
2. **新建内容**——首页 / 列表页 / 详情页的左下角有个「＋」悬浮按钮，点开选归档到文章 / 笔记 / 问题解决，当场写完点创建，会直接跳到新内容的详情页；列表页和首页也立刻能看到它。

这两样**只有登录之后才出现**（未登录的访客拿到的 HTML 里根本没有那段标记）。登录入口是 `/admin/`，导航抽屉里也有一个「管理」。

### 账号从哪来

管理员账号存在 **`data/site.db`**——和刷题题库同一个目录，同样**不在 git 里**：

```bash
cd /srv/blog
node scripts/admin.mjs set yjj 0000     # 建号 / 改口令
node scripts/admin.mjs list             # 看看有哪些号
node scripts/admin.mjs del yjj          # 删号（连同它的会话一起清掉）
```

也可以 `ADMIN_PASSWORD=xxx node scripts/admin.mjs set yjj`——口令走环境变量就不会留在 shell 历史里，`list` / `del` 不需要它。

口令用 `scrypt` 加盐哈希后入库，**库里搜不到明文**；会话表里存的也只是 token 的 sha256，不是 token 本身。

> **`data/site.db` 不在 git 里**，所以换服务器 / 误删 `data/` = **管理员账号没了**，
> 新机器上要重跑一次 `node scripts/admin.mjs set <账号> <密码>`。备份方式和题库一样，见第十节。

### 防线是怎么变的

以前写接口的防线是「只监听 `127.0.0.1`、永不暴露」这条**物理约束**——那时它们**没有任何鉴权**，谁能访问到谁就能改写你磁盘上的 `.md`。现在只有一套构建、写接口就在线上，那条约束没了，替代它的是三层：

1. **中间件**（`src/middleware.ts`）拦 `/api/content/*`，未登录一律 **401**；
2. **三个写路由内部各自再验一次**（`requireAdmin`）——中间件被误删、或将来有人改路由时，不会静默变成开放接口；
3. **同源校验**——带 `Origin` 头且 host 不匹配的变更请求直接 **403**（CSRF 兜底；不带 `Origin` 的 curl / 脚本照常放行）。

登录接口本身还有**限流**：同一个 IP 连续失败 5 次锁 15 分钟，每次失败固定睡 300ms（拖慢账号枚举），登录成功即清零。`/admin/` 和写接口都是按请求渲染的，所以**改完内容不用重新构建**——这正是「一套构建」换来的东西。

> ⚠️ **这台服务器跑在 http 明文上**（大陆未备案 → 80/443 被封 → 没有域名、没有 HTTPS）。
> 具体后果，心里得有数：
>
> - 密码和会话 cookie **在网络上不加密**，同网段可嗅探。别在公共 Wi-Fi 上登录。
> - cookie 因此**不能**加 `Secure`（加了浏览器根本不会回传，登录会静默失败）。将来上了 HTTPS，把环境变量 `COOKIE_SECURE=1` 打开即可。
> - 4 位口令 + 公网 = 会被扫描器盯上。限流把暴力破解从「几秒」推到「几天」，但挡不住定向攻击；**撞进来的人可以直接改写你磁盘上的文章正文**。介意就 `node scripts/admin.mjs set yjj` 换成一句长口令。

### 两个写接口的细节

#### 改正文：`POST /api/content/save`

请求体 `{ collection, id, body }`：

- `collection` 必须是 `blog` / `projects` / `solutions` / `notes` 之一，**目录路径只从这张白名单推导**，绝不拿请求里的字符串拼路径；不在白名单里直接 400
- `id` 是 slug 化过的（`TCP 三次握手.md` → `tcp-三次握手`），**且只在所属集合内唯一**——`hello-world` 可能同时是文章和项目的 slug，所以要带上 `collection` 才能定位到唯一一个文件
- 服务端用磁盘索引反查真实路径，再把结果限定在该集合的目录内：编造的 `id` 在集合里查不到（404），越界路径一律 400

#### 新建：`POST /api/content/create`

请求体 `{ collection, title, slug, description, category, tags, body }`：

- `collection` 只能是 `blog` / `notes` / `solutions`。**没有 `projects`**——项目页必填 `github` 链接和难度星级，手机上填不动，所以压根不给建
- `slug` 就是文件名，也就是网址后半段。留空会按标题生成（中文标题会原样变成中文文件名，URL 会百分号编码，能用只是长）。字符集限定为「小写字母 / 数字 / 连字符 / 汉字」，不能以连字符开头结尾、不能连续。**卡这么死是为了让文件名主干恒等于内容 id**：内容层用 `github-slugger` 归一化文件名，一旦放进来大写、空格、点、下划线，id 就不再等于文件名——文件确实写得进去，但访问不到、也编辑不了，而且全程不报错
- 字段上限：标题 200 字、描述 500 字、分类 50 字、标签 20 个（单个 30 字）、正文 512 KB
- 同名文件已存在返回 **409**，原文件一个字节都不动（用 `open(path, 'wx')` 独占创建，靠文件系统本身保证「绝不覆盖」，不是先查后写）
- 建文件之前会先试渲染一遍正文、再把生成的 frontmatter 用真正的解析器回读自检一遍，任何一步不过就什么都不留下——宁可没建成，也不写一个会炸掉整站构建的文件

### 已知限制

- **只能改正文，不能改 frontmatter**（标题 / 描述 / 标签 / 日期 / 项目的 difficulty 等）。这些元数据在页面上来自构建期快照，改了也不会立刻生效，所以索性不给改，免得「保存了却没变」
- **保存和新建都不会自动 commit / push**，只往**服务器磁盘上**写 `.md` 文件。要留在 git 历史里得自己 `git add` + `git commit` + `git push`
- 新建只能填 frontmatter 里最基本的几项（标题 / 简介 / 日期 / 分类 / 标签），日期固定取创建当天；`heroImage`、`updatedDate`、项目的 `tech` / `difficulty` / `github` 都得手工补
- 新建出来的文件**不产生任何备份**，写坏了没有后悔药，撤销只能靠 `git checkout` / `rm`
- 保存前会试渲染一遍正文，渲染管线抛错就拒绝保存、原文件不动。但这**拦不住写错代码块语言**：Shiki 对不认识的语言是降级成纯文本而不是报错，实测 `astro build` 照样成功，只是那段没有高亮
- 保存时会校验 frontmatter 逐字节不变，改不动它——这是防「写坏一个文件导致整站构建失败」的兜底
- 新建面板那几十行 CSS 在**每个页面**的产物里都有（`global.css` 是全站共享的），未登录的页面上那段标记根本不渲染、确定命中不到任何元素，属于无害残留——验证「未登录看不到编辑器」时要 grep **HTML / JS**，别 grep CSS，否则会看到一条假失败。`scripts/test-auth.mjs` 里那几条断言就是按这个写的（用 `id="x"` / `class="x"` 这种带引号的写法，避开 scoped `<style>` 里的 `.x {`）

### 一个踩过的坑：保存 ≠ 有备份

`src/content/notes/` 曾经**没有被 git 跟踪**（显示为 `?? src/content/notes/`），而 `blog/`、`projects/`、`solutions/` 都是跟踪的——那段时间里误删或写坏笔记找不回来，写这个编辑器时就真的写坏过一次，最后是从会话记录里逐字节还原的。现在这些笔记已经纳入版本管理了。

编辑器和新建器本身**只保证写入的原子性，不产生任何备份**：它们不会 commit，也不会留副本。四个分区都是这样——真正的后悔药始终是 git：

```bash
git add src/content/ && git commit -m "更新内容"
```

改完发到公网同理，还得自己 `git push`。

## 十、`data/` 里的三份数据 —— 唯一不在 git 里的东西

这个目录里有三个库，**都只此一份**：

| 文件 | 存什么 | 丢了会怎样 |
| --- | --- | --- |
| `data/quiz.db` | 刷题题库 + **刷题次数 / 正确次数** + **网页上手工导入的题** + **章节分类** | 题目能从笔记重建，但**次数、手工导入的题、章节分类都找不回来**（章节可以按下面那条脚本恢复） |
| `data/site.db` | **管理员账号**（scrypt 哈希）+ 会话 | **登录不进去了**，得重跑 `admin.mjs set` |
| `data/views.db` | **浏览量**（自建，按页面路径计数） | 三个库里**最不要紧的一个**——浏览数从 0 重新开始，别的什么都不影响 |
| `data/agent.db` | Agent 对话记忆（按 threadId 存最近对话） | 旧对话上下文丢失，可以接受；新对话不受影响 |
| `data/rag.db` | RAG 向量索引（从 `src/content` 派生） | 会自动重建（首次检索重新嵌入，约数秒） |
| `data/models/` | 本地嵌入模型缓存（默认 BGE-small-zh-v1.5） | 会自动重新下载（需能访问 huggingface.co） |

三个库都用 Node 内置的 `node:sqlite`，没有额外依赖；三者之间**没有一次 JOIN**，
所以分开存没有代价，也省得「改一个功能要动另一个功能的库」。

**浏览量是自建的，不是不蒜子**（2026-10-09 换的）。摘掉不蒜子是因为它已经**彻底不工作**，
而且是两处独立的故障叠在一起——页面上的元素 id 少了 `value_` 中缀（脚本找的是
`busuanzi_value_site_pv`，页面写的是 `busuanzi_site_pv`），同时它依赖的
`cdn.busuanzi.cc` 后端稳定返回 524。两头都不通，所以浏览量**在线上也一直是 0**，
不是「只有本地不显示」。

现在由 `/api/views`（`src/server/views.ts`，公开接口）计数，库是 `data/views.db`。
自建的三个好处正好对着这个站的三条现实：不依赖第三方、本地就能验证通没通、
不靠域名计数（生产机没域名、端口还是非标准的，按 host 计数的服务在那种环境下会散架）。

> ⚠️ `data/views.db` 只有一张 `pageviews` 表，而且**不存「全站总量」那一列**——
> 总量是 `SUM(pv)` 现算的。「总量」和「各页之和」对不上是这类统计最经典的烂账，
> 干脆让它没有对不上的可能。另外 `/api/views` 按 IP 限流（每分钟 30 次），
> 超了**照样返回数字、只是这次不 +1**：统计不该把页面弄坏。

题目和答案是从 `src/content/notes/*.md` **派生**出来的，随时可以重建，丢了不可惜。
真正只此一份的是**刷题次数和正确次数**，以及**在网页「总览 → 导入题目」里手工导入的题**
（`origin = 'manual'` 那些）——它们不在笔记里，也不在 git 里：
`src/content/**` 一个字节都不会被它们改到。

> ⚠️ 手工导入的题**只存在于 `data/quiz.db`**。删掉这个库 = 笔记派生的题会在下次请求时
> 自动重建，但手工导入的题**全部消失，补不回来**。用「总览 → 导入题目」录进去的题，
> 如果内容重要，记得连同 `data/` 一起备份（下面就是备份怎么做）。

**章节（`chapter`）是个例外：它是人工分的，但恢复得回来。** 88 道题的分章**存档在
`scripts/quiz-chapters.mjs`**（在 git 里），沿用「第N章 …」的标签形状：

```bash
node scripts/quiz-chapters.mjs      # 幂等：按题干原文匹配，只 UPDATE chapter，不碰答案和计数
```

重建 `data/quiz.db` 之后跑一次即可；脚本会把「库里没映射到的题」列出来（新加进笔记的题
会落成「未分类」，等你在总览里归章）。它**直接写线上那份 `data/quiz.db`**。

脚本里的章节是**按学科分组**的（`CHAPTERS_BY_SUBJECT`）：现在只有计算机组成原理那一门。
加操作系统的时候，先往那张表里加一行（它的章节名，按课程顺序），再往 `MAP` 里加题目——
不然脚本会以「不认识的章节」拒跑。**这一步不影响运行期**：刷题页的章节下拉是拿库里的
facets 现算的，而且是按学科列的（选了操作系统就只列操作系统的章）。

> ⚠️ **`MAP` 里现在只有机组那 88 道**（键是题干原文）。手工导入的题——操作系统那 17 道
> 也算——**不在 `MAP` 里**，所以 `node scripts/quiz-chapters.mjs` 只能把它们列进
> 「没映射到的题」那个名单、**不会**把章节恢复回来（它们本来也不是脚本分的，是在总览里
> 一道道改的）。真要靠脚本兜住 `data/`，得先把这些题补进 `MAP`。脚本跑完 `ⓘ` 那段列出
> 的「白名单外的章节」是给人看的提醒，不是错误：操作系统那两章在登记进
> `CHAPTERS_BY_SUBJECT` 之前就一直在那儿。

`site.db` 里的会话行丢了无所谓（重新登录一次就是了），但 `users` 表丢了就得重建账号。

**这个目录必须单独备份。** 它被 `.gitignore` 忽略了，所以：

- `git clean -fdx` 会**连它一起清掉**（那个 `-x` 就是「连忽略的也删」）
- 重发布（`git pull && npm ci && npm run build`）**不会**动它——`npm ci` 只删
  `node_modules/`、`astro build` 只覆盖 `dist/`，这正是当初把它放在 `data/` 的理由
- 搬家 / 换服务器时，`git clone` 出来的新副本里**没有**这三个文件，得手动拷过去

备份就是拷文件（WAL 模式下连 `-wal` / `-shm` 一起拷，或者先停服务再拷单个 `.db`）：

```bash
systemctl stop blog
cp -a /srv/blog/data /root/backup/data-$(date +%F)
systemctl start blog
```

想确认里面有多少题、答过多少次：

```bash
cd /srv/blog
node -e "const{DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('data/quiz.db');
console.log(d.prepare('select count(*) 题数, sum(ready) 可刷, sum(times) 作答, sum(correct) 正确 from questions').get());
console.log('手工导入的：', d.prepare(\"select count(*) n from questions where origin='manual'\").get().n);
console.log('我填过答案的：', d.prepare('select count(*) n from questions where manual_answer is not null').get().n)"
```

想确认管理员账号还在（只列账号，不显示、也拿不回口令）：

```bash
node scripts/admin.mjs list
```

**注意计数器是全局共享的一份**，不是每个访客各一份——站点在公网时，别人点「会 / 不会」
会改这些数字（详见 `AGENTS.md`）。这也就意味着**多人同时刷题不会互相覆盖**（SQLite 负责这一点），
但「正确率」是所有人合起来算的。

## 十一、关掉 GitHub Pages

站点以前同时发一份到 GitHub Pages（`https://yjjj11.github.io`）。2026-09-23 决定收敛到只发自己的服务器，仓库里的 `.github/workflows/deploy.yml` 已经删掉了——**这一步只是停止以后的自动部署，站点本身还在线**，GitHub 会继续拿最后一次成功部署的产物对外服务。

要真正下线，得去网页端操作（需要仓库的 admin 权限，命令行走不通）：

> GitHub 仓库 → **Settings** → 左侧 **Pages** → **Source** 改成 **None** → Save

改完 `https://yjjj11.github.io` 就会 404。

**关之前先确认自己的服务器能访问了**——顺序反了就是一个真空期，什么都没有。反过来说，Pages 留着不花一分钱，也不影响新站，不急着关。

几点值得知道的：

- **关掉之后，旧站被搜索引擎收录的那些链接会变成 404。** 新站如果有域名，收录会慢慢被替换过去；没有域名（IP 访问）的话替换不过去，只能等旧链接淡出。在意收录的话，`https://你的域名` 上线后去百度搜索资源平台和 Google Search Console 重新提交一遍 sitemap，脚本见 `scripts/baidu-push.sh`
- **仓库名 `yjjj11.github.io` 不用改。** 它只是仓库名，跟部署形态无关。（改仓库名会让 `git clone` 的地址变，没必要找这个麻烦）
- **那个 workflow 文件在 git 历史里还在**，想捞回来随时可以：`git log --diff-filter=D --oneline -- .github/` 找到删它的那次提交，`git checkout <那个提交>^ -- .github/` 就恢复了。恢复之后但凡往 `main` push 一次，Pages 就会重新开始部署
