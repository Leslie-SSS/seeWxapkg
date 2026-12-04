# See Wxapkg 代码审查报告

> 审查范围：完整覆盖 `backend/`（Go 7435 行 + beautify JS/TS 2890 行）、`frontend/src/`（1625 行）、`docs/`、配置与部署文件。
> 审查方式：逐文件通读核心逻辑（pipeline / app 编排 / infra / api / domain / report / beautify 引擎 / 前端），不修改任何代码与文档，仅输出本报告。
> 结论概览：**发现 20 个严重 BUG + 20 个最值得改进的优化项**。其中 2 个为高危安全问题（路径遍历、整数溢出越界），2 个为默认部署下即触发的功能性致命缺陷（SSE 事件断流、beautify 端口冲突）。

---

## 一、20 个严重 BUG

### B1. 【高危·安全】报告接口路径遍历，可读取服务器任意 `.json` 文件
- 文件：`backend/internal/app/task_query_service.go:88-101`、`58-68`
- 问题：`GetNamedReport` 直接把前端查询参数 `name` 拼进 `filepath.Join(dirs.ReportsDir, name+".json")`，**未做任何白名单/净化**。传入 `name=../../../../etc/passwd` 即可读到 `/etc/passwd.json`（任意可读路径 + `.json` 后缀）。
- 影响：任意文件读取（信息泄露）。`GetTaskReport` 把这个参数原样透传，无鉴权。
- 修复方向：对 `name` 做固定枚举白名单（recovery-report / manifest-recovery-report / js-recovery-report / wxml-recovery-report / wxss-recovery-report / zip-manifest / package-profile / diagnostics），或 `filepath.Base` + 后缀锁定在 `reportsDir` 内。

### B2. 【高危·安全/崩溃】解包越界检查存在 uint32 溢出
- 文件：`backend/internal/service/unpack.go:221`、`228`
- 问题：`if file.Offset+file.Size > uint32(len(data))` 中 `Offset`/`Size` 来自包头的 4 字节字段（攻击者可控）。当 `Offset+Size` 超过 `0xFFFFFFFF` 时 **uint32 加法回绕**，条件被绕过；随后 `data[file.Offset:file.Offset+file.Size]` 会读取越界内存或触发 panic。
- 影响：越界读 / 进程崩溃 / 潜在信息泄露。配合恶意构造的 wxapkg 即可触发。
- 修复方向：改用 `int64(file.Offset)+int64(file.Size) > int64(len(data))`，并预先校验 `Offset<=len(data)` 与 `Size<=len(data)-Offset`，在并发提取前完成全部边界校验。

### B3. 【崩溃】事件 Broker 在释放锁后向订阅者通道发送，可能 panic "send on closed channel"
- 文件：`backend/internal/infra/events/broker.go:37-64`
- 问题：`Publish` 在持锁快照 `subscribers` 后 **先 `Unlock()` 再逐个 `ch <- event`**。若此时订阅者 `Cancel`/`Close` 关闭了通道，`Publish` 会向已关闭通道发送 → **panic 崩溃整个进程**。
- 影响：任一客户端断开 SSE 的瞬间可能打挂服务（尤其高频进度推送场景）。
- 修复方向：在持锁期间完成发送，或发送前对 `closed` 状态做二次确认；对 `send` 用 `recover` 兜底；`Publish` 内部也加 `recover`。

### B4. 【致命·功能】多进程部署下 SSE 事件流完全断流（默认 docker-compose 即触发）
- 文件：`backend/cmd/worker/main.go:40` 与 `backend/cmd/server/main.go:55`
- 问题：API 进程与 Worker 进程各自 `events.NewBroker()` 创建**相互独立**的事件总线。`RunTask` 在 Worker 中运行并 `Publish` 事件，但前端连接的 `/api/events` 由 API 进程的 Broker 提供 —— 二者毫不相连。
- 影响：默认 `docker-compose.yml`（api + worker 分离）下，前端进度条永远卡在“开始处理…”，且 `complete`/`partial` 事件到不了前端，`ResultPanel` 永不出现（UI 只依赖 SSE，无轮询兜底）。
- 修复方向：前端应把共享文件任务仓库中的 API 状态作为权威来源，通过轮询兜底 SSE，确保 API 与 Worker 分进程时仍能收到进度和终态。

