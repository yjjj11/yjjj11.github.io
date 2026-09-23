# 部署到自己的服务器（Ubuntu / Debian）

**这个站只有一种部署形态：自己的服务器 + Node SSR。** 用的是 `@astrojs/node` 适配器，`/api/chat` 和整页聊天 `/chat/` 常驻，不存在「静态版没有聊天功能」这种分支了（2026-09-23 之前还支持一个发 GitHub Pages 的纯静态目标，已经拆掉，见文末「关掉 GitHub Pages」）。

| 构建命令 | 产物 | 用途 |
| --- | --- | --- |
| `npm run build` | `dist/client/` + `dist/server/` | 日常构建，服务器上跑的就是这份 |
| `npm run build:edit` | 同上，另加在线编辑接口（`save` / `create` / `meta`）+ SSR 页面 | **只在自己电脑上**编辑内容时用，见第九节 |

---

## 一、服务器上装 Node

Astro 7 需要 Node ≥ 22.12，推荐用 nvm：

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
source ~/.bashrc
nvm install 22
nvm alias default 22
node -v          # 应显示 v22.x
```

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

## 三、写密钥

```bash
cd /srv/blog
cp .env.example .env
vim .env            # 填入真实的 DEEPSEEK_API_KEY
chmod 600 .env      # 只有 root 能读
```

`.env` 已在 `.gitignore` 里，不会被提交；并且**密钥不会被编译进 dist**，只在进程启动时从环境变量读取。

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
# 密钥放在 .env 里就够了；也可以在这里覆盖任意配置，改完 systemctl restart blog 即可，不用重新构建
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

## 七、常见问题

| 现象 | 原因 / 处理 |
| --- | --- |
| 页面能打开但样式全丢 | 多半是 `dist/` 是旧的纯静态产物。重新 `npm run build`，服务器只认 `dist/client/` + `dist/server/` 这一套 |
| 聊天报"服务端未配置密钥" | `.env` 里 `DEEPSEEK_API_KEY` 没填，或 systemd 的 `WorkingDirectory` 不是 `/srv/blog` |
| 聊天报 502 | 服务器连不上 `api.deepseek.com`，检查出网/防火墙 |
| 改 `.env` 不生效 | 重启服务：`systemctl restart blog` |
| 想换模型 | `.env` 里改 `DEEPSEEK_MODEL=deepseek-v4-pro`（更强、更贵） |
| 聊天记录 | 存在访客浏览器 localStorage（key `zyjs-chat-history`），服务端不保存任何对话；换到整页聊天页后仍然沿用同一个 key，旧记录会接上 |
| 聊天答到一半自己停了，显示"已停止生成" | 上面那条 `CHAT_UPSTREAM_IDLE_MS`（默认 45s）到了：模型吐了一半就不动了。已收到的部分会留在对话里，也进了上下文，可以让它"继续" |
| 点了停止，额度还是扣了 | 是故意的。服务端是在**调用上游之前**计数的，上游那时已经开始计费。只有"根本没连上上游"那一条路径会退回额度 |
| 重新生成比别的操作贵 | 同理，会再扣一次当日额度。按钮上写了这句提示，别当成 bug |

### 关于新依赖

`marked`（Markdown 渲染）和 `vue` + `@astrojs/vue`（`/home/` 上那一个站长形象岛）都在
`dependencies` 里，不是 `devDependencies`——这个项目没有 devDependencies，生产环境将来可能用
`npm ci --omit=dev`，放错地方会直接构建失败。`npm ci` 一把装齐，没有额外步骤。

代价是明确的：`/home/` 会多出约 29 KB gzip 的 Vue runtime（走 `client:visible`，滚动到可见才水合，
不进关键路径）。**只有那一个岛用 Vue，聊天页是原生 JS**，边界和理由写在 `AGENTS.md`。

## 八、这个功能里密钥的安全性

- 密钥只存在于服务端（`.env` 或 systemd 环境变量），**不会发到浏览器**，也不会被编译进 `dist/`
- 前端调用的是同源的 `/api/chat`，由服务端转发给 DeepSeek；浏览器里看不到密钥
- 访客如果填了自己的 key，只会存在**自己的** localStorage 里，请求时随 body 传给服务端用一次，不落库
- 服务端只透传白名单字段（role / content，单条截断 8000 字符、最多 50 条），防止被当成任意参数的代理滥用

## 九、在线写内容（只在本机用）

本机编辑构建里有两个功能，都得用 `npm run build:edit` 跑起来：

1. **改已有的正文**——四个分区（文章 `/blog`、项目 `/projects`、问题解决 `/solutions`、笔记 `/notes`）的详情页上点「编辑正文」，改完保存，页面刷一下就能看到新的渲染结果。
2. **新建内容**——任意页面左下角有个「＋」悬浮按钮，点开选归档到文章 / 笔记 / 问题解决，当场写完点创建，会直接跳到新内容的详情页；列表页和首页也立刻能看到它。

```bash
cd /root/code/blog
npm run build:edit                                  # = CONTENT_EDIT=1 astro build
PORT=3000 HOST=127.0.0.1 node ./dist/server/entry.mjs
```

打开 `http://127.0.0.1:3000/notes/computer-organization-concepts/` 就能看到（左下角那个「＋」是所有页面都有的）。

### 为什么服务器上绝对不能开

`build:edit` 会注入 `POST /api/content/save` 和 `POST /api/content/create`，**这两个接口没有任何鉴权**——谁能访问到它们，谁就能改写、新增你磁盘上的 `.md` 文件。它们靠的是「只监听 127.0.0.1、永不暴露」这一条约束，不是靠密码。

