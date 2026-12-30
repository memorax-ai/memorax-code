import { spawnSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { lstatSync, mkdtempSync, realpathSync, rmdirSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { cliHint, findEntry } from './runtime.mjs';
import { Notice } from './terminal.mjs';

export function installedRoot() {
  const entry = findEntry();
  if (entry) return dirname(dirname(entry));
}

export function targetHome() {
  const home = homedir();
  if (process.platform === 'win32' || !isAbsolute(home) || home === '/' || realpathSync(home) !== home) {
    throw new Notice('请在本人的 macOS 终端使用轻量账号向导。');
  }
  const root = join(home, '.memorax-code');
  if (process.env.MEMORAX_CODE_HOME && resolve(process.env.MEMORAX_CODE_HOME) !== root) {
    throw new Notice('检测到自定义账号目录。请先确认本机 MemoraX 主目录。');
  }
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0' ||
      ['API_KEY','ENDPOINT','USER_ID'].some(k => process.env['MEMORAX_CODE_MEMORAX_' + k]?.trim())) {
    throw new Notice('请先移除外部账号、服务地址覆盖或不安全的 TLS 设置。');
  }
  return join(root, 'lightweight');
}

// Check presence only. The official CLI owns all account data and validation.
export function hasProfile() {
  return !!lstatSync(join(targetHome(), 'config.toml'), { throwIfNoEntry: false });
}

function run(args, cwd) {
  const entry = findEntry();
  if (!entry) throw new Notice(cliHint);
  const result = spawnSync(process.execPath, [entry, '--lightweight', ...args, '--json'], {
    shell: false, cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 45000, maxBuffer: 2 * 1024 * 1024,
  });
  if (result.status === 0 && !result.error && !result.signal) {
    try { return JSON.parse(result.stdout); } catch { /* Never display private output. */ }
  }
  throw new Notice('轻量账号验证失败。请检查账号、目录权限和网络，需更换账号时使用 --replace。');
}

export function checkConnection({ remote = false } = {}) {
  if (!hasProfile()) throw new Notice('尚未配置独立轻量账号，请先在本机终端运行 node connect.mjs。');
  const data = run(['status', '--config-only'], process.cwd());
  if (!data?.ok || !data.searchEnabled || data.config?.baseUrl !== 'https://platform.memoraxai.com'
      || data.config?.writeback?.writebackEnabled !== false) {
    throw new Notice('无法确认轻量配置或自动写回状态，已停止。');
  }
  if (remote) {
    const cwd = mkdtempSync(join(tmpdir(), 'memorax-check-'));
    try {
      const reply = run(['search', '--query', 'MemoraX connection check', '--limit', '1', '--sources', 'dialogue'], cwd);
      if (reply?.ok !== true || reply.action !== 'memory.search') throw new Notice('只读连接验证未通过。');
    } finally { rmdirSync(cwd); }
  }
  return { addEnabled: data.addEnabled === true };
}