### B5. 【正确性】`VerifyManifest` 仅凭 `HasAppServiceJS` 就判定页面存在，验证形同虚设
- 文件：`backend/internal/pipeline/verify/manifest_verify.go:42-44`
- 问题：只要包里存在 `app-service.js` / `page-frame.*`，`exists` 直接置 true，页面文件实际是否存在被忽略。由于 `app-service.js` 几乎是通用包标配，manifest 闭环校验对绝大多数包**直接通过**。
- 影响：违背项目核心承诺“解包成功 ≠ 反编译成功”，会把未真正恢复页面的包判为 `completed`。

### B6. 【正确性】`VerifyArtifacts` 强制要求 `.js+.wxml+.wxss` 三者齐全才算成套，过于严苛
- 文件：`backend/internal/pipeline/verify/artifact_verify.go:68-74`
- 问题：页面 triplet 必须同时具备 `.js`、`.wxml`、`.wxss`。但大量页面**根本没有 `.wxss`**（无样式）。这些合法页面被记为“缺失 triplet” → `Success=false` → 制造大量虚假 `partial`/失败。
- 修复方向：`.wxss` 改为可选（仅 `.js`+`.wxml` 视为成套），`.wxss` 缺失作为软提示。

### B7. 【正确性】零页面恢复仍可被判为 `completed`
- 文件：`score.go:25-26` + `compile_service.go:806-816` + `manifest_verify.go`（0 页时循环不执行，`Success` 保持 true）
- 问题：当恢复出 0 个页面时，`TotalPages==0` 使评分与 artifact 校验都“空过”，`manifest.Success` 仍为 true，`determineFinalStatus` 返回 `completed`。
- 影响：完全失败的恢复被报告成成功，严重误导用户。

### B8. 【稳定性】Beautify HTTP 服务失败仍返回 `success:true`，熔断器失效
- 文件：`backend/internal/beautify/server.js:80-86` + `beautify/service.go:327-334`
- 问题：美化异常时 `server.js` 返回 `{success:true, content(原始), warning:"Beautify failed..."}`。Go 侧 `beautifyWithContext` 看到 `success` 为真 → 当作成功 → `circuitBreaker.RecordSuccess()`。**失败被记成成功，熔断器永远不会打开**，美化服务长期故障时毫无保护。

### B9. 【部署】`backend-api` 与 `backend-worker` 同时抢占 3001 端口，worker 端美化被静默禁用
- 文件：`beautify/service.go:78` + `cmd/server/main.go:31`、`cmd/worker/main.go:24`
- 问题：两个容器都调用 `InitBeautifyService`，都尝试在 `BEAUTIFY_PORT=3001` 启动 Node 美化服务。默认 compose 下后启动的一方 `EADDRINUSE` 失败并被 `catch` 后**静默禁用美化**。若 worker（真正执行解包美化的进程）输掉端口竞争，则实际解包美化被关闭。
- 修复方向：端口可配置/错开；或由 Worker 复用 API 的 beautify HTTP 端点，而非各自起服务。

### B10. 【可靠性】队列 Worker 无 `recover`，handler panic 直接崩溃进程并静默丢弃任务
- 文件：`backend/internal/infra/queue/file.go:74-91`、`inmem.go:37-48` 消费者循环
- 问题：worker 直接调用 `handler(ctx, taskID)`。一旦 `RunTask` 中 panic（如 B3 的 send-on-closed-channel，或任何意外错误），Go 的 panic 会**终止整个进程**；即使被外层某处 recover，延迟的 `os.Remove(claimedPath)` 已把 job 文件删掉，任务既未标记 failed 也未完成，**永久卡死**。
- 修复方向：handler 外层包 `recover`，panic 时把任务标记为 `failed` 并进入 DLQ，而不是丢文件。

### B11. 【健壮性】`cmd/server` 的“优雅停机”实为 `os.Exit(0)`，跳过所有 defer
- 文件：`backend/cmd/server/main.go:87-94`
- 问题：信号处理器调用 `os.Exit(0)`。`defer service.StopBeautifyService()`、`defer workerCancel()`、DB 连接关闭等**全部不执行**；在途任务被直接杀死（状态停留在中间阶段，无终态）。注释写的“graceful shutdown”名不副实。
- 修复方向：`srv.Shutdown(ctx)` + 等待 worker 排空 + 再退出；不要在信号处理里 `os.Exit`。

