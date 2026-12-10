# 链路观测

Docker 管理端和独立 Linux 探针。探针默认每分钟并行进行 TCPing 与 ICMP。管理端按节点地区和运营商显示结果，并比较大陆和境外探针对同一目标的可达性。

## 部署管理端

将本仓库的 compose.yaml 和 .env.example 放到管理主机。复制 .env.example 为 .env，填写管理员密码和节点可访问的 HTTPS 地址。将 HTTPS 反向代理指向本机 127.0.0.1:8080。

| 环境变量 | 用途 |
| --- | --- |
| ADMIN_PASSWORD | 首次登录的管理员密码，Compose 启动时仍需填写 |
| PUBLIC_URL | 探针访问的 HTTPS 源地址，例如 https://monitor.example.com |
| MANAGER_IMAGE | 管理端镜像，默认使用 ghcr.io/zikq-shmily/link-observatory:latest |
| MANAGER_PORT | 管理端发布到宿主机的端口，默认 8080 |
| RELEASE_URL | `latest`（默认）使用 GitHub 最新稳定版，也可填写固定版本的 Release 下载前缀 |
| INSTALL_SHA256 | 固定版本用于本地菜单更新的 install.sh 校验值，在该版本的 SHA256SUMS 中查看 |

首次部署和后续升级均可使用以下命令。数据存储在 monitor-data 持久卷的单实例 JSON 快照中。

~~~sh
docker compose pull manager
docker compose up -d --no-build
~~~

离线部署可从 GitHub Releases 下载本机架构的 Docker 镜像归档，按 SHA256SUMS 验证后用 docker load 导入，再把 MANAGER_IMAGE 设置为 link-observatory:<版本标签>。

登录后，从页面顶部的「修改密码」输入当前密码，并确认新密码。保存成功后，所有管理员会话会退出，需要用新密码重新登录。新密码的哈希保存在 `monitor-data` 卷中，容器重启或升级后继续使用新密码。网页改密后，编辑 `.env` 中的 `ADMIN_PASSWORD` 无法重置该密码。

## 邮件提醒

在管理端顶部打开「邮件提醒」，填写 SMTP 主机、端口、发件地址和收件地址。可选 TLS（常用 465）或 STARTTLS（常用 587）。需要身份验证时，填写 SMTP 用户名及密码或授权码。先点击「发送测试邮件」验证配置，再启用并保存所需的通知。已保存的 SMTP 密码留空即保留，密码保存在管理端的数据卷中。

「探针状态」「TCPing 状态」和「ICMP 状态」各自同时订阅异常与恢复。升级时，原来勾选任一事件的类别会开启。

探针超过 3 分钟未发送心跳时触发离线通知，再次上报心跳时触发恢复通知。TCPing 和 ICMP 分别检测，大陆至少两个运营商连续三轮对同一 IP 超时且境外同期成功时触发异常。原受影响的运营商连续两轮恢复且境外仍可达时触发对应协议的恢复。缺失结果、DNS 失败和探测不可用不计为超时。

「监测目标」和「探针节点」列表可拖动行首手柄排序。管理端保存顺序，网页刷新或重新登录后继续使用。

## 部署探针

1. 在管理端的「探针节点」添加节点，填写地区、运营商和观测分组。
2. 在「安装并注册」复制命令到探针 Linux 主机执行。命令按行展示参数，通过 `curl … | bash -s --` 运行 GitHub `main` 分支上的 `install.sh`，它会在执行时下载最新稳定发行版的安装文件。安装器再下载并校验对应架构的探针二进制。若配置固定版本，命令会直接使用该版本。一次性注册令牌有效期为 15 分钟。
   GitHub 下载受限时，勾选「使用 gh-proxy」并输入自定义 HTTPS 地址，例如 `https://gh-proxy.example.com` 或带路径的 `https://gh-proxy.example.com/cache`，再点击「生成命令」。下载时会在 GitHub 文件链接前加上这个前缀。脚本和二进制均采用该地址。探针仍直接连接管理端注册和上报。
3. 添加监测目标，填写 IPv4、IPv6 或完整域名，以及已知开放的 TCP 端口。比较大陆和境外的可达性需要至少两个不同运营商的大陆节点和一个境外节点。

域名目标需要 v0.1.2 或更新的探针。各节点每轮从本机解析 DNS，优先选择 IPv4，TCPing 和 ICMP 使用同一个地址。目标详情显示每个节点的解析 IP 或 DNS 错误。判定使用同一轮、同一目标 IP 和端口的结果。

目标详情展示最近 12 个已结束轮次，可查看每轮大陆和境外的 TCPing、ICMP 可达节点数与有效节点数。旧轮次可用保留的同轮原始样本补齐明细。

