# 部署到自己的服务器（Ubuntu / Debian）

同一份代码支持两种构建，互不影响：

| 构建命令 | 产物 | 用途 |
| --- | --- | --- |
| `npm run build` | `dist/` 纯静态 HTML | GitHub Pages（无聊天功能） |
| `npm run build:server` | `dist/client/` + `dist/server/` | 自己的服务器（带 `/api/chat` 和悬浮聊天窗） |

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
SITE_URL=http://你的服务器IP:3000 npm run build:server
PORT=3000 HOST=0.0.0.0 node ./dist/server/entry.mjs
```

浏览器打开 `http://你的服务器IP:3000/home/`，右下角应该出现 `>_` 悬浮按钮，点开就能聊天。

> `SITE_URL` 决定 sitemap 和 RSS 里的绝对地址，换成你自己的地址即可；以后有域名了改成 `https://你的域名` 再重新构建。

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
cd /srv/blog && git pull && npm ci && npm run build:server && systemctl restart blog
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
| 打开页面没有悬浮聊天按钮 | 用的是静态构建（`npm run build`）；服务器上必须用 `npm run build:server` |
| 聊天报"服务端未配置密钥" | `.env` 里 `DEEPSEEK_API_KEY` 没填，或 systemd 的 `WorkingDirectory` 不是 `/srv/blog` |
| 聊天报 502 | 服务器连不上 `api.deepseek.com`，检查出网/防火墙 |
| 改 `.env` 不生效 | 重启服务：`systemctl restart blog` |
| 想换模型 | `.env` 里改 `DEEPSEEK_MODEL=deepseek-v4-pro`（更强、更贵） |
| 聊天记录 | 存在访客浏览器 localStorage（key `zyjs-chat-history`），服务端不保存任何对话 |

## 八、这个功能里密钥的安全性

- 密钥只存在于服务端（`.env` 或 systemd 环境变量），**不会发到浏览器**，也不会被编译进 `dist/`
- 前端调用的是同源的 `/api/chat`，由服务端转发给 DeepSeek；浏览器里看不到密钥
- 访客如果填了自己的 key，只会存在**自己的** localStorage 里，请求时随 body 传给服务端用一次，不落库
- 服务端只透传白名单字段（role / content，单条截断 8000 字符、最多 50 条），防止被当成任意参数的代理滥用