### B12. 【安全/规范】CORS 同时设置 `Allow-Origin: *` 与 `Allow-Credentials: true`
- 文件：`backend/cmd/server/main.go:132-133`
- 问题：这是无效且不安全组合（浏览器会拒绝），且等于对任意源开放。其余接口未单独设 CORS，仅 SSE handler 自行设置，策略不一致。
- 修复方向：二者互斥；要么限定具体前端源并保留 credentials，要么用 `*` 但去掉 credentials；统一由中间件处理。

### B13. 【数据损坏】Node 美化不可用时，`beautifyHTML` 朴素插入换行破坏 WXML/HTML
- 文件：`backend/internal/service/unpack.go:322-338`（被 `beautifyContent` 267-272 调用）
- 问题：当 `beautify` 开启但 `beautifyService==nil`（Node 未找到/禁用）时，`.wxml`/`.html` 走 `beautifyHTML`：对**每个 `>` 后、每个 `<` 前**粗暴插入换行。这会破坏内联文本（如 `a > b`）、`CDATA`、`<script>`/`<style>` 内容。
- 影响：美化开启但 Node 缺失时，产出的 WXML/HTML 被不可逆损坏。

### B14. 【逻辑】`wuWxapkg.js` 分包递归 `findDir` 未向上传递返回值
- 文件：`backend/internal/beautify/wxappUnpacker/wuWxapkg.js:153-172`
- 问题：递归调用 `findDir(workDir, oldDir)` 返回 `true` 后，外层 `else` 分支未 `return` 该结果，导致顶层 `findDir` 可能返回 `undefined`，`doSubPkg` 仍为 `false`，从而**即使分包已被找到并处理，仍抛“请通过 -s 参数指定主包”错误**。

### B15. 【正确性】`MergeFallbackArtifacts` 用 fallback 覆盖原生恢复结果，且 artifact 清单引用不存在的文件
- 文件：`backend/internal/pipeline/recover/fallback_wxapp_unpacker.go:43-92`
- 问题：①合并时**无条件覆盖** SourceDir 中已存在的原生恢复文件（可能用质量更低的 fallback 结果覆盖更好的原生结果）；②`collectRecoveredFiles` 列出 fallback 目录下**所有扩展名**文件，但 `MergeFallbackArtifacts` 只合并 `.js/.json/.wxml/.wxss/.wxs`，导致 artifact 清单里出现 SourceDir 中并不存在（如 `.png`/`.html`）的条目。

### B16. 【正确性】`verify_artifacts.js` 误把小程序内绝对路径当作文件系统绝对路径解析
- 文件：`backend/internal/beautify/runtime/verify_artifacts.js:71-73`
- 问题：`path.resolve(path.dirname(file), ref.src)` 对 `import src="/components/x.wxml"`（小程序内绝对路径）会解析成**文件系统根目录**下的路径，`fs.existsSync` 必然为 false → 误报 “missing ref”，拉低 `VerifierPassed` 评分。

### B17. 【维护/安全】`service/decrypt.go` 是 `pipeline/decrypt/decrypt.go` 的死亡分叉副本
- 文件：`backend/internal/service/decrypt.go`（全文）vs `backend/internal/pipeline/decrypt/decrypt.go`
- 问题：存在两份解密实现，副本**缺少** `ErrNeedAppID`/`ErrBadAppID` 校验与 AppID 校验逻辑，且当前**无任何地方引用**（死代码）。未来若误接该副本，等于引入“不校验 AppID 的加密包解密”回归漏洞。
- 修复方向：删除 `service/decrypt.go`，仅保留 `pipeline/decrypt` 作为唯一实现。

### B18. 【正确性】关闭原生恢复会把所有 decompile 任务强制判为 `partial`
- 文件：`backend/internal/app/compile_service.go:418`
- 问题：`decompilePartial = needsFallback || ...`。当 `NATIVE_RECOVER_ENABLED=false` 时，三个阶段都把 `needsFallback` 置 true，于是**无论 fallback 恢复得多么完整**，终态都被强制为 `partial`。
- 修复方向：`needsFallback` 应只表示“主轨不完整需要兜底”，不应直接等同于“结果不完整”；partial 应由实际产物缺失决定。

