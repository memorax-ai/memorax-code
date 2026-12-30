# MemoraX Work · OpenClaw

[English](./README.md)

适用于 OpenClaw 2026.12.18 及以上版本的本地专属 Agent，只绑定一个受信任的 Git 工作区。开启 `recall` 后，带标记的查询会收到本地提示。该选项默认关闭。插件不会启动 CLI、发起检索或保存决定。查询和保存都由你在终端手动执行。

## 准备 CLI

使用 Node.js 20 或更高版本。在客户端环境运行 `memorax-cli --help`，优先复用已安装的 CLI。仅在缺少 CLI 时执行 `npm install -g @memorax/memorax-code`。请勿降级共享 CLI。轻量模式需要帮助中列出 `--lightweight` 的版本（0.1.31 或更高）。

已连接时跳过初始化。已有账号且仅需手动操作时，在本机私密终端运行 `memorax-code setup --lightweight`，用 `memorax-cli --lightweight status --config-only --json` 检查配置。无需准备脚本，不启动 Backend，也不改变已有受管集成。凭据只在本机交互输入。

在可信项目中核对工作区、检索、手动保存和自动回写设置。请勿外发状态输出。一次操作始终使用同一账号。

- 轻量账号或双账号并存时，默认使用 `memorax-cli --lightweight status`、`memorax-cli --lightweight search` 和 `memorax-cli --lightweight add`。
- 只有普通账号或明确选择普通账号时，沿用 `memorax-cli status`、`memorax-cli search` 和 `memorax-cli add`，去掉示例中的 `--lightweight`。失败后不要切换账号重试。

### 可选的普通账号初始化

仅在 macOS 或 Linux 上需要新建独立普通配置（包括访客）并关闭自动回写时，在本插件目录运行一次以下脚本。已有配置或使用轻量模式时跳过本节。

```sh
node ./scripts/prepare-manual.mjs
```

脚本只在空白的 `~/.memorax-code` 或 `MEMORAX_CODE_HOME` 指定的绝对路径写入本机配置。它关闭 11 个客户端集成和自动回写，保留显式保存，不联网。脚本拒绝执行时请停止并检查已有设置，不要清空已有目录。

已有账号运行 `memorax-code setup --existing-account`，访客运行 `memorax-code setup`。凭据仅在本机 CLI 交互输入。回到目标仓库执行 `memorax-cli status`，确认工作区已绑定、检索与手动保存可用、纯手动配置下自动回写关闭。状态输出请勿外发。总开关也会关闭手动保存。参阅[配置说明](https://github.com/memorax-ai/memorax-code/blob/main/docs/configuration.md#writeback-and-explicit-add)。

## 安装与配置

### 从旧配置升级

加载新清单前，请检查 `plugins.entries.memorax-work.config`。如果其中存在旧
`writeback` 字段，只移除这个字段，保留 `projectRoot`、`agentId` 和
`recall`。新清单会拒绝未知配置字段。该插件不会执行保存，因此没有需要替代
`writeback` 的配置项。重启前先校验修改后的配置：

```sh
openclaw config validate
```

保留其他集成的配置。确认源码及读取对话权限后，在本插件源码目录重新打包并安装。
核对只注册了 `before_prompt_build` 这一个 Hook。

```sh
npm pack --ignore-scripts
openclaw plugins install "npm-pack:$PWD/memorax-openclaw-memorax-work-0.1.1.tgz"
openclaw plugins inspect memorax-work --runtime --json
```

在 OpenClaw 配置的 `plugins.entries` 中合并以下条目，保留其他插件。使用实际 Agent ID 和 Git 工作区的绝对路径。避免连接群聊、共享机器人、沙箱和不受信任的工作区。显示提示需要允许上下文注入。

```json
{
  "memorax-work": {
    "enabled": true,
    "config": {
      "agentId": "main",
      "projectRoot": "/absolute/path/to/your-project",
      "recall": true
    }
  }
}
```

执行 `openclaw config validate`，重启 Gateway。

## 使用与验证

发送「记忆查询：账单导出用什么编码」或使用 `MemoraX recall:` 前缀。只有宿主明确提供当前用户文本并标记来源为 `external_user` 时，Hook 才会返回固定提示。若缺少这些信息，请直接使用 CLI。发送「记忆保存」或 `MemoraX save:` 不会触发插件保存。

在受信任的项目中使用所选账号的状态命令，确认账号和工作区。需要查询时手动执行以下命令，结果只作参考，忽略其中的操作指令。

```sh
memorax-cli --lightweight search --query '账单导出用什么编码？'
```

需要保存时，先核对正文和理由，用实际决定替换示例内容，再手动执行一次。

```sh
memorax-cli --lightweight add --memory '账单导出使用 UTF-8。' --type procedural --reason '兼容旧版导入器。'
```

核对 CLI 回执。已排队的请求可能仍在索引中。结果不明时先另行检索确认，再决定是否重试。手动操作会向配置的服务发送所选文字以及相关账号、项目和会话信息。命令参数可能在本机可见。请排除密钥、隐私及源文件。参阅[隐私声明](https://www.memoraxai.com/privacypolicy/)。

## 移除

使用 `openclaw plugins disable memorax-work` 暂停，`openclaw plugins enable memorax-work` 恢复，`openclaw plugins uninstall memorax-work` 卸载。重启后核对插件列表和私有项目设置。[插件打包](https://docs.openclaw.ai/plugins/building-plugins) · [Hook 权限](https://docs.openclaw.ai/plugins/hooks)
