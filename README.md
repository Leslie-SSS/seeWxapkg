<div align="center">
  <h1>See Wxapkg</h1>
  <p><strong>开源、自托管的微信小程序 <code>.wxapkg</code> 反编译工具</strong></p>
  <p>上传文件，自动解密、解包、反编译和整理代码，完成后直接下载 <code>src/</code> 工程</p>
  <p>
    <a href="https://github.com/Leslie-SSS/seeWxapkg/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/Leslie-SSS/seeWxapkg/actions/workflows/ci.yml/badge.svg?branch=main" /></a>
    <a href="https://github.com/Leslie-SSS/seeWxapkg/stargazers"><img alt="GitHub Stars" src="https://img.shields.io/github/stars/Leslie-SSS/seeWxapkg?logo=github&color=14b8a6" /></a>
    <a href="#许可证"><img alt="许可证：MIT 与 GPL-3.0-or-later" src="https://img.shields.io/badge/license-MIT%20%2B%20GPL--3.0--or--later-22c55e" /></a>
  </p>
  <p>
    <a href="https://seewxapkg.keepbuild.cn/"><strong>在线体验</strong></a>
    · <a href="#快速开始">快速开始</a>
    · <a href="#支持范围与限制">支持范围</a>
    · <a href="#api">API</a>
    · <a href="#文档与参与贡献">参与贡献</a>
  </p>
</div>

<p align="center">
  <a href="https://seewxapkg.keepbuild.cn/">
    <img src="./ScreenShot.png" alt="See Wxapkg V2 微信小程序反编译工具首页" width="100%" />
  </a>
</p>

See Wxapkg 可以直接在浏览器中反编译 `.wxapkg` 文件。它会自动识别包类型，在需要时使用 AppID 解密，并完成解包、反编译、排版整理和结果检查。

> [!IMPORTANT]
> 本项目所称“反编译”是对编译产物的**尽力静态恢复**，不是提取原始源码。结果可能缺少原变量名、注释、目录结构或运行时生成内容；“反编译结果已生成”也不代表与原工程完全一致或可以直接运行。

## 主要功能

- 支持普通包、加密包和常见微信 4.x 结构；加密包需要匹配的 AppID。
- 静态反编译，不通过 `eval`、`Function` 或 VM 执行包内 JavaScript。
- 自动反编译并整理 JSON、JavaScript、WXML 和 WXSS，无法确认的内容会如实标记。
- 提供实时进度、结果状态、静态质量分、检查提示和技术报告。
- 下载 ZIP 只包含 `src/`，原始解包依据不会混入交付文件。
- 支持在线使用与单机 Docker Compose 自托管，不依赖外部数据库、缓存或消息队列。

## 快速开始

### 在线使用

