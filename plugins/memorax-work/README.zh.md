# MemoraX Work

[English](./README.md)

在当前工作区保存项目决定，之后在相同工作区的新会话中查找。插件提供按需使用的技能，不含 Hook、后台采集、MCP 服务器或内置凭据。

## 准备与数据使用

请使用可信的本地项目、支持终端访问的客户端、Node.js 20 或更高版本和 MemoraX Code CLI。CLI 需要连接 MemoraX 服务，会以当前工作区身份发送选定的项目摘要、理由或查询。请移除敏感内容。参阅[隐私声明](https://www.memoraxai.com/privacypolicy/)。

在客户端环境运行 `memorax-cli --help`，优先复用现有 CLI。已连接时跳过初始化。仅在缺少 CLI 时执行 `npm install -g @memorax/memorax-code`。添加本插件时请勿降级共享 CLI。需要新建连接时，按照[官方指南](https://github.com/memorax-ai/memorax-code#quick-start)运行 `memorax-code setup`。

初始化可能发现和启用其他客户端集成及自动回写，请先查看[配置说明](https://github.com/memorax-ai/memorax-code/blob/main/docs/configuration.md)。已有账号请改用 `memorax-code setup --existing-account`。不要将 API Key 放进聊天、插件或项目文件。管理员可在隔离环境用 `memorax-code start --clients none` 运行已经配置的后端，不管理其他客户端。

## 安装

- Copilot CLI — 在仓库根目录执行 `copilot plugin install ./plugins/memorax-work`。如果已经进入 `plugins/`，执行 `copilot plugin install ./memorax-work`。也可使用包含 `plugin.json` 的目录绝对路径。用 `copilot plugin list` 核对后开启新会话。
- Kiro IDE — 打开 Powers，选择 Add Custom Power → Import power from a folder，选中包含 `plugin.json` 的目录并确认安装。公开发布后可使用相应的 GitHub 目录链接。

## 验证

1. 请求「用 MemoraX Work 保存账单导出采用 UTF-8 的决定，原因是兼容旧版导入器」。核对待执行的终端操作及回执。
2. 在同一项目开启新会话，请求「用 MemoraX Work 查询账单导出的编码及选择原因」。
3. 确认实际执行了检索。如果 CLI 缺失、命令被拦截或连接异常，先排查问题。可在本机用 `memorax-cli status` 诊断，请勿公开输出。

## 移除

直接在本机安装的 Copilot 插件可用 `copilot plugin uninstall memorax-work` 移除。Kiro 中选中已安装的 Power 后移除。共享 CLI、账号和已保存的记忆会保留。

[MemoraX Work](https://work.memoraxai.com/) · [源码与支持](https://github.com/memorax-ai/memorax-code/issues) · MIT
