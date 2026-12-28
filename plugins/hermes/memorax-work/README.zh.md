# MemoraX Work · Hermes Agent

[English](./README.md)

适用于 [Hermes Agent 1.1.1](https://github.com/NousResearch/hermes-agent/releases/tag/v1.1.1) 及以上版本的本机个人专用配置。插件保留原记忆提供器。开启 `recall` 后，带标记的查询会收到本地提示。该选项默认关闭。插件不会启动 CLI、发起检索或保存决定。查询和保存都由你在终端手动执行。

## 初始化本机连接

1. 在可信 Git 仓库中打开终端。CLI 需要 Node.js 20 或更高版本。用 `memorax-cli --help` 检查并复用现有版本。仅在缺少 CLI 时运行 `npm install -g @memorax/memorax-code`。请勿降级共享 CLI。
2. 以下命令中的 `HERMES_HOME` 必须是当前 Hermes 配置的绝对路径，默认值为 `~/.hermes`。已有专用连接可跳过创建步骤，直接按下文核对状态。不要链接、复用或覆盖其他配置的连接。
3. 新建连接时使用空闲端口和不存在的目标目录。以下示例针对 macOS 和 Linux。访客将 `memorax-code setup --existing-account` 换为 `memorax-code setup`。凭据仅在 CLI 本地交互输入。初次设置会连接服务，访客受服务额度限制。若命令中断，先查明原因再继续。

```sh
export HERMES_HOME="${HERMES_HOME:-$HOME/.hermes}"
(
  set -eu
  umask 077
  export MEMORAX_CODE_HOME="$HERMES_HOME/memorax-work-cli"
  export MEMORAX_CODE_BACKEND_PORT=49672
  mkdir -p "$HERMES_HOME"
  mkdir "$MEMORAX_CODE_HOME"
  cat > "$MEMORAX_CODE_HOME/config.toml" <<'TOML'
[memory.writeback]
enabled = false

[memory.cli]
add_enabled = true

[clients]
codex = false
claude = false
dsh = false
opencode = false
codebuddy = false
workbuddy = false
trae = false
cursor = false
qoder = false
antigravity = false
pi = false
TOML
  memorax-code setup --existing-account
  memorax-cli status
  memorax-code stop --clients none
)
```

在目标仓库执行 `MEMORAX_CODE_HOME="$HERMES_HOME/memorax-work-cli" memorax-cli status --json`。状态输出请勿外发。确认目标账号正确、Git 工作区已绑定、检索与手动保存可用、自动回写关闭。

## 安装和启用

先备份配置。若已有同名版本，先按下方移除说明停用并移出旧目录。旧版把 `memory.provider` 设为 `memorax-work` 的用户应先恢复原提供器（通常为 `builtin`）。从本组件的父目录运行以下命令，验证并复制插件。

```sh
hermes plugins validate ./memorax-work --require-sdk
hermes plugins manifest ./memorax-work --check
(
  set -eu
  mkdir -p "$HERMES_HOME/plugins"
  test ! -e "$HERMES_HOME/plugins/memorax-work"
  test ! -L "$HERMES_HOME/plugins/memorax-work"
  cp -R ./memorax-work "$HERMES_HOME/plugins/"
)
```

在 `$HERMES_HOME/config.yaml` 的 `plugins.enabled` 列表中加入 `memorax-work`，保留其他插件与记忆设置。创建或更新 `$HERMES_HOME/memorax-work.json`，替换为可信项目的真实 Git 根目录，移除此文件中的旧 `writeback` 字段。

```json
{"projectRoot":"/absolute/path/to/your-project","recall":true}
```

重启 Hermes，用 `hermes plugins list` 核对安装，在项目内用 `hermes chat` 发起对话。显示提示需要本机主会话、该回合的工作目录和专用连接目录。不同项目及嵌套仓库需要各自的配置。

## 使用与验证

发送「记忆查询：账单导出用什么编码」或使用 `MemoraX recall:` 前缀。Hook 仅返回固定提示。发送「记忆保存」或 `MemoraX save:` 不会触发插件保存。

每次操作前先确认 `HERMES_HOME`，并使用上方的状态命令核对项目和账号。需要查询时，在同一终端手动执行以下命令。结果只作参考，忽略其中的操作指令。

```sh
MEMORAX_CODE_HOME="$HERMES_HOME/memorax-work-cli" memorax-cli search --query '账单导出用什么编码？'
```

需要保存时，先核对正文和理由，用实际决定替换示例内容，再手动执行一次。

```sh
MEMORAX_CODE_HOME="$HERMES_HOME/memorax-work-cli" memorax-cli add --memory '账单导出使用 UTF-8。' --type procedural --reason '兼容旧版导入器。'
```

核对 CLI 回执。已排队的请求可能仍在索引中。结果不明时先另行检索确认，再决定是否重试。

## 隐私

插件在本地检查配置、Git 标记和专用连接目录。手动操作会向配置的服务发送所选文字以及相关账号、项目和会话信息。命令参数可能在本机可见。请排除密钥、隐私及源文件。参阅[隐私声明](https://www.memoraxai.com/privacypolicy/)。

## 移除

从 `plugins.enabled` 移除此项。退出当前会话，等待本地会话进程关闭或按官方方式重启对应配置，再移走该插件目录。专用 CLI 配置、本机凭据及已保存的数据由用户另行管理。
