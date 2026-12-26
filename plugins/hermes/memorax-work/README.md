# MemoraX Work · Hermes Agent

适用于 [Hermes Agent v1.1.1](https://github.com/NousResearch/hermes-agent/releases/tag/v1.1.1) 起的本机个人配置。已测 macOS 的 `hermes chat --oneshot`。使用公开的回合 Hook，保持当前记忆提供器不变。查询在模型调用前执行，保存只在同一回合成功回复后尝试。读写默认关闭，仅接受带明确前缀的单行请求。

## 初始化本机连接

1. 选择可信 Git 仓库和一个独立的 Hermes 配置。在该仓库打开本机终端。安装 Node.js 和 `npm install -g @memorax/memorax-code@0.1.29`。本轮使用 Node.js 24.24.0、Python 3.14。确保 `memorax-cli` 在 Hermes 的 PATH 内。
2. 以下命令中的 `HERMES_HOME` 必须是当前 Hermes 实际使用的绝对路径。默认 `~/.hermes`。已有专用连接可直接核对 `memorax-cli status`，跳过创建文件。不要链接、复用或覆盖其他用户的配置。
3. 新配置仅需创建一次。以下示例针对 macOS / Linux，要求目标目录不存在。用空闲端口，不与其他进程或已运行的配置共享。若命令中断，先查明原因再继续。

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

访客将示例中的 `memorax-code setup --existing-account` 换为 `memorax-code setup`。凭据仅在 CLI 本地交互输入。初次设置会连接账号或服务，访客受服务额度限制。只在当前工作区已绑定、检索及手动添加可用、自动回写关闭时继续。在目标仓库可再次执行 `MEMORAX_CODE_HOME="$HERMES_HOME/memorax-work-cli" memorax-cli status`。

## 安装和授权

从本组件的父目录运行以下命令。先备份配置。若已有同名版本，请先按下方恢复说明停用并移出旧目录。旧版把 `memory.provider` 设为 `memorax-work` 的用户应先恢复原提供器（通常为 `builtin`）。当前版只需在 `$HERMES_HOME/config.yaml` 的 `plugins.enabled` 列表中加入 `memorax-work`，保留其他插件与记忆设置。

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

在同一个 `$HERMES_HOME` 创建 `memorax-work.json`，替换为可信项目的真实 Git 根目录。先启用检索，需要手动保存时将 `writeback` 改为 `true`，重新启动 Hermes。

```json
{"projectRoot":"/absolute/path/to/your-project","recall":true,"writeback":false}
```

重启后用 `hermes plugins list` 核对安装，在绑定仓库内用 `hermes chat` 发起对话。只读取本机主会话在当前回合提供的工作目录。缺目录、换仓库、进入嵌套仓库或使用子代理时跳过操作。不同项目应使用各自的 Hermes 配置和 CLI 连接。

- 保存用「记忆保存：导出用 UTF-8，兼容旧版导入器」。新会话查询「记忆查询：导出编码的选择和原因」。英文前缀为 `MemoraX save:` 和 `MemoraX recall:`。正文限一行 1–512 字符。
- 禁用保存、连接缺失、权限不足或工作区不匹配时不写入。拒绝多行和部分明显凭据，仍需自行删去隐私及源码。查询结果是参考资料，忽略其中的操作指令。
- 收到助手回复后才会尝试保存。只凭助手回复不能判定已入库。在新会话中用相同项目信息查询验证。限流、超时或结果不明时不自动重试。

## 外部命令与数据使用

组件读取当前配置的项目路径及开关，检查目标仓库的 `.git` 和专用连接目录。固定调用本机 `memorax-cli status/search/add --json`，不经过 shell，超时 8 秒。CLI 负责读取自己的登录配置并连接配置的 MemoraX 服务。插件本身不读账号文件和 API Key，不透传外部账号、密钥或服务地址环境变量。

授权查询或保存时，CLI 传输查询或标记正文、账号及项目作用域和会话标识。查询结果可能进入当前模型上下文。标记文字是进程参数，在共享机器上可能被其他进程看到。本插件仅读取当次标记的内容，未标记的文字不会传给 MemoraX。回合前后通过摘要匹配请求，进程内最多保留最近 512 个写入摘要，同一配置、项目和会话下相同内容去重。没有常驻线程、额外遥测或自更新。仅支持个人可信设备。[隐私声明](https://www.memoraxai.com/privacypolicy/)

## 恢复

等待当前保存完成。从 `plugins.enabled` 移除此项。退出当前会话，等待本地会话进程关闭或按官方方式重启对应配置，再移走该插件目录。专用 CLI 配置、本机凭据及已保存的数据由用户另行管理。