打开 [seewxapkg.keepbuild.cn](https://seewxapkg.keepbuild.cn/)，选择或拖入 `.wxapkg` 文件即可。代码整理和深度反编译默认开启；加密包还需要填写对应的 AppID。

> 公开体验站仅在处理期间暂存上传内容，异常遗留及结果数据最长按 72 小时清理；请勿上传敏感、私有或未获授权的软件包，建议在受控环境中自托管处理。详见[隐私与安全模型](./docs/security.md)。

### Docker Compose（单机快速启动）

只需要 Docker Engine 与 Docker Compose：

```bash
git clone https://github.com/Leslie-SSS/seeWxapkg.git
cd seeWxapkg
docker compose up -d --build
```

启动后可访问：

- Web 界面：<http://localhost:3004>
- 健康检查：<http://localhost:9090/api/health>
- API 基地址：`http://localhost:9090/api`

默认 Compose 使用本地文件任务仓库、文件队列和独立 Worker，数据只保存在本机 named volumes 中。停止服务运行 `docker compose down`；确认不再需要任务记录、上传文件和产物后，可运行 `docker compose down -v` 一并删除。队列恢复、AppID 生命周期及清理行为见[生产部署说明](./deploy/production/README.md) 与[隐私与安全模型](./docs/security.md)。

## 使用方法

1. 选择 `.wxapkg` 文件；加密包填写 18 位 AppID（`wx` + 16 位小写十六进制字符）。
2. 点击“开始反编译”，等待系统自动处理。
3. 查看结果提示并下载只含 `src/` 的反编译结果。

<details>
<summary><strong>在哪里查找 wxapkg 文件？</strong></summary>

不同微信版本的目录可能变化，下面仅作为常见位置参考：

- macOS：`~/Library/Containers/com.tencent.xinWeChat/Data/Documents/app_data/radium/users/{一串值}/applet/packages`
- Windows：`C:\Users\{用户名}\Documents\WeChat Files\Applet\{AppID}`

</details>

## 反编译结果

下载包是面向继续阅读和分析的干净工程：

```text
wxapkg-result.zip
└── src/
    ├── app.json
    ├── app.js
    ├── app.wxss
    └── ...
```

`reports/` 技术报告通过结果页或任务 API 查询，不会进入下载 ZIP。处理过程中产生的 fallback 临时副本会在合并后立即删除，不长期保留重复源码。

| 结果状态                                | 含义                                     | 建议                                 |
| --------------------------------------- | ---------------------------------------- | ------------------------------------ |
| 反编译结果已生成（`completed`）         | 核心结果存在且静态检查通过               | 可以继续分析，但不代表与原始源码一致 |
| 结果已生成，部分内容需检查（`partial`） | 已生成可下载结果，但部分内容无法完全确认 | 先阅读检查提示和报告                 |
| 反编译未完成（`failed`）                | 核心步骤无法安全完成                     | 检查 AppID、文件完整性和错误提示     |

结果评分衡量结构完整度和静态可解析性，不表示原始源码复现程度，也不保证运行正确性。

## 支持范围与限制

| 包类型或结构      | 当前支持情况                                                 |
| ----------------- | ------------------------------------------------------------ |
| 标准包            | 支持识别、解包和静态反编译                                   |
| 加密包            | 支持，但必须提供与目标包匹配的 AppID                         |
| 微信 4.x 聚合结构 | 支持常见结构，不承诺覆盖所有客户端版本和编译形态             |
| 独立分包          | 可以识别；缺少主包运行时时会跳过不可靠处理并标记为 `partial` |
| 小游戏包          | 当前仅做分类识别，不承诺完整反编译                           |

微信 4.x 包常包含 `app-config.json`、`app-service.js` 和 `page-frame.html` 等编译运行时文件；这不等同于加密，未加密包无需 AppID。当前版本会尽力恢复 `app.json` 和可静态确认的页面资源，无法确认的内容会标记为 `partial`。

反编译无法重新生成编译时已经丢失的注释、原始变量名、源码目录和构建配置，也无法静态确定所有动态生成、运行时注入或强混淆内容。输出工程不保证可直接重新编译或运行；fallback、生成内容和推断结果会保留来源，不会伪装成原始源码。

## 隐私与部署安全

- **数据默认本地**：不接入外部数据库、缓存或消息队列，任务状态、队列和产物只保存在配置的本地目录或 Docker 卷中。首页 Star 数由 API 服务端向固定的 GitHub 仓库接口查询并短时缓存，浏览器不会直接联系 GitHub，也不会转发访客或任务信息。
- **凭据最小化**：AppID 仅在解密期间短暂写入权限为 `0600` 的一次性文件，完成一次解密尝试或任务失败后立即销毁，不进入任务状态、队列或报告。任务 ID 应视为临时访问凭证，不要公开分享。
- **自动清理**：正常终态会立即删除原始上传、AppID、fallback 工作区和 raw 重复副本；异常遗留、任务记录、恢复源码、报告、失败队列记录及 ZIP 按 `RETAIN_ARTIFACTS_HOURS` 清理。代码默认值为 24 小时，公开体验站当前为 72 小时。
- **部署边界**：API 没有内置用户认证和按用户划分的任务权限；公网部署必须由前置网关提供 TLS、身份认证和限流。`deploy/production/` 中的 Worker 默认禁用外部网络。
- **运行防护**：解包与打包会检查路径穿越、绝对路径、重复 ZIP 条目和符号链接；Node 辅助进程具有执行超时、输出上限和 V8 old-space 限制，仍应配合容器资源限制使用。

完整的文件权限、日志策略和异常恢复细节见[隐私与安全模型](./docs/security.md)。

## 开发与部署

[`deploy/production/`](./deploy/production/) 提供了单机生产部署参考，但不包含身份认证。公网使用前必须替换镜像、域名和证书，并在网关接入身份认证。

<details>
<summary><strong>本地开发</strong></summary>

推荐使用 Node.js 24 和 Go 1.27.5；Go 模块声明的最低版本为 1.26。以下命令适用于 Bash：

```bash
npm ci --prefix backend/internal/beautify
npm ci --prefix backend/internal/beautify/wxappUnpacker

mkdir -p /tmp/seewxapkg-tasks /tmp/seewxapkg-output
cd backend
TEMP_DIR=/tmp/seewxapkg-tasks \
OUTPUT_DIR=/tmp/seewxapkg-output \
go run ./cmd/server
```

另开一个终端：

```bash
cd frontend
npm ci
npm run dev
```

前端位于 <http://localhost:5180>，并将 `/api` 代理到后端 `9090` 端口。直接运行服务默认使用 `memory + inmem`，只适合短时开发，重启会丢失任务状态与队列；持久运行请使用 Compose 的 `file + file`。

</details>

## API

<details>
<summary><strong>查看 HTTP API</strong></summary>

创建反编译任务：

```bash
curl -fsS -X POST http://localhost:9090/api/compile \
  -F 'file=@/path/to/__APP__.wxapkg' \
  -F 'beautify=true' \
  -F 'decompile=true'
```

加密包不要把真实 AppID 直接写进命令行或 shell 历史；请使用[隐私安全验收脚本](./CONTRIBUTING.md#授权样本验证)，它会隐藏输入并通过权限为 `0600` 的临时配置发送。直接调用 API 时，未提供的 `beautify` 和 `decompile` 均为 `false`。

| 方法           | 路径                             | 用途                     |
| -------------- | -------------------------------- | ------------------------ |
| `GET`          | `/api/health`                    | 健康状态、版本和运行能力 |
| `POST`         | `/api/compile`                   | 上传文件并创建任务       |
| `GET`          | `/api/events?taskId=<id>`        | SSE 实时进度             |
| `GET`          | `/api/tasks/:taskId`             | 权威任务状态、阶段和评分 |
| `GET`          | `/api/tasks/:taskId/report`      | 综合或具名技术报告       |
| `GET`          | `/api/tasks/:taskId/diagnostics` | 已脱敏的检查提示         |
| `GET`          | `/api/tasks/:taskId/artifacts`   | 产物清单与来源           |
| `GET` / `HEAD` | `/api/download/:taskId`          | 下载 ZIP 或检查是否就绪  |

`GET /api/tasks/:taskId` 响应中的 `status` 是唯一权威终态。具名报告包括 `package-profile`、各类 `*-recovery-report`、`format-report` 和 `zip-manifest`，实际集合取决于请求选项和任务进度。

</details>

## 配置

<details>
<summary><strong>查看常用环境变量</strong></summary>

下表是直接运行 Go 服务时的默认值；Compose 会按 API 与 Worker 的职责覆盖部分配置（例如 API 只接收任务，代码整理由 Worker 执行）。

| 变量                                                  |                       默认值 | 用途                             |
| ----------------------------------------------------- | ---------------------------: | -------------------------------- |
| `SERVER_PORT`                                         |                       `9090` | API 监听端口                     |
| `MAX_UPLOAD_SIZE`                                     |                   `52428800` | 最大上传大小（50 MiB）           |
| `TEMP_DIR` / `OUTPUT_DIR`                             | `/tmp/seewxapkg` / `/output` | 工作目录与 ZIP 目录              |
| `TASK_REPO_DRIVER`                                    |                     `memory` | `memory` 或 `file`               |
| `QUEUE_DRIVER`                                        |                      `inmem` | `inmem` 或 `file`                |
| `BEAUTIFY_ENABLED`                                    |                       `true` | 是否整理代码                     |
| `DEOBFUSCATE_ENABLED`                                 |                      `false` | 是否启用启发式可读性变换         |
| `NATIVE_RECOVER_ENABLED` / `FALLBACK_RECOVER_ENABLED` |              `true` / `true` | 两条反编译路径开关               |
| `VERIFICATION_ENABLED` / `REPORT_ENABLED`             |              `true` / `true` | 结果检查与报告开关               |
| `NODE_EXEC_TIMEOUT_SECONDS` / `NODE_EXEC_MEMORY_MB`   |                 `60` / `512` | Node 超时与 V8 old-space 上限    |
| `MAX_CONCURRENT_TASKS`                                |                          `4` | Worker 并发数                    |
| `RETAIN_ARTIFACTS_HOURS`                              |                         `24` | 文件保留时间；`0` 表示不自动清理 |

完整校验规则见 [`backend/internal/config/config.go`](./backend/internal/config/config.go)。

</details>

## 文档与参与贡献

- [隐私与安全模型](./docs/security.md)
- [架构与设计约束](./docs/architecture.md)
- [任务状态机](./docs/task-state-machine.md)
- [测试 Fixture 规范](./docs/fixture-spec.md)
- [反编译报告规范](./docs/recovery-report-spec.md)
- [第三方组件与许可证说明](./THIRD_PARTY_NOTICES.md)

Issue 和 Pull Request 都欢迎。较大的功能变化请先提交 [Feature Request](https://github.com/Leslie-SSS/seeWxapkg/issues/new?template=feature_request.md)；Bug 请使用 [Bug Report](https://github.com/Leslie-SSS/seeWxapkg/issues/new?template=bug_report.md)，并提供最小复现和已脱敏日志。不要提交无权分发的真实包；反编译逻辑和第三方代码变更必须补充测试、来源及许可证信息。测试门禁与授权样本验证见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

## Star 增长趋势

<p align="center">
  <a href="https://github.com/Leslie-SSS/seeWxapkg/stargazers">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/star-history-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="./docs/assets/star-history-light.svg" />
      <img src="./docs/assets/star-history-light.svg" alt="See Wxapkg GitHub Star 增长趋势" width="800" />
    </picture>
  </a>
</p>

趋势图由[仓库自动化](./.github/workflows/update-star-history.yml)通过 GitHub API 更新，只保存按 UTC 日期聚合的数量，不保存 Stargazer 用户名。

## 许可证

项目自主代码以 [MIT License](./LICENSE) 发布。兼容 fallback 位于 `backend/internal/beautify/wxappUnpacker/`，源自 wxappUnpacker，并按 **GPL-3.0-or-later** 发布；其源码、修改和许可证随仓库一同提供。再分发或修改前请阅读 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) 及该目录内的许可证。

## 免责声明

本项目仅用于对已获授权的小程序包进行学习、研究、兼容性分析和故障排查。使用者应自行确认其获取、处理、存储和使用软件包及反编译结果的合法权利，并遵守适用法律、平台规则和第三方许可证。项目按许可证“原样”提供，不对反编译完整性、可编译性、运行结果或特定用途适用性作出保证。

<div align="center">
  <sub>让反编译结果更易读，也让不确定性更诚实。</sub>
</div>
