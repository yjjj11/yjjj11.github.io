---
title: 手机热点重启后，Ubuntu 里的代理全失效了
description: Termux + PRoot-Ubuntu 环境下代理地址写死内网 IP 的坑，以及用回环地址一劳永逸的解法
category: 网络
tags: [Termux, PRoot, 代理, 热点]
pubDate: 2026-09-21
---

## 问题现象

平板上的开发环境是：**Android → Termux → PRoot 容器里的 Ubuntu**，Ubuntu 里跑 Claude Code。代理程序跑在**平板本机的安卓侧**，平板通过**手机热点**上网。

第一次开热点时一切正常。手机重启、热点重开之后，平板仍然连着热点，但 Ubuntu 里**所有 API 请求开始报 `API error`**，`claude doctor` 反复重试也没用。

迷惑的地方在于：网络看着是通的，浏览器也能上网，就是 Claude Code 出不去。

## 排查过程

### 1. 先确认代理变量还在不在

```bash
env | grep -i proxy
```

```text
https_proxy=http://10.92.27.169:7890
http_proxy=http://10.92.27.169:7890
ALL_PROXY=http://10.92.27.169:7890
```

变量在，格式也没问题。

### 2. 再看本机实际的 IP

```bash
ip -4 addr show wlan0
```

```text
inet 10.92.27.169/24 scope global wlan0
```

**这里对上了**——但印象里第一次配代理时，IP 不是这个。翻了一下当时的记录：

| | 平板 WLAN IP |
| --- | --- |
| 热点第一次开 | `10.155.50.169` |
| 手机重启热点后 | `10.92.27.169` |

`.bashrc` 里写死的是**旧 IP**，而代理程序早就跟着新 IP 走了。请求自然全部落空。

## 根本原因

手机热点的 DHCP 服务**每次重启都会重新分配内网 IP**，而 `.bashrc` 里的代理地址是**硬编码**的：

```bash
export http_proxy="http://10.155.50.169:7890"   # ← 这个 IP 会变
export https_proxy="http://10.155.50.169:7890"
export ALL_PROXY="http://10.155.50.169:7890"
```

热点一重启，IP 一变，配置就过期了。改一次能好，下次重启再坏——治标不治本。

## 解决方案

### 方案一：直接写回环地址（推荐）

**关键认知：PRoot 不做网络隔离。** 它不是虚拟机，不创建独立的网络栈——Ubuntu 里看到的网卡，就是安卓的网卡。

在 PRoot 里查证：

```bash
ip -4 addr show
```

```text
inet 172.19.0.1/30   scope global tun0     ← 代理 App 的 VPN 接口
inet 10.92.27.169/24 scope global wlan0    ← 和安卓侧完全是同一个 IP
inet 127.0.0.1/8     scope host lo
```

三个接口和安卓侧一模一样。也就是说 **PRoot 里的 `127.0.0.1` 就是安卓的 `127.0.0.1`**。而代理程序就跑在本机上，监听的是同一个回环。

既然这样，代理地址根本不需要写 IP：

```bash
export http_proxy="http://127.0.0.1:7890"
export https_proxy="$http_proxy"
export ALL_PROXY="$http_proxy"
```

实测三种写法都通：

```text
代理 127.0.0.1:7890       → http_code=204  耗时 0.10s
代理 10.92.27.169:7890    → http_code=204  耗时 0.09s
代理 localhost:7890       → http_code=204  耗时 0.15s
```

`127.0.0.1` 永远不变，**热点重启多少次都不会失效**。这是最省事的解法。

### 方案二：动态探测本机 IP

如果代理 App 出于安全考虑只绑定了 WLAN 网卡（没监听回环），方案一就不通。那就别写死，改成**每次开 shell 时自动查当前 IP**：

```bash
_wlan_ip=$(ip -4 addr show wlan0 | grep -oP 'inet \K[\d.]+')
export http_proxy="http://${_wlan_ip}:7890"
export https_proxy="$http_proxy"
export ALL_PROXY="$http_proxy"
```

不想用 `grep -P` 的话，换成 `awk` 等价：

```bash
_wlan_ip=$(ip -4 addr show wlan0 | awk '/inet /{print $2}' | cut -d/ -f1)
```

> ⚠️ **别用 `hostname -I | awk '{print $1}'`**。这个命令输出里 IPv6 排在 IPv4 前面，取第一个字段会拿到一串 IPv6 地址，拼出来的代理 URL 直接是坏的：
>
> ```text
> 240e:473:fb80:8b1e:57d2:a217:1d4c:470c 240e:...:f1cc 172.19.0.1 10.92.27.169
> ```

### 方案三：包成一个命令，按需开关

比无脑 export 更好用的是做成函数——有时候需要直连、有时候需要走代理，随时切：

```bash
# ~/.bashrc
proxy_on() {
  local ip
  ip=$(ip -4 addr show wlan0 2>/dev/null | grep -oP 'inet \K[\d.]+')
  [ -z "$ip" ] && ip=127.0.0.1
  export http_proxy="http://${ip}:7890"
  export https_proxy="$http_proxy"
  export ALL_PROXY="$http_proxy"
  echo "代理已开启：$http_proxy"
}

proxy_off() {
  unset http_proxy https_proxy ALL_PROXY
  echo "代理已关闭"
}
```

默认先试 `127.0.0.1`，探测不到 WLAN IP（比如没连 WiFi）时也能兜住。

## 经验总结

- **任何会变的地址都不要硬编码**。内网 IP、容器 IP、热点网关都是 DHCP 说了算，写死就是在等它过期
- **PRoot / chroot 类容器不做网络隔离**，宿主的网络接口在容器里看得见、也连得通。所以"代理跑在宿主上"这种情况下，容器里直接用 `127.0.0.1` 就行——这一点能省掉一堆 IP 探测逻辑
- **改完 `.bashrc` 记得 `source ~/.bashrc`**，或者开个新终端。另外 `.bashrc` 只在**交互式 shell** 里生效，如果你把它挂在 systemd 服务或脚本里跑，得单独配环境变量
- 排查这类问题有个固定套路：`echo $http_proxy` 看配置 → `ip addr` 看真实 IP → 两边一对，基本就现形了