### B19. 【部署脆弱性】`ResolveExistingPath` 依赖进程 CWD / 可执行文件祖先目录定位脚本
- 文件：`backend/internal/infra/process/node_runner.go:61-120`
- 问题：`verify_artifacts.js`、`wuWxapkg.js` 通过候选相对路径（`backend/internal/beautify/...`、`internal/beautify/...`）在 CWD 或二进制父目录中查找。编译后的二进制在 Docker 中以非仓库根目录运行时，查找失败 → `RunFallbackRecovery`/`runArtifactParser` 返回 error → **每个任务在 verify/fallback 阶段失败**。
- 修复方向：启动时用绝对路径解析并缓存脚本位置，解析失败则明确 fail-fast，而不是请求时才依赖 CWD。

### B20. 【前端】`handleProgressEvent` 在 complete/partial 分支可能残留 `error`
- 文件：`frontend/src/hooks/useSeeWxapkgUpload.ts:66-85`
- 问题：收到 `complete`/`partial` 时先 `await fetchTaskDetail`（失败会在 catch 里 `setState({error})`），随后成功分支的 `setState` 未清除 `error`，导致**已成功完成的任务仍展示错误信息**。

---

## 二、20 个最值得改进的优化项

### O1. 统一 wxapkg 解包/解密格式为单一可信实现
当前有 3 套互不相同的实现：`service/unpack.go`（Go 解包）、`service/decrypt.go`（死亡副本解密）、`wuWxapkg.js`（JS 解包）。应以 Go `unpack.go` 为唯一规范解析器，删除死亡副本，避免格式理解分叉（也是 B2/B17 的根因）。

### O2. 修复事件 Broker 并发安全性
在锁内完成发送或对 `closed` 二次确认，并为 `Publish` 增加 `recover`，杜绝 B3 的崩溃（见 B3）。

### O3. 让 SSE 在分布式部署可用
以 API 对共享文件任务仓库的轮询兜底 SSE，使 B4 的默认分进程部署可用，并在 README 明确单机部署边界。

### O4. 收紧 `VerifyManifest` 语义
去掉“`HasAppServiceJS`/`HasPageFrame*` 即视为页面存在”的宽松判定，要求页面文件真实存在（或由 page-frame 真实派生），兑现“解包 ≠ 反编译”承诺（见 B5）。

### O5. 放宽 artifact triplet 判定
`.wxss` 改为可选，仅 `.js`+`.wxml` 视为成套；`.wxss` 缺失降级为软提示，避免虚假 `partial`（见 B6）。

### O6. 给 `completed` 加最低产出门槛
要求 `TotalPages>0` 且至少一个 artifact 类可解析，避免空恢复被判成功（见 B7）。

### O7. 用 64 位算术加固越界检查
`extractFile` 改用 `int64` 做 `Offset+Size` 边界判断，并在并发提取前集中校验所有 offset/size（见 B2）。

### O8. 队列 Worker 增加 `recover` 与失败标记
handler 外层包 `recover`，panic 时标记任务 `failed` 并进 DLQ，而非崩溃进程或丢文件（见 B10）。

### O9. 真正的优雅停机
用 `http.Server.Shutdown` + 等待 worker 排空 + 关闭 DB/beautify，替换 `os.Exit(0)`（见 B11）。

### O10. 修正 CORS 策略
`*` 与 `Allow-Credentials` 互斥；统一由中间件处理，避免不安全组合（见 B12）。

### O11. 让 Beautify 服务区分成功/失败 + 熔断器半开单飞
- `server.js` 失败应返回 `success:false`（见 B8）；
- `CircuitBreaker.IsOpen` 在 Open→HalfOpen 后应只允许**一个**探测请求（当前会放行并发的一批），避免半开期被冲垮。

### O12. 消除 beautify 端口冲突
端口可配置/错开，或 Worker 复用 API 的 beautify HTTP 端点，而不是各自起服务（见 B9）。

### O13. 替换朴素 `beautifyHTML` 为真正 HTML 格式化
Node 不可用时要么跳过格式化，要么用可靠格式化器，避免损坏 WXML/HTML（见 B13）。

