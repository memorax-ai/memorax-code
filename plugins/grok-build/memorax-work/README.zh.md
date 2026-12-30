# MemoraX Work · Grok Build · Agents 窗口

[English](./README.md)

仅处理用户明确提出的保存或查询。启动提示不读取聊天记录，不上传内容。首次访问前应确认用户要发送的文字和当前项目。终端执行权限由客户端管理。

## 本地安装与移除

面向 Agents 窗口。将解压后的 `memorax-work` 整个文件夹放到 `~/.cursor/plugins/local/`，保留 `.cursor-plugin/plugin.json`。客户端启用本地插件导入后重启或执行 `Developer: Reload Window`，在 Customize 核对技能、助理和启动 Hook。移走本插件目录并重载即可卸载。此入口使用 `sessionStart` 和 `additional_context`，不读取 Cursor 受管状态。

Grok Build 窗口和 Cursor 使用同一个本地插件搜索路径。两者都要试装时采用独立用户配置，一套配置只放一个同名目录。不要将两个 ZIP 解压覆盖到同一路径。

同一环境只装一个 Grok 变体。独立终端的 Hook 结构不同，需要单独的终端版本。[导入方式](https://docs.grok.com/build/agents-window/plugins) · [窗口 Hook](https://docs.grok.com/build/agents-window/hooks)

## 本机连接与首次授权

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

脚本仅在空白的 `~/.memorax-code` 或指定的绝对路径 `MEMORAX_CODE_HOME` 写入本机配置。它预先关闭 11 个客户端集成和自动回写，保留显式保存，不联网。脚本拒绝执行时先检查已有设置，停止后续初始化。不要清空已有目录。

成功后，有账号在本机运行 `memorax-code setup --existing-account`，访客运行 `memorax-code setup`，只选一条。凭据只在本机交互输入。回到目标仓库执行 `memorax-cli status`，重开终端及客户端再查一次。应显示项目已绑定、检索和手动保存可用、自动回写关闭。若状态不符先停用，核对[公司配置说明](https://github.com/memorax-ai/memorax-code/blob/main/docs/configuration.md#writeback-and-explicit-add)。不要用会同时关闭手动保存的总开关代替该配置。

授权查询或保存后，CLI 向配置的 MemoraX 服务发送查询或摘要及项目标识。只使用可信仓库，不发送密钥、私人信息或完整源码。限流、超时或权限不足时停止，先核对回执或检索再决定是否重试。[隐私声明](https://www.memoraxai.com/privacypolicy/)

## 使用与复查

1. 在测试项目 A 明确说「用 MemoraX Work 保存导出使用 UTF-8 的决定，原因是兼容旧版导入器」。确认要发送的摘要，核对服务回执。排队中的请求只说明已受理。
2. 在同一项目的新会话中说「用 MemoraX Work 查一下导出格式和原因」。在仓库名称不同的项目 B 重复查询，核对两个项目的工作区身份，B 不应返回 A 的决定。
3. 禁用或卸载当前渠道后，确认相应组件不再加载。保留其他集成、共享 CLI 和已保存的记忆。
