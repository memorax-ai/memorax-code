# MemoraX Work for Codex

[English](./README.md) · 简体中文

MemoraX Work 提供查找和保存项目约定两项技能。Codex 当前使用的模型根据任务选择技能，可能不会每次都触发。你也可以手动调用。无需为插件指定另一个模型。

## 安装

在 macOS 上使用支持 `codex plugin` 的本地 Codex 和 Node.js 20+。如果已启用完整版 Codex 适配器，请在独立的 Codex 环境中使用此插件，以免重复处理同一请求。保留仓库目录，在仓库根目录执行以下命令。

```sh
codex plugin marketplace add "$PWD"
codex plugin add memorax-work@memorax-plugins
```

## 连接账号

需要本地执行环境、Node.js 20+、MemoraX 账号和正式版 `@memorax/memorax-code`。CLI 版本须 `>=0.1.31`，包内的 `memoraxCode.lightweightAuth` 必须为数字 1，并保留轻量认证模块和两个命令入口。跳过预发布版、协议不匹配或文件不完整的安装。

插件优先在 `~/.memorax-work/cli-lightweight-<版本>/` 中选取最高的兼容版本，目录名必须与包版本一致。若没有合适的独立安装，再检查当前 Node 的全局安装和 nvm 环境。不会覆盖旧 CLI 或自动切换到完整版。

插件不包含 CLI。已有兼容版本可直接连接，无需降级。仅在缺少兼容版本时，请在自己的 macOS 终端安装到独立目录。以下命令以最低版本为例。

```sh
npm install --global --prefix "$HOME/.memorax-work/cli-lightweight-0.1.31" --ignore-scripts @memorax/memorax-code@0.1.31
```

使用更高的兼容版本时，将目录名和包名中的版本号一起替换为目标版本。若 npm 找不到指定版本，请选择已发布的兼容正式版。没有可用版本时请停止。不要覆盖已有目录。

安装完成后，在本机询问“帮我连接 MemoraX 账号”，复制助手给出的带插件绝对路径的命令到本人终端运行。也可以进入插件根目录执行 `node connect.mjs`。确认后，官方 CLI 会通过 `setup --lightweight` 进行独立身份验证和一次只读查询。验证成功后，CLI 将明文凭据保存在个人文件 `~/.memorax-code/lightweight/config.toml` 中。只在官方 CLI 内登录，勿在聊天、命令行参数或截图中分享凭据。

插件不读取密钥。轻量认证不启用完整版 Hooks、共享 Hook 运行时、常驻后台服务或自动写回，已运行的其他安装不受影响。用 `node connect.mjs --check` 只读验证，用 `node connect.mjs --replace` 更换轻量账号。连接验证通过后可按需检索或明确保存。

## 验证

在插件根目录执行 `node skills/recall-project-memory/scripts/recall.mjs --version`，确认选中的 CLI 版本。使用 `node connect.mjs --check` 进行只读连接检查。认证失败时插件会停止，不会换用普通账号。

- 明确要求保存一条非敏感约定，例如“请把这个测试项目每次交付都要双人复核的决定保存到 MemoraX。我同意发送这一条，只保存一次。” 受理后可能需要等候索引。
- 在同一个项目根目录新建会话，再问“上次定的交付复核要求是什么？” 不附原编号或原对话。手动入口为 `$memorax-work:recall-project-memory` 和 `$memorax-work:save-project-memory`。
- 查询会发送简短主题和待查字段，保存会发送所选的一条约定。服务可能接收账号、项目和会话标识。相同名称的非 Git 目录有可能共用范围。请只使用已授权的数据。
- 检索使用 `dialogue` 来源，保存提交一条 `work` 记录。双技能插件本身未注册生命周期 Hooks，也不会自动上传完整对话。保存状态不明时不要重复提交。

## 移除

确认没有其他插件使用此市场后，再执行第二条命令。

```sh
codex plugin remove memorax-work@memorax-plugins
codex plugin marketplace remove memorax-plugins
```

移除插件会保留 CLI、轻量账号和云端记录。请勿删除整个 `~/.memorax-code` 目录。

## 数据与支持

当提问依赖项目历史且外发权限明确时，即使未提及 MemoraX，技能也可能向云端发送最少的检索词。保存需要用户明确要求。账号入口不收集或处理 API Key，认证由官方 CLI 在用户自己的终端完成。连接检查不会发送项目文件或完整对话。请只使用你有权处理的数据。

[产品网站](https://work.memoraxai.com/) · [支持](https://www.memoraxai.com/aboutus/) · [隐私政策](https://www.memoraxai.com/privacypolicy/) · [服务条款](https://www.memoraxai.com/termsofservice/)

MIT license.
