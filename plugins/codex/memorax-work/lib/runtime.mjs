import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';

const packageName = '@memorax/memorax-code';
const launcher = 'bin/memorax-cli';
const bin = launcher + '.mjs';
export const minCliVersion = '0.1.31';
export const cliHint = '未检测到支持轻量认证的 MemoraX CLI。需要 >= ' + minCliVersion +
  ' 的正式版、lightweightAuth=1 和完整的命令入口。请在本人终端安装兼容版本，保留已有配置。下例采用最低版本，使用新版时请同步替换两处版本号。\n' +
  'npm install --global --prefix "$HOME/.memorax-work/cli-lightweight-' + minCliVersion +
  '" --ignore-scripts @memorax/memorax-code@' + minCliVersion;
export const localTools = join(homedir(), '.memorax-work');
const localStem = 'cli-lightweight-';

// Stable npm releases only. Build metadata does not change precedence.
function stableVersion(value) {
  if (typeof value !== 'string' || value.length > 256) return;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value);
  if (!match) return;
  const parts = match.slice(1).map(Number);
  if (parts.every(Number.isSafeInteger)) return parts;
}

const minimum = stableVersion(minCliVersion);
function compare(a, b) {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

export function compatibleCli(pkg) {
  const parts = stableVersion(pkg?.version);
  return !!parts && compare(parts, minimum) >= 0 && pkg.memoraxCode?.lightweightAuth === 1
    && pkg.name === packageName && pkg.bin?.['memorax-cli'] === launcher && pkg.bin?.['memorax-code'] === 'bin/memorax-code';
}

// Keep dedicated installs ahead of global npm. Only inspect direct, versioned children.
function localInstalls() {
  const installs = [];
  try {
    const parent = lstatSync(localTools);
    if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o022)
        || realpathSync(localTools) !== localTools) return installs;
    for (const name of readdirSync(localTools)) {
      if (!name.startsWith(localStem)) continue;
      const version = name.slice(localStem.length);
      const parts = stableVersion(version);
      if (parts && compare(parts, minimum) >= 0) installs.push({ prefix: join(localTools, name), version, parts });
    }
  } catch { /* No readable private installation. */ }
  return installs.sort((a, b) => compare(b.parts, a.parts) || a.version.localeCompare(b.version));
}

export function fail(message, code) {
  console.error('MemoraX Work: ' + message);
  process.exit(code);
}

// Resolve the global npm install for Node or nvm. Do not execute commands from the project.
function* nvmPrefixes() {
  const versions = join(homedir(), '.nvm', 'versions', 'node');
  for (const dir of [process.env.NVM_BIN, ...(process.env.PATH || '').split(delimiter)]) {
    if (!dir || !isAbsolute(dir) || basename(dir) !== 'bin') continue;
    const prefix = dirname(dir);
    if (dirname(prefix) !== versions || !/^v\d+\.\d+\.\d+$/.test(basename(prefix))) continue;
    // Require the canonical nvm layout, not a directory supplied by a project.
    try {
      if (realpathSync(dir) === join(prefix, 'bin')) yield prefix;
    } catch { /* Ignore missing versions. */ }
  }
}

export function findEntry() {
  const win = process.platform === 'win32';
  const node = realpathSync(process.execPath);
  const nodeDir = dirname(node);
  const prefixes = new Set([win ? nodeDir : dirname(nodeDir)]);
  // Homebrew resolves the executable into the Cellar, npm installs under its prefix.
  if (process.platform === 'darwin') {
    for (const prefix of ['/opt/homebrew', '/usr/local']) {
      try {
        if (realpathSync(join(prefix, 'bin/node')) === node) prefixes.add(prefix);
      } catch { /* Absent Homebrew install. */ }
    }
  }
  const cwd = realpathSync('.');
  const globals = new Set([...prefixes, ...(win ? [] : nvmPrefixes())]);
  const candidates = win ? [] : localInstalls();
  for (const prefix of globals) candidates.push({ prefix });
  for (const { prefix, version: localVersion } of candidates) {
    if (!prefix || !isAbsolute(prefix)) continue;
    try {
      if (localVersion) {
        if (realpathSync(prefix) !== prefix) continue;
        const install = lstatSync(prefix);
        if (!install.isDirectory() || install.uid !== process.getuid() || (install.mode & 0o022)) continue;
      }
      const root = join(realpathSync(prefix), win ? 'node_modules' : 'lib/node_modules', packageName);
      const rel = relative(cwd, root);
      if (!localVersion && !isAbsolute(rel) && !rel.startsWith('..' + sep)) continue;
      const manifest = join(root, 'package.json');
      const entry = join(root, bin);
      if (![manifest, entry].every(p => realpathSync(p) === p && lstatSync(p).isFile())) continue;
      const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
      if (!compatibleCli(pkg) || (localVersion && pkg.version !== localVersion)) continue;
      const required = [launcher, 'bin/memorax-code', 'bin/memorax-code.mjs','lib/lightweight-account.mjs'].map(name => join(root, name));
      if (!required.every(p => realpathSync(p) === p && lstatSync(p).isFile())) continue;
      if (!localVersion && !prefixes.has(prefix)) {
        const link = join(prefix, 'bin', 'memorax-cli');
        if (!lstatSync(link).isSymbolicLink() || realpathSync(link) !== join(root, launcher)) continue;
      }
      return entry;
    } catch { /* Try the next prefix if this install is incomplete. */ }
  }
}

export function connectionHint(code) {
  if (['MEMORY_CONFIG_MISSING','LIGHTWEIGHT_ACCOUNT_UNAVAILABLE'].includes(code)) {
    return code + '。请在本机终端进入 MemoraX Work 插件目录并运行 node connect.mjs。不要把密钥发给助手。';
  }
  if (code === 'MEMORAX_HTTP_ERROR') {
    return code + '。请在本机终端进入插件目录运行 node connect.mjs --check，勿重复提交保存请求。';
  }
  return code + '. Check local configuration, permissions and workspace. Do not retry automatically.';
}

export function sessionArgs() {
  const id = process.env.CODEX_THREAD_ID;
  return id && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id) ? ['--session-id', id] : [];
}
