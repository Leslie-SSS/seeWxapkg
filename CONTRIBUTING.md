# 参与贡献

Issue 和 Pull Request 都欢迎。较大的功能变化请先提交 [Feature Request](https://github.com/Leslie-SSS/seeWxapkg/issues/new?template=feature_request.md)；Bug 请使用 [Bug Report](https://github.com/Leslie-SSS/seeWxapkg/issues/new?template=bug_report.md)，并提供最小复现和已脱敏日志。不要提交无权分发的真实包；反编译逻辑和第三方代码变更必须补充测试、来源及许可证信息。

## 运行质量门禁

```bash
npm ci --prefix backend/internal/beautify
npm ci --prefix backend/internal/beautify/wxappUnpacker
npm test --prefix backend/internal/beautify

cd backend
go test -race ./...
go vet ./...
go run golang.org/x/vuln/cmd/govulncheck@v1.6.0 ./...
```

前端在 `frontend/` 下运行 `npm ci && npm test && npm run build && npm audit`。CI 还会构建镜像、执行 Compose 健康检查并验证生产配置；真实 `.wxapkg` 不会进入公开 CI。

## 授权样本验证

授权样本可使用：

```bash
WXAPKG_PATH='/absolute/path/to/__APP__.wxapkg'
./scripts/manual_validate.sh "$WXAPKG_PATH" http://127.0.0.1:9090 completed
```

脚本会安全提示输入 AppID（普通包可留空），默认使用权限为 `0700` 的临时目录并在结束时删除。最后一个参数可改为 `partial`；省略时不限定这两种状态，但质量门禁仍须全部通过，`failed` 始终验收失败。
