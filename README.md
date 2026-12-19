README.md# dsh-wbimage

DeepSeek Harness (DSH) 插件：用 **WorkBuddy 积分**出图（纯 HTTP，走 miora 网关）。
从 `wbimage-bridge.cjs` MCP 桥接迁成的原生 cordis 插件（host-only，无独立 UI）。

## 功能

- 工具 `wbimage_text_to_image`：`prompt`（必填）、`size`（1024x1024 / 1024x1536 / 1536x1024）、`model`（可选）
- 模型（不传用默认 `hy-image-3.5-wb`）：`hy-image-3.5`、`hy-image-3.5-preview`、`minimax-image-h3`、`minimax-image-h3-highspeed`、`kling-image-v4`
- 出图结果落盘到 `outputDir`，返回本地绝对路径 `localPath`
- 凭证（WorkBuddy temp key）**自动续签**：24 小时有效，过期前 1 小时（或出图 401 时）自动重签

## 安装

在 profile 目录（如 `C:\Users\<你>\.dsh\profiles\desktop`）下：

```bash
dsh plugin --profile desktop add github:<你的用户名>/dsh-wbimage
```

或者用 DSH 的 plugin_manager / 设置里的插件市场从 GitHub 安装。

## 配置

插件配置项（`Config`）：

| 字段 | 默认 | 说明 |
|---|---|---|
| `tempKeyFile` | `~/.wbimage-tempkey` | WorkBuddy 临时 key 文件（`ck_...`），会在续签时自动写回 |
| `outputDir` | `~/wbimage-output` | 出图落盘目录 |
| `authFile` | `%USERPROFILE%\AppData\Local\CodeBuddyExtension\Data\Public\auth\workbuddy-desktop.info` | WorkBuddy 登录信息（加密 accessToken，用于续签） |
| `defaultModel` | 空 | 默认模型；空 = 服务端默认 `hy-image-3.5-wb` |

在 profile 的 `cordis.patch.yml` 里覆盖：

```yaml
- id: wbimage
  name: '@local/dsh-wbimage'
  config:
    tempKeyFile: 'D:\your\.wbimage-tempkey'
    outputDir: 'D:\your\generated-images\dsh'
    authFile: 'C:/Users/<你>/AppData/Local/CodeBuddyExtension/Data/Public/auth/workbuddy-desktop.info'
```

## 凭证与自动续签（Windows）

- out 图用 `Authorization: Bearer <clientTempToken>`；它是 WorkBuddy 的临时 API key（原本 15 分钟）。
- 自动续签实测：`POST https://copilot.tencent.com/v2/api-keys` 的 `expire_in_seconds` 可传 `86400`，签出 24h 的 key。
- 签发需要 WorkBuddy 登录态的明文 accessToken。磁盘上的 `workbuddy-desktop.info` 里是 AES-256-GCM 加密的 envelope；
  解密种子 `atRestSecretKey` 只在 WorkBuddy 的 Electron 私有 binding 里，所以用
  `ELECTRON_RUN_AS_NODE=1` 跑 `WorkBuddy-app.exe` 取种子 → sha256 → 解出 accessToken。
- 依赖 WorkBuddy 5.13.x 的实现（私有 binding 名 / AAD 格式 / envelope 结构）。WorkBuddy 升级改了这些，续签会失效；
  失效时会退回「需手动在 WorkBuddy 会话里调用 connect_cloud_service 签一个 tempKey 写入文件」的方式。

## 已知限制

- 仅 Windows（依赖 WorkBuddy 桌面端和它的 Electron 私有 binding）
- 只有文生图（没有图生图 / 视频）
- 出图消耗 WorkBuddy 账号积分
