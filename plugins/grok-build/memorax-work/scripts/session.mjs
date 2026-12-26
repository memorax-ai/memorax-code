// Host is selected by a packaged command, not by CURSOR_* (also set by Grok Build).
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

function hasManagedSessionStart() {
  if (process.argv[2] !== 'cursor' || process.env.GROK_PLUGIN_ROOT || process.env.GROK_HOOK_EVENT) return false;
  try {
    const base = resolve(process.env.MEMORAX_CODE_HOME || join(homedir(), '.memorax-code'), 'adapters', 'cursor');
    const cursor = resolve(process.env.CURSOR_HOME || join(homedir(), '.cursor'));
    const state = JSON.parse(readFileSync(join(base, 'state.json'), 'utf8'));
    if (state.enabled !== true || state.installPending || state.runtime !== 'cursor' ||
        state.integration !== 'hooks' || state.hooksPath !== join(cursor, 'hooks.json') ||
        !/^[0-9a-f]{64}$/.test(state.runtimeDigest)) return false;
    const runtime = join(base, 'runtime', 'generations', state.runtimeDigest, 'hooks', 'runtime-hook.mjs');
    if (state.runtimePath !== runtime || !statSync(runtime).isFile()) return false;
    const { hooks } = JSON.parse(readFileSync(join(cursor, 'hooks.json'), 'utf8'));
    return Array.isArray(hooks?.sessionStart) && hooks.sessionStart.some(
      hook => hook.type === 'command' && typeof hook.command === 'string' &&
              hook.command === state.hookCommand && hook.command.includes('--memorax-code-cursor-hook-v1')
    );
  } catch {
    return false;
  }
}

const note = 'For explicit project memory requests use the memorax-work Skill. Ask before sending project facts to MemoraX. Never automatically save a session.';
const result = process.argv[2] === 'grok-terminal'
  ? { systemMessage: note }
  : hasManagedSessionStart() ? {} : { additional_context: note };
process.stdout.write(JSON.stringify(result) + '\n');