大陆至少两个不同运营商 TCPing 超时、同一探针的 ICMP 有回包，且境外 TCPing 成功时，连续三轮标记为「疑似 TCP 阻断」。若大陆两个运营商的 TCPing 和 ICMP 都超时，且境外两个协议都成功，连续三轮标记为「TCP 与 ICMP 均超时」。同一运营商在该轮有对应协议的成功结果时，不计入该协议的超时证据。已触发的事件在原受影响运营商及境外探针连续两轮测到相应协议恢复后关闭。

探针运行时使用单个静态二进制。root 安装后可执行 `/opt/link-observatory/install.sh`，程序和数据在 `/opt/link-observatory/nodes/<节点 ID>/`。普通账号的探针和脚本位于 `~/.local/share/link-monitor/nodes/<节点 ID>/`。后续操作使用安装时的账号。脚本使用主机已有的 Bash、wget、sha256sum 和 flock。ICMP 优先使用 Linux 普通 Echo 套接字。若进程已有 `CAP_NET_RAW`，可回退到原始套接字。两种方式均不可用时，节点的 ICMP 栏显示「不可用」，TCPing 继续运行。

在「探针节点 → 探测设置」可把所有节点的探测间隔设为 1 至 10 分钟。已升级到 v0.1.1 的探针自动读取并应用设置。v0.1.0 节点仍按每分钟探测，管理端仅采纳与当前间隔对齐的结果。

探针和回程端均与 GitHub 最新稳定发行版比较。版本一致时显示 `latest`，鼠标悬停可查看实际版本号。有更高的可安装版本时显示「可更新」。

本地 `install.sh` 菜单提供启动 / 重启、更新 / 重装、卸载、当前运行状态及设置 GitHub 下载方式。选择「当前运行状态」或执行 `./install.sh --status` 即可查看进程、版本、管理端及下载方式。多个节点时用 `--node <节点 ID>` 指定。

更新时，脚本向管理端读取版本与 SHA-256，再按本地保存的下载方式从 GitHub 获取新版脚本和二进制。可从菜单更改或清除 gh-proxy。新版探针二进制与本地 `install.sh` 一起更新，并保留原有注册信息。gh-proxy 及新菜单需要 v0.1.10 或更新的安装脚本。旧节点可通过管理端的「更新命令」换用新版脚本。旧版 root 节点更新时会迁移到 `/opt/link-observatory`。

## 从管理端更新

管理端和节点升级到 v2.1.0 后，在「探针节点 → 更新」或「监测目标 → 路由追踪 → 更新回程端」可发起更新。节点通过现有连接领取任务，沿用本机保存的 GitHub 下载方式。更新使用配置的官方稳定发行版，校验后重启该实例。管理端收到目标版本后显示「更新完成」。离线节点可在 20 分钟内领取任务，失败详情保存在实例目录的 update.log。

旧版本节点需通过本地 install.sh 更新一次。后台更新对话框仍可生成手动更新命令。

执行本地 `./install.sh uninstall` 会停止探针并离线删除该实例。root 主机有多个节点时，用 `/opt/link-observatory/install.sh --node <节点 ID> uninstall` 指定要卸载的节点。共享脚本和目录在卸载后仍可保留。管理端的「移除节点」用于吊销凭证。

## 路由追踪

从 v2.0.0 开始，先升级管理端，再用各探针本地的 install.sh 选择「更新 / 重装」。原有目标、注册凭证、探测历史和 SMTP 设置继续使用。

每个监测目标可在「路由设置」中开启定时追踪，间隔可选 5、15、30 分钟或 1、6、12、24、48 小时。现有探针升级后可以执行去程。在自己管理的目标主机执行「部署回程端」生成的独立 GitHub 安装命令，可从该主机追踪到各探针的公网出口。家宽使用运营商 NAT 时，回程以观测到的公网地址为终点，可能只能观测到运营商网络。

点击「立即追踪」可以让在线且支持手动追踪的节点执行一轮追踪，定时追踪关闭时也可使用。手动结果会展示在路由详情中，定时结果继续用于路由变化确认。

探针和回程端使用 IP.SB 的纯文本接口查询公网出口，IPv4 使用 `https://api-ipv4.ip.sb/ip`，IPv6 使用 `https://api-ipv6.ip.sb/ip`。请求通过对应地址族直连并设置 `User-Agent: Link-Observatory`。

回程端从 GitHub 的 install-return.sh 入口安装。root 安装后使用 /opt/link-observatory/install-return.sh 查看状态、更新或卸载。同一主机有多个回程端时加 --node <回程端 ID>。普通账号使用实例目录中的 install-return.sh。先前以 install.sh 管理的回程端更新后会获得独立入口。

