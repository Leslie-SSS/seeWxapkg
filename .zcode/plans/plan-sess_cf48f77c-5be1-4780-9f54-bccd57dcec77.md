# seewxapkg 生产修复实施计划(目标:业务流不再受阻)

## 背景根因(已探明)
- **WXML 恢复失败**:wxappUnpacker 的 `wuWxml.js` 跳过 `function np_0(){}` 顶层声明且不注册进 env,后续求值 nnm require-map 时 `staticEvaluate` 抛 `Unknown identifier: np_0` → 整个 registry 提取致命失败 → 无 WXML;`wuWxapkg.js` 主包只接受 `page-frame.html`/`app-wxss.js`,遇到 `page-frame.js` 直接抛错(B14 `findDir` 返回值丢失同源)。
- **失败原因丢失**:`finalizeTask`→`applyTerminalState` 只落库通用 `errorMessage`,cause 只返回不落库不打日志;`queue/file.go` 还把它覆盖成固定串。
- **误判 partial**:① fallback 的 `.seewx-recovery-status` 状态文件从来没人写 → `result.Partial` 恒 true → 全 100 分任务也 partial;② 格式化 skipped 也算 partial;③ wxml=0 的 partial 消息无说明。
- **美化警告无明细**:日志只打 `Formatter returned a warning`,无文件/类型/内容。
- **前端**:无上传前 `V1MMWX` 嗅探;errorCode 被丢弃,AppID 提示靠正则猜错误文案。

## 一、WXML/JS 4.x 恢复修复(backend/internal/beautify/wxappUnpacker/)
1. `wuWxml.js`:`extractWxmlRegistries` 把顶层 `function np_%d(){}` 声明与 `var np_%d = function…` 收集进 env;`evaluateRegistryNode`(含 :669 nnm 求值)对裸 Identifier 解析到已收集声明;单条目解析失败不再中断整体(已有 per-entry catch 的保持,顶层 throw 收敛)。
2. `wuWxapkg.js`:主包渲染源接受 `page-frame.js`(不再抛错);修复 `findDir` 递归返回值透传(B14)。
3. `wuStatic.js`:Identifier 分支优先查 env,真正未知才抛。
4. 新增 `wuWxml.test.js`(`node --test` 与现有 core.test.js 同设施):用合成 4.x 风格片段(function np_0 + nnm map + e_ registry)断言 registry 提取成功、不再抛 `np_0`。
5. 边界说明:renderer opcode 覆盖(如 `_w`)无样本属经验性问题,保持现有 render_failed 兜底,不扩大范围。

## 二、失败原因可观测性
1. `domain/task/entity.go`:新增 `FailureCause *string json:"failureCause,omitempty"`(已确认不与敏感字段 scrub 列表冲突)。
2. `compile_service.go`:`finalizeTask` 对 cause 做 `report.SanitizeText` + 500 字截断,`applyTerminalState` 在 failed 时写入;`resetTaskForRetry` 清空。
3. 日志:`queue/file.go` handleJob 先 `log.Printf("[Queue] task failed: %v", err)` 再覆盖 LastError;`queue/inmem.go` 与 compile_service 直连模式的 `(%T)` 改为带 `%v` 详情。
4. `dto.go`:`TaskResponseDTO` 暴露清洗后的 `errorDetail`(前端展示)。
5. 测试:扩展现有 `TestFinalizeFailureKeepsRawCauseInternallyAndPublishesSafeEvent` 断言 failureCause 落库且不含敏感路径。

## 三、partial/completed 判定修正
1. `fallback_wxapp_unpacker.go`:状态文件缺失但产物已恢复 → 不再强制 Partial(加 Warn 诊断);仅显式 partial 状态或无可恢复产物才 Partial。
2. `format_tree.go:120` + `compile_service.go:349`:仅 `Failed > 0` 计入 partial(skipped=保留原文,不算缺口)。
3. `determineFinalStatus`:`WXMLFiles==0 && TotalPages>0` 时 partial 消息明确"WXML 模板未还原(0 个可解析 WXML 文件),详见 recovery-report.json";同时关闭"未勾选深度反编译时 wxml=0 却 completed"的口子(`artifacts == nil || !artifacts.Success` 不再依赖 decompileRequested)。
4. 新增/扩展 compile_service 单测覆盖:全 100 分 → completed、wxml=0 → 明确消息、fallback 无状态文件 → 不强制 partial。

## 四、Beautify 警告明细
1. `service.go:461`:日志带 `file=%s type=%s status=%s: %s`。
2. `compile_service.go` 格式化阶段:对 `formatResult.Files` 中带 Warning 的条目补发 `format.files.warning` 诊断(最多 10 条示例 + 保留现有计数),用户可据此定位失败文件。

## 五、前端 AppID 引导 + 错误明细展示
1. `App.tsx` `handleFileSelect`:`file.slice(0,6)` 嗅探 `V1MMWX` → 新 state `requiresAppId` 传入 ConfigPanel。
2. `ConfigPanel.tsx`:新增 `requiresAppId?: boolean` prop,复用现有 amber alert 样式展示"检测到加密包,需提供 AppID"。
3. `useSeeWxapkgUpload.ts`:`UploadState` 增加 `errorCode`/`errorDetail`(事件与 applyTaskDetail 两处补上,client.ts 已透传)。
4. `App.tsx` 失败卡片:优先用 `errorCode`(app_id_required/app_id_invalid)展示 AppID 提示(保留正则兜底),`errorDetail` 有值时展示具体原因。
5. 测试:App.test.tsx / useSeeWxapkgUpload.test.ts 补充嗅探与 errorCode 展示用例。

## 六、测试与部署
1. 本地验证:`go test ./...`、beautify `node --test`、前端 `npm test`、`scripts/manual_validate.sh` 冒烟。
2. 构建镜像(backend/frontend)并推送阿里云 registry;更新 prod `.env` 不可变 tag;`docker compose pull && up -d`;健康检查。
3. 线上验证:用已授权 fixture 走 `scripts/compose_decompile_smoke.mjs` 完整"上传→反编译→下载";上传一个加密无 AppID 包确认 failureCause 落库且前端展示;观察新任务 `registry_parse_failed`/`missing_runtime` 是否消失。
4. 回滚预案:保留旧镜像 tag,异常时改回 .env tag 重拉即可。

## 风险与说明
- JS 解释器改动保持外科手术式,含 fixture 单测兜底;真实 4.x 样本的 opcode 覆盖超出本次范围(已有 render_failed 兜底不崩溃)。
- 判定修正会让"全 100 分"任务从 partial 变为 completed——这是产品语义修正,也是"业务流无阻"的目标行为。
- 部署动作(推送镜像、prod 更新)含在本次范围内;若 registry 凭据不可用会立即说明并暂停该步。