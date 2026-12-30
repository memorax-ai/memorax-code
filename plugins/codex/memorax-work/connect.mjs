import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { cliHint } from './lib/runtime.mjs';
import { assertInteractive, consent, Notice, report } from './lib/terminal.mjs';
import { accountEnv, checkConnection, hasProfile, installedRoot } from './lib/account.mjs';

const usage = [
  'node connect.mjs            首次配置独立轻量账号，已有连接仅做只读验证',
  'node connect.mjs --check    只读验证已配置的轻量账号',
  'node connect.mjs --replace  验证成功后更换轻量账号',
  '请只在官方 CLI 的终端提示下输入用户名和 API Key。',
].join('\n');

async function start() {
  const args = process.argv.slice(2);
  if (args.length === 1 && ['-h','--help'].includes(args[0])) return console.error(usage);
  if (args.length > 1 || (args.length && !['--check','--replace'].includes(args[0]))) throw new Notice(usage);
  assertInteractive();
  const env = accountEnv();
  const root = installedRoot();
  if (!root) throw new Notice(cliHint);
  const replace = args[0] === '--replace';
  const setup = replace || (args.length === 0 && !hasProfile());
  if (setup) {
    if (replace) await consent('仅更换轻量账号，验证通过后生效。继续吗？', 'REPLACE');
    else await consent('由官方 CLI 在本机配置独立轻量账号并执行一次只读验证吗？');
    const result = spawnSync(process.execPath, [join(root, 'bin/memorax-code.mjs'), 'setup', '--lightweight',
      ...(replace ? ['--replace'] : [])], { env, stdio: 'inherit', shell: false });
    if (result.error || result.signal || result.status !== 0) throw new Notice('轻量账号设置未完成，未调用完整版设置。');
  }
  const { addEnabled } = checkConnection({ remote: !setup });
  console.error('轻量账号已验证。自动写回已关闭。' + (addEnabled ? '可按需检索和保存。' : '本机设置已禁止手动保存。'));
}
start().catch(report);
