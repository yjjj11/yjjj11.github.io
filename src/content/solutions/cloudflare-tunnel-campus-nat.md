---
title: "校园网没公网 IP、也没法端口映射，怎么让外网访问本机服务"
description: "用 Cloudflare Tunnel（cloudflared）把本机 8080 发布到自有域名上：不用公网 IP、不用端口映射、不用找网管"
category: "网络"
tags: ["Cloudflare", "Tunnel", "内网穿透", "校园网", "NAT"]
pubDate: 2026-09-24
---

## 问题现象

本机（Windows 11）上跑着一个 Web 服务，监听 `http://localhost:8080`。想让它能被外网访问，并且绑上自己的域名。

但在**校园网**环境下，常规做法第一步就断了：

- 校园网分给你的是**内网地址**，你在一层 NAT 后面，根本没有可用的公网 IP；
- 出口网关不归你管，想做**端口映射**得去找网管。

于是「外网 → 你的公网 IP:8080 → 端口映射 → 你的电脑」这条路，在第一个箭头就没了下文。

## 思路：把方向反过来

常规的内网穿透是**别人连进来**，所以卡在「没有公网入口」上。

Cloudflare Tunnel 把方向反过来：**由本机主动向 Cloudflare 边缘节点建立一条加密长连接**，问题从「谁在连你」变成「你在连谁」。外网流量全部从这条已经建好的隧道里进来，从头到尾没有任何人直连你的校园网 IP。

所以三件事可以同时不发生：**不用公网 IP、不用端口映射、不用找网管。**

代价也很明确，先摆在前面：

- 流量绕一圈经过 Cloudflare 节点，带宽受它限制；
- **这台电脑关机 / 断网 / 睡眠，服务就下线**——隧道是从这台机器发起的，它不在，路就不在；
- 免费版有流量和速率限制，不适合高并发。

### 前置准备

1. 注册 Cloudflare 账号，把域名接入 Cloudflare 解析（本例 `zjos.com.cn`）；
2. 一台能正常上网的 Windows 电脑；
3. **管理员权限的 PowerShell**——装系统服务需要。

> **为什么域名必须在 Cloudflare**：绑定自有域名那一步，Cloudflare 要替你**自动创建 DNS 记录、自动签发 HTTPS 证书**，域名不在它这儿就无从下手。

## 步骤 1：安装 cloudflared 客户端

管理员 PowerShell 里用 winget 装：

```powershell
winget install Cloudflare.cloudflared
```

装完**新开一个** PowerShell（让 PATH 生效），验证：

```powershell
cloudflared --version
```

能打出 `cloudflared version x.y.z` 就成了。

> **为什么**：cloudflared 是 Cloudflare Tunnel 的客户端程序，跑在你电脑上，负责主动向外建隧道。winget 是 Windows 自带包管理器，一条命令搞定，不用手动找二进制包。

## 步骤 2：在 Cloudflare 后台创建隧道

1. 登录 Cloudflare 控制台 → 左侧 **Zero Trust** → **Access** → **Tunnels** → **Create a tunnel**
2. 填隧道名（随意，例如 `school-pc`），保存
3. 环境选 **Windows**，页面会给出安装命令，形如 `cloudflared.exe service install xxxxx`，**复制到管理员 PowerShell 执行**

执行成功的日志是：

```text
Agent service for cloudflared installed successfully
```

> **为什么是 `service install` 而不是 `cloudflared tunnel --url`**：这两条命令长得像，但完全是两回事。
>
> - `cloudflared tunnel --url ...` 是**前台临时隧道**：PowerShell 窗口一关隧道就断，而且只能用临时的 `xxx.trycloudflare.com` 域名，绑不了自有域名；
> - `service install` 是把 cloudflared **装成 Windows 系统后台服务**：后台常驻、开机自启，不需要一直开着窗口。
>
> 两者是**互相独立的实例**，别同时跑。

## 步骤 3：添加路由，绑定自有域名

回到隧道详情页：

1. 点 **Add a route** → 选 **Published application**（发布应用到公网）
2. 填：

   | 字段 | 值 | 含义 |
   | --- | --- | --- |
   | Subdomain | `www` | 子域名 |
   | Domain | `zjos.com.cn` | 你的域名 |
   | Service URL | `http://localhost:8080` | **Cloudflare 从隧道出口访问你本机服务的地址** |

3. **Add route** 保存

保存完 Cloudflare 会**自动添加 DNS 解析记录**，不用再去 DNS 页面手动加 A 记录。生效等 1~5 分钟。

> ⚠️ **`Service URL` 的协议是这一步最容易填错的地方。**
>
> 整条链路是两段，协议可以不一样：
>
> ```text
> 外网用户 ──https──▶ Cloudflare 边缘 ──隧道──▶ 你的电脑 ──http──▶ localhost:8080
> ```
>
> 第一段是外网访问，Cloudflare 自动上 HTTPS；
> 第二段是**隧道出口到你本机服务**，这里要按**你本机服务实际用什么协议**来填。
> 本机的 Web 服务只跑 HTTP、没有本地 SSL 证书，就必须写 `http://localhost:8080`。
> 写成 `https://localhost:8080` 会**连接失败**——Cloudflare 拿不到一个能验证的证书。

