# NovelHarness Windows 桌面版

## 安装与使用

在 64 位 Windows 10 / 11 上运行 `NovelHarness-Setup-x64.exe`，用开始菜单打开 NovelHarness。每位 Windows 用户独立安装，无需另装 Node、npm 或 DSH。需要 .NET Framework 4.8 和系统 tar.exe。未安装 [WebView2 Evergreen](https://learn.microsoft.com/microsoft-edge/webview2/concepts/distribution) 的电脑首次安装需联网。自行构建的安装程序未签名，请核对来源和散列。

1. 在桌面窗口创建主机管理员。账号名 2 到 40 个字符，密码 12 到 128 个字符。密码无法找回，请保存好。
2. 新安装的主机有自己的空书库。在「模型」中配置自己的密钥，在「我的书库」新建作品或导入作品备份。不会继承其他站点的 PIN、模型密钥、私人插件或隧道。
3. 在「设置 → 账号与连接」添加独立账号。每个账号单独保存作品、插图、对话和模型配置。同一账号登录这台主机的任何入口都使用同一份数据。换电脑重新安装会创建另一台主机。
4. 本机默认仅监听 `127.0.0.1:3230`。在本机以管理员身份单独开启需要的入口，复制网址给另一台设备。手机浏览器登录后即可写作。退出账号仅注销当前登录，退出程序会停止所有入口。任务忙时窗口会收回托盘，请等任务结束再退出。

## 安装到其他盘与连接已有私人站

Windows 安装时可指定专用目录。例子中的 /D 必须放在最后。/REGISTER 让开始菜单、卸载程序以及下次升级沿用该用户的安装位置。目录只允许当前用户和系统管理员写入，请勿选择源码根目录或现有书库。

```powershell
.\NovelHarness-Setup-x64.exe /S /REGISTER /D=D:\Tool\NovelHarness
```

这台电脑已有独立运行的私人正式站时，可以在安装目录（与 bin 同级）创建纯文本文件 `host.port`，只写本机正式站端口号，重开客户端。桌面端只访问回环地址，先核对私人站健康标记，登录和共享范围由原站的 PIN 控制。桌面端不启动独立账号服务，不接管已有网络入口。原服务离线时可点「重新连接」。关闭窗口不停止原服务。移走该文件再启动，恢复独立账号模式，两种模式的书库互不搬迁。

## 连接方式

| 方式 | 怎样使用 |
| --- | --- |
| 局域网 | 选可信网卡，开启后用界面显示的 HTTPS 地址访问，端口为 3231。首次连接会遇到自签证书，请先与主机上显示的 SHA-256 指纹逐字核对，无法核对就停止。程序不安装根证书、不修改防火墙。 |
| 临时公网 | 点击「获取临时网址」，等待内置 cloudflared 注册成功。关闭或退出后失效。若服务商返回 429，稍后由用户重试。[Quick Tunnels](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/) 适合短时测试，不支持 SSE。 |
| 已有 HTTPS 域名 | 填写纯 HTTPS 来源，如 `https://books.example.org`。反向代理指向本机 `http://127.0.0.1:3232`，保留外部 Host、Origin 及 WebSocket 升级，禁用缓存。不要代理本机管理端口 3230。 |
| Cloudflare 子域名 | 选「Cloudflare 免费子域名」，按照内嵌指引创建 workers.dev Worker 和 [Tunnel + VPC Service](https://developers.cloudflare.com/workers-vpc/get-started/)，指向本机 127.0.0.1 的 HTTP 3232，绑定名 NH，复制界面中的转发脚本后填入 Worker 地址。该路径为实验性功能，[公测计费和请求限额](https://developers.cloudflare.com/workers-vpc/platform/pricing/) 由 Cloudflare 决定。 |

固定入口会在启动时尝试恢复。保存域名仅表示本机代理端口已准备好，外部 DNS、TLS、Worker 与连接器需要自行配置。在另一台设备上验证登录、加载书稿和实时对话。网络管理仅限本机管理员。不要把主机管理员密码分享给其他用户。

## 数据与备份

退出工作台、确认托盘中已关闭后，备份整个安装目录下的 `store` 文件夹（默认在 `%LOCALAPPDATA%\NovelHarness\store`）。卸载保留 store 和 WebView2 配置。恢复时先退出新主机，将已有 store 另存，整体恢复原目录。不要合并 SQLite 文件或边写边复制。备份包含有效会话和私人配置，请妥善保护。迁移单本作品用书库内的导出、恢复。

- `accounts.sqlite` 以随机账号 ID 关联账号与限时会话，保存加盐 scrypt 摘要和会话令牌摘要。开启 WAL，使用外键及有效期索引。
- `books/<账号 ID>/` 内有该账号的 main.sqlite 和 home。每个活跃账号独立运行写作引擎，默认最多两个并发工作空间，空闲后可让位。同账号的多个设备复用同一进程。账号隔离只针对应用访问，能读 Windows 数据目录的人仍能读取文件。
- 程序与编译缓存位于 bin。安装前在 candidate 解包，切换失败时尝试恢复原程序。未打包开发机数据库、测试账号或第三方服务令牌。

## 维护者构建

使用 Windows x64、PowerShell、已签名的 Node.js 24 x64 和官方签名的 cloudflared Windows amd64 可执行文件。从仓库根目录运行，使用全新的构建目录，勿在运行中的数据目录操作。

```powershell
npm.cmd ci
npm.cmd --prefix cloud/tools ci --ignore-scripts
npm.cmd --prefix cloud/official ci --ignore-scripts
$env:NOVEL_RUNTIME_DIR='data/anonymous-runtime'
npm.cmd run build
node --test --test-concurrency=1 desktop/desktop.test.mjs
$build=Join-Path $env:TEMP ('nh-build-'+[Guid]::NewGuid())
.\desktop\prepare.ps1 -Build $build
.\desktop\package.ps1 -Build $build -Connector (Get-Command cloudflared.exe).Source
```

打包前检查构建工具摘要、关键二进制签名和 DSH 模块引用。发布前必须在源码目录以外试装。虚拟机或临时账号可用 `/S /D=<全新绝对路径>` 隔离安装，不注册开始菜单。仅在一次性空库测试中将 WebView2 调试端口绑定到回环地址，设置 NH_QA_PORT、NH_EMPTY_TEST_INSTALL=yes 后运行 `node desktop/installed.test.mjs`。NH_QA_LAN 可指定测试网卡，短暂开启局域网。结束后退出测试实例并关闭调试。另用同一目录覆盖安装，验证登录、原书及关闭后重启。
