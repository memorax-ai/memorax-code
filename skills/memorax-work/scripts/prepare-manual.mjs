// Run once by hand before first setup. No network, credential access or lifecycle commands.
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { lstatSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';

function prepare() {
  const target = process.env.MEMORAX_CODE_HOME || join(homedir(), '.memorax-code');
  if (!isAbsolute(target)) throw new Error('Use an absolute MEMORAX_CODE_HOME.');
  const dir = resolve(target);
  if (process.env.MEMORAX_CODE_MEMORY_WRITEBACK_ENABLED ||
      process.env.MEMORAX_CODE_MEMORAX_WRITEBACK_ENABLED ||
      process.env.MEMORAX_CODE_MEMORY_CLI_ADD_ENABLED) {
    throw new Error('Review existing writeback and Add overrides before setup.');
  }
  mkdirSync(dir, {recursive:true,mode:0o700});
  const st = lstatSync(dir);
  if (!st.isDirectory() || (process.platform !== 'win32' && ((st.mode & 0o077) || st.uid !== process.getuid()))) {
    throw new Error('Use an owner-only directory. Existing permissions were not changed.');
  }
  if (readdirSync(dir).length) throw new Error('Existing configuration or state found. No changes made.');
  const clients = ['codex','claude','dsh','opencode','codebuddy','workbuddy','trae','cursor','qoder','antigravity','pi'];
  const body = [
    '[memory.writeback]', 'enabled = false', '',
    '[memory.cli]', 'add_enabled = true', '',
    '[clients]', ...clients.map(name => name + ' = false'), ''
  ].join('\n');
  writeFileSync(join(dir, 'config.toml'), body, {flag:'wx',mode:0o600});
  console.log('Manual-only settings created. No clients enabled. No account or service has been started.');
}
try { prepare(); }
catch (err) {
  console.error(err.code ? 'Cannot create the manual settings (' + err.code + ').' : err.message);
  process.exitCode = 1;
}
