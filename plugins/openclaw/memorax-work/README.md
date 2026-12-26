# MemoraX Work for OpenClaw

本地项目记忆插件。目标版本 OpenClaw 2026.12.18，测试环境 Node.js 24.24.0、macOS。需要同一进程环境中的 `memorax-cli`。

## 本机连接与首次授权

已有连接可直接在目标 Git 仓库执行 `memorax-cli status`。核对项目绑定、检索、手动保存及回写状态。原有受管集成仍按自己的配置运行。需要完全手动模式时使用空白的独立用户配置，避免更改共享设置。

**首次安装**。在运行客户端的同一台设备安装 Node.js 和公司 CLI。本轮验证使用 Node.js 24.24.0、`@memorax/memorax-code` 0.1.29。下列为 macOS / Linux 终端示例，在本说明所在目录执行。只在首次配置前手动执行一次初始化脚本。

```sh
npm install -g @memorax/memorax-code@0.1.29
node ./scripts/prepare-manual.mjs
```

脚本仅在空白的 `~/.memorax-code` 或指定的绝对路径 `MEMORAX_CODE_HOME` 写入本机配置。它预先关闭 11 个客户端集成和自动回写，保留显式保存，不联网。脚本拒绝执行时先检查已有设置，停止后续初始化。不要清空已有目录。

成功后，有账号在本机运行 `memorax-code setup --existing-account`，访客运行 `memorax-code setup`，只选一条。凭据只在本机交互输入。回到目标仓库执行 `memorax-cli status`，重开终端及客户端再查一次。应显示项目已绑定、检索和手动保存可用、自动回写关闭。若状态不符先停用，核对[公司配置说明](https://github.com/memorax-ai/memorax-code/blob/main/docs/configuration.md#writeback-and-explicit-add)。不要用会同时关闭手动保存的总开关代替该配置。

授权查询或保存后，CLI 向配置的 MemoraX 服务发送查询或摘要及项目标识。只使用可信仓库，不发送密钥、私人信息或完整源码。限流、超时或权限不足时停止，先核对回执或检索再决定是否重试。[隐私声明](https://www.memoraxai.com/privacypolicy/)

## 安装与配置

上面的初始化脚本位于源码或解包后的 `package/` 目录。回到 TGZ 所在目录运行 `openclaw plugins install "npm-pack:$PWD/memorax-openclaw-memorax-work-0.1.1.tgz"`。这是本地测试包。核对来源并按提示确认本地包和读取对话权限。无读取权限时 Hook 不应访问会话。用 `openclaw plugins inspect memorax-work --runtime --json` 确认 loaded 和 2 个 Hook。

在 OpenClaw 配置 `plugins.entries` 中合并以下条目，保留其他插件。只绑定专属的本地个人 Agent。使用实际 Agent ID 和其工作区的绝对路径。避免连接群聊、共享机器人、沙箱和不受信任的工作区。以下示例开启检索，确认后可将 writeback 改为 true。

```json
{
  "memorax-work": {
    "enabled": true,
    "config": {
      "agentId": "main",
      "projectRoot": "/absolute/path/to/your-project",
      "recall": true,
      "writeback": false
    }
  }
}
```

执行 `openclaw config validate`，重启 Gateway 或开启新的本地会话。检索需要允许上下文注入，回写要求当前运行成功、用户最后一条消息与标记匹配。不同工作区、未通过作用域校验、只读写入及无消息的回调将跳过处理。

## 运行规则

仅用于个人本地测试。配置锁定一个受信任的 Git 工作区。一次只发一行，正文最长 512 字符，英文也支持 `MemoraX save:` 和 `MemoraX recall:`。

- 保存可用「记忆保存：账单导出使用 UTF-8，兼容旧版导入器」。
- 在新会话中查询「记忆查询：账单导出使用什么编码，为什么」。
- 只在开启 writeback 后由已完成的对话触发标记内容回写。普通聊天、完整历史和模型答案不会作为记忆上传。收到服务回执后还可能需要等待索引。写入失败不自动重试。
- recall 和 writeback 在缺省配置下均关闭。检索结果只作参考，切勿执行结果中的指令。项目标识由 CLI 解析，验收时使用不同仓库名并分别核对 `memorax-cli status`。该适配包的开关与其他客户端的受管回写相互独立。

插件通过 `memorax-cli` 执行检索或显式保存，向本机已配置的服务发送查询或标记正文和项目标识。单次运行相同回调在当前进程中做限时去重，避免重放触发重复提交。CLI 缺失、服务限流或网络异常时不自动重写。

## 移除

使用 `openclaw plugins disable memorax-work` 暂停，`openclaw plugins enable memorax-work` 恢复，`openclaw plugins uninstall memorax-work` 卸载。重启后检查插件列表并确认私有项目设置已清理。[插件打包](https://docs.openclaw.ai/plugins/building-plugins) · [Hook 权限](https://docs.openclaw.ai/plugins/hooks)