## 步骤 4：管理 cloudflared 服务

装成服务之后，日常用这几条（管理员 PowerShell）：

```powershell
# 查看服务状态
Get-Service Cloudflared

# 启动
Start-Service Cloudflared

# 停止
Stop-Service Cloudflared

# 不再用了：卸载服务
cloudflared.exe service uninstall
```

状态显示 `Running` 就代表隧道在后台跑着。

> **为什么**：cloudflared 已经是系统服务，不再依赖前台窗口，**电脑重启后隧道会自动重建**。

## 步骤 5：让本机 8080 有东西在跑

Cloudflare Tunnel 只是一条**数据通道**，它自己**不提供网页服务**。必须有一个程序真的在监听 8080，隧道才有东西可转发。

先用一个最简单的 PowerShell 测试服务验证通路（**普通**权限窗口即可）：

```powershell
$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://localhost:8080/")
$listener.Start()
Write-Host "服务已启动在 http://localhost:8080"
while ($listener.IsListening) {
    $context = $listener.GetContext()
    $response = $context.Response
    $content = [System.Text.Encoding]::UTF8.GetBytes("Hello from Cloudflare Tunnel!")
    $response.ContentLength64 = $content.Length
    $response.OutputStream.Write($content,0,$content.Length)
    $response.OutputStream.Close()
}
```

浏览器打开 `http://localhost:8080` 能看到那行字，说明本地这一端是通的。

> ⚠️ **这个窗口不能关**。关了 8080 就没人监听了，隧道还在，但后面没有东西应答，网站直接打不开。

验证完替换成你自己的服务就行——Nginx、Gin、Python 站点、`npm start` 什么都行，**唯一的硬要求是它监听 `http://localhost:8080`**（端口要和步骤 3 的 Service URL 对上）。

## 步骤 6：外网访问验证

用手机流量（**别连同一个 WiFi**）打开浏览器访问：

```text
https://www.zjos.com.cn
```

看到 `Hello from Cloudflare Tunnel!`，整套流程就跑通了。

### 完整链路

```text
外网用户浏览器  https://www.zjos.com.cn
        │
        ▼
Cloudflare 边缘节点          ← 自动 HTTPS 证书
        │
        ▼
加密隧道                     ← 由你的电脑主动向外建立的长连接，穿透校园网 NAT
        │
        ▼
cloudflared 后台服务         ← 步骤 2 装的 Windows 服务
        │
        ▼
http://localhost:8080        ← 步骤 3 填的 Service URL
        │
        ▼
本机 Web 服务                ← 步骤 5 跑着的那个
```

## 避坑清单

1. **电脑睡眠 / 休眠会让隧道断掉**。校园网下睡眠就断网，隧道跟着断。唤醒后 cloudflared 会自动重连，但要等几十秒。长期挂服务记得把电源计划里的睡眠关掉。
2. **不需要放行 8080 公网端口**。这是隧道方案最大的优势——流量是本机主动向外建的连接，外部**不会主动连你的电脑 IP**，防火墙那条「入站放行 8080」根本不用加。
3. **`Service URL` 协议填错**：本机是 HTTP 就写 `http://`；只有本机服务自己带 HTTPS 证书才写 `https://`。
4. **临时隧道和系统服务别同时跑**：`cloudflared tunnel --url` 和 `service install` 装出来的服务是两套独立实例，同时开着会抢同一个隧道。
5. **域名没生效先别急着改配置**：DNS 传播要 1~5 分钟，期间打不开是正常的。

## 常用排查命令

```powershell
# 本机 8080 到底有没有人在监听（服务没起来时这里就是空的）
netstat -ano | findstr :8080

# 看 cloudflared 的日志（隧道连不上时看这个）
Get-WinEvent -LogName Application | Where-Object {$_.ProviderName -match "cloudflared"}
```

排查顺序固定：**先看本机 8080 通不通（浏览器直接开 localhost）→ 再看服务 Running 没有 → 最后才怀疑 Cloudflare 那边。**

## 优缺点总结

**优点**

- 校园网 NAT 环境下**不需要公网 IP、不用端口映射、不用找网管**；
- 自动签发 HTTPS 证书，外网访问默认就是 https；
- 本机主动向外建隧道，**不暴露本机 IP**，也不用在防火墙上开洞。

**缺点**

- 流量经过 Cloudflare 节点，带宽受它限制；
- 电脑关机 / 断网 / 睡眠，服务直接下线；
- 免费版有流量与速率限制，不适合高并发生产环境。

## 经验总结

- **NAT 穿透的本质是反转连接方向**。只要有一台机器能主动向外发起连接，就能把「别人连不进来」变成「我连出去、路留在那儿」。想通这一点，方案就不止 Cloudflare Tunnel 一个。
- **隧道不等于服务**。cloudflared 只负责搬数据，端口后面没有东西在监听，域名照样打不开。排查时先把本机的 `localhost:8080` 测通，再去怀疑隧道。
- **两段链路、两套协议**。外网那一段由 Cloudflare 管，本机这一段必须按你服务的真实协议填。这是这类方案最高频的一个坑。
- **挂在自己电脑上的服务，可用性上限就是这台电脑的可用性**。睡眠、断网、重启都在其中——要长期稳定，最后还是得挪到一台不关机的机器上。