### O14. 降低内存占用：`collectRawArtifacts` 选择性加载
`NormalizePackage` 把所有“文本类”文件读入 `FileContents` 字符串。大包（含图片/字体且前 512 字节无 NUL 时）会被误当文本整文件载入。应改为按需流式解析、用魔数/更严格二进制探测（见 B2 之外的一类隐患）。

### O15. 脚本路径启动时解析并缓存
`NodeRunner.ResolveExistingPath` 改为启动时以绝对路径解析 `verify_artifacts.js`/`wuWxapkg.js` 并缓存，消除对 CWD 的依赖（见 B19）。

### O16. 减少每阶段持久化开销
`beginStage`/`finishStage` 每次都 `repo.Update`，会产生多次原子文件替换。可在不降低进度真实性的前提下合并高频检查点，减少磁盘同步开销（性能优化）。

### O17. 清理 `fileTaskRepo` 的只写缓存
`task_repo_file.go` 维护 `cache` map 但**只写不读**（Get 每次都从磁盘读），纯属浪费内存与复杂度，应删除或真正用起来。

### O18. 修正 fallback 合并策略
`MergeFallbackArtifacts` 不应覆盖已存在的原生文件（除非原生为空/缺失），且 artifact 清单只应包含实际写入的文件，与合并白名单对齐（见 B15）。

### O19. 修复 `wuWxapkg.js` 分包递归返回值传递
`findDir` 递归命中时向上 `return true`，使分包检测可靠；并收敛其大量 `console.log` 到 stderr/日志（Go 侧忽略 stdout 但徒增 IO）（见 B14）。

### O20. 前端 SSE 健壮性 + 大小校验
- 增加断线重连/退避与轮询兜底（`setInterval(getTask)`），避免连接中断后永远卡住（与 B4 互补）；
- complete/partial 分支清空 `error`（见 B20）；
- 上传大小以真实 `MaxBytesReader` 限制为准，在流式读取前就返回 413，不信任客户端声明的 `file.Size`（见编译校验缺陷）。

---

## 三、按严重程度排序的优先修复清单

| 优先级 | 编号 | 类型 | 一句话 |
|---|---|---|---|
| P0 | B1 | 安全 | 报告接口路径遍历读任意 `.json` |
| P0 | B2 | 安全/崩溃 | 解包 uint32 溢出越界 |
| P0 | B4 | 功能 | 默认部署 SSE 断流，前端永远卡住 |
| P0 | B3 | 崩溃 | Broker 向已关闭通道发送 panic |
| P1 | B9 | 部署 | api/worker 抢 3001 端口，worker 美化被关 |
| P1 | B10 | 可靠 | Worker 无 recover，panic 崩溃+丢任务 |
| P1 | B5/B6/B7 | 正确性 | 验证过松/过严/空恢复判成功，违背产品承诺 |
| P1 | B8 | 稳定 | 美化失败记成功，熔断器失效 |
| P1 | B11/B12 | 健壮/安全 | os.Exit 假优雅停机；CORS 违规组合 |
| P2 | B13/B14/B15/B16/B17/B18/B19/B20 | 数据/逻辑/部署 | 见各条目 |

---

## 四、审查覆盖说明
- **已通读**：`backend/internal/app/*`、`pipeline/*`（classifier/decrypt/normalize/recover/verify/unpack）、`infra/*`（storage/process/events/persistence/queue）、`api/http/*`、`domain/*`、`model`、`config`、`report`、`cmd/*`、`beautify/*`（service/circuit_breaker/server/core/verify_artifacts/wuWxapkg）。
- **已通读**：`frontend/src/*`（App/api/hooks/components）。
- **已核对**：`docs/*` 需求与状态机约束、测试辅助（`tests/testutil`、`tests/golden` 动态构造样本）。
- **未逐行审计但已抽样**：`beautify/wxappUnpacker/{wuJs,wuWxml,wuWxss,wuRestoreZ,wuLib,wuConfig}.js`（第三方反编译启发式，问题多为领域固有限制，已在 B14/B16 反映关键逻辑缺陷）。
- **未做**：运行测试 / 动态复现（按要求“只输出报告，不改代码”）。