- 服务器上永远只用 `npm run build`（不带 `CONTENT_EDIT`），带上了写接口就会跟着上线
- 本机跑也别用 `HOST=0.0.0.0`，那会让同一个 Wi-Fi 下的其他设备也能改你的内容
- `CONTENT_EDIT` **不从 `.env` 读**，只能写在命令行上（实测 Astro 不会把 `.env` 灌进构建配置的 `process.env`）。写进 `.env` 不起作用，还容易让人误以为服务器上「只是没开」

> 这个开关以前叫 `NOTES_EDIT`（那时只能编辑笔记）。改名是因为它现在管着四个分区，名字得跟得上；旧名字**已经不再生效**，而唯一的调用处是 `npm run build:edit`，平时不用手敲。

两种构建形态对照（`/chat/`、`/api/chat` 两边都有，所以不列了）：

| 命令 | 详情页 | 列表页 + 首页 | `/api/content/save` | `/api/content/create` | 编辑 / 新建按钮 |
| --- | --- | --- | --- | --- | --- |
| `npm run build`（服务器） | 预渲染 | 预渲染 | 不存在 | 不存在 | 无 |
| `npm run build:edit`（本机） | 按请求渲染 | 按请求渲染 | 存在 | 存在 | 有 |

`CONTENT_EDIT` 是**唯一**的构建开关，而且只关乎上面这张表里的东西——它不决定站点怎么部署，只决定要不要注入那三个无鉴权的写接口。

编辑构建里**列表页和首页为什么也得改成按请求渲染**：内容层（`getCollection`）是构建期固化的快照，服务端跑起来之后读的还是构建那一刻的数据。这些页面直接扫 `src/content/` 目录（`src/server/content-index.ts`），新建的文件才能立刻出现在列表里、点得进去。

> 编辑构建里的 `/rss.xml` 仍然是构建期快照，不随新建更新——本地编辑没有订阅者，不值得再为它加一条 SSR 规则。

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
- **保存和新建都不会自动 commit / push**，只写本地 `.md` 文件。要发到公网得自己 `git add` + `git commit` + `git push`
- 新建只能填 frontmatter 里最基本的几项（标题 / 简介 / 日期 / 分类 / 标签），日期固定取创建当天；`heroImage`、`updatedDate`、项目的 `tech` / `difficulty` / `github` 都得手工补
- 新建出来的文件**不产生任何备份**，写坏了没有后悔药，撤销只能靠 `git checkout` / `rm`
- 这套「立刻可见」只在**本机编辑构建**里成立。服务器构建（`npm run build`）仍然是构建期快照，新建的内容必须重新构建才能上线
- 保存前会试渲染一遍正文，渲染管线抛错就拒绝保存、原文件不动。但这**拦不住写错代码块语言**：Shiki 对不认识的语言是降级成纯文本而不是报错，实测 `astro build` 照样成功，只是那段没有高亮
- 保存时会校验 frontmatter 逐字节不变，改不动它——这是防「写坏一个文件导致整站构建失败」的兜底
- 服务器构建的产物里仍然带着新建面板那几十行 CSS（`global.css` 是全站共享的，组件里的 `<style>` 会漏进全站 chunk，所以样式都写在 `global.css` 里）。那些页面确定命中不到任何元素，属于无害残留——验证隔离性时要 grep HTML / JS，别 grep CSS，否则会看到一条假失败

### 一个踩过的坑：保存 ≠ 有备份

`src/content/notes/` 曾经**没有被 git 跟踪**（显示为 `?? src/content/notes/`），而 `blog/`、`projects/`、`solutions/` 都是跟踪的——那段时间里误删或写坏笔记找不回来，写这个编辑器时就真的写坏过一次，最后是从会话记录里逐字节还原的。现在这些笔记已经纳入版本管理了。

编辑器和新建器本身**只保证写入的原子性，不产生任何备份**：它们不会 commit，也不会留副本。四个分区都是这样——真正的后悔药始终是 git：

```bash
git add src/content/ && git commit -m "更新内容"
```

改完发到公网同理，还得自己 `git push`。

## 十、关掉 GitHub Pages

站点以前同时发一份到 GitHub Pages（`https://yjjj11.github.io`）。2026-09-23 决定收敛到只发自己的服务器，仓库里的 `.github/workflows/deploy.yml` 已经删掉了——**这一步只是停止以后的自动部署，站点本身还在线**，GitHub 会继续拿最后一次成功部署的产物对外服务。

要真正下线，得去网页端操作（需要仓库的 admin 权限，命令行走不通）：

> GitHub 仓库 → **Settings** → 左侧 **Pages** → **Source** 改成 **None** → Save

改完 `https://yjjj11.github.io` 就会 404。

**关之前先确认自己的服务器能访问了**——顺序反了就是一个真空期，什么都没有。反过来说，Pages 留着不花一分钱，也不影响新站，不急着关。

几点值得知道的：

- **关掉之后，旧站被搜索引擎收录的那些链接会变成 404。** 新站如果有域名，收录会慢慢被替换过去；没有域名（IP 访问）的话替换不过去，只能等旧链接淡出。在意收录的话，`https://你的域名` 上线后去百度搜索资源平台和 Google Search Console 重新提交一遍 sitemap，脚本见 `scripts/baidu-push.sh`
- **仓库名 `yjjj11.github.io` 不用改。** 它只是仓库名，跟部署形态无关。（改仓库名会让 `git clone` 的地址变，没必要找这个麻烦）
- **那个 workflow 文件在 git 历史里还在**，想捞回来随时可以：`git log --diff-filter=D --oneline -- .github/` 找到删它的那次提交，`git checkout <那个提交>^ -- .github/` 就恢复了。恢复之后但凡往 `main` push 一次，Pages 就会重新开始部署