从 v2.0.1 开始，安装和升级时优先复用本机支持 JSON 输出的完整版 NextTrace，否则下载官方完整版到实例目录。使用 gh-proxy 时，两个项目的 GitHub 下载均经该代理。NextTrace 的地理位置、ASN 和线路标签取决于上游数据，可用性随网络环境而异。路由失败时，原有 TCPing 和 ICMP 探测继续运行。

去程和回程按探针、地址族及实际目标 IP 分别比较。连续两轮确认同一跳点变化后写入「变化记录」。打开「邮件提醒」并勾选「路由变化」可接收含变化跳点的邮件。出口 IP 变化会单独记录，回程重新建立对比基线。

## 网络测速

网络测速需要 v2.2.0 及以上的管理端、目标主机回程端和发起测速的探针。登录后打开「网络测速」，选择已经绑定回程端的监测目标。

- **探针 iPerf3**。在发起探针和目标主机安装 `iperf3`。选择 TCP 或 UDP、测试方向及每方向时长，支持 1、2、4 或 8 条并行流。v2.2.5 及以上的发起探针可从流式 JSON 和旧版 iPerf3 的文本区间输出读取实时速率。UDP 可设置 1–1000 Mbps 的总目标码率，码率按流数分配，最终结果显示接收速率、丢包率和抖动。
- **iPerf3 服务端**。在目标主机启动监听，最多运行 5 分钟。就绪后复制 TCP 或 UDP 命令到本机终端执行。v2.2.4 及以上的管理端和回程端配合支持 `--json-stream` 的 iPerf3，可显示各并行数据流的合计实时速率和每方向最后一次测试的平均速率。上传显示服务端接收速率，下载显示服务端发送速率。默认端口为 5201，可在「测速设置」中修改。目标端需放行该端口的 TCP，使用 UDP 时也需放行同号 UDP 端口。
- **浏览器测速**。填写目标主机的 HTTPS 源地址，例如 `https://speed.example.com`，并将该源地址上的 `/link-speed/` 代理至同一台目标主机的 `127.0.0.1:8765`。管理端按需启动测速端点，浏览器直连目标，显示上传、下载和 HTTP 往返时间。

HTTPS 管理页面通过同源 WSS 接收 iPerf3 服务端速率，连接失败时自动改用现有 HTTPS 轮询。管理端前方使用 Nginx 时，可将以下配置加入管理域名的站点，并按实际部署填写管理端地址。

~~~nginx
location = /api/admin/speed/live {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
}
~~~

浏览器测速的下载和上传分别预热，随后可各自采样 5、10 或 20 秒，默认 10 秒。支持 1、2 或 4 路并行 HTTP 请求，旧回程端最多 2 路。从 v2.2.5 起，下载按浏览器已接收字节更新，上传按新版回程端已接收字节更新，完成后显示平均速率和实际采样时长。每方向的流量上限分别为 128、256、512 MiB（含预热和重试），早于 v2.2.2 的回程端为 128 MiB。并行请求共享上限。达到上限时该方向结束采样，单个请求上限为 32 MiB。

浏览器测速的 Nginx 配置可放在测速域名的 HTTPS 站点内。保留原始路径及请求头，关闭此路径的缓冲、压缩和缓存。

如果此路径已有连接和请求限流，4 路模式要求测速客户端可同时发出至少 4 个请求。可使用每 IP 4 个并发请求和 `rate=10r/s`、`burst=20 nodelay`。

~~~nginx
location /link-speed/ {
    proxy_pass http://127.0.0.1:8765;
    proxy_http_version 1.1;
    proxy_buffering off;
    proxy_request_buffering off;
    proxy_cache off;
    gzip off;
    client_max_body_size 32m;
}
~~~

本机手动测试 UDP 的命令示例。第一条测试上传，第二条测试下载。

~~~sh
iperf3 -c speed.example.com -p 5201 -t 10 -u -b 20M
iperf3 -c speed.example.com -p 5201 -t 10 -u -b 20M -R
~~~

## GitHub 构建

推送分支触发 CI。推送 v0.1.1 这类版本标签触发 Release，生成 amd64 和 arm64 的 Linux 探针、管理端二进制、可导入的 Docker 镜像归档及校验清单。发行版内的 install.sh 由工作流注入探针二进制摘要，安装命令使用该发行版脚本。GHCR 发布对应版本和最新稳定版的 latest 标签。

本地开发使用 Go 1.26 或更新版本。管理端测试可运行 go test ./...，本地监听使用 ADDR=127.0.0.1:8080、PUBLIC_URL=http://localhost:8080，并设置 ADMIN_PASSWORD。
