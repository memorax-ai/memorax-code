import { spawnSync } from 'node:child_process';
import { cliHint, findEntry, fail, connectionHint, sessionArgs } from '../../../lib/runtime.mjs';

if (Number(process.versions.node.split('.')[0]) < 20) fail('Node.js 20+ required.', 1);
const [flag, raw, ...extra] = process.argv.slice(2);
const value = raw?.trim();
const version = flag === '--version' && raw === undefined;
if (!version) {
  if (flag !== '--memory' || !value || extra.length || value.startsWith('-')
    || value.length > 2000 || /[\x00-\x1f\x7f]/u.test(raw)) fail('Expected --memory and one short, single-line value.', 2);
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:api[_-]?key|password|authorization|access[_-]?token)\s*[:=]|\bBearer\s+\S+|\bsk[-_][A-Za-z0-9_-]{18,}/i.test(value)) {
    fail('Remove credentials before using this skill.', 2);
  }
}
const entry = findEntry();
if (!entry) fail(cliHint, 127);
const args = version ? ['--version'] : ['--lightweight', 'add', ...sessionArgs(), flag, value, '--content-type', 'work', '--type', 'semantic', '--reason', '用户明确要求保存这条项目约定。', '--json'];
const result = spawnSync(process.execPath, [entry, ...args], {
  shell: false, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  timeout: 45000, maxBuffer: 2 * 1024 * 1024,
});
if (result.error || result.signal) fail('Memory operation interrupted. Outcome unknown. Do not retry automatically.', 1);
if (version) {
  if (result.status !== 0) fail('CLI version check failed.', 1);
  console.log(result.stdout.trim());
} else {
  let data;
  try { data = JSON.parse(result.stdout); } catch { fail('Unexpected CLI response. Outcome unknown.', 1); }
  if (result.status !== 0 || data?.ok !== true || data.action !== 'memory.add') {
    const code = /^[A-Z][A-Z0-9_]{2,80}$/.test(data?.errorCode ?? '') ? data.errorCode : 'CLI_FAILURE';
    fail(connectionHint(code), 1);
  }
  const notices = {};
  for (const key of ['quotaNotice', 'userNotice']) {
    if (typeof data[key] === 'string' && data[key]) notices[key] = data[key];
  }
  if (data.receipt?.accepted !== true) fail('Acceptance unconfirmed. Do not retry automatically.', 1);
  console.log(JSON.stringify({ ok: true, receipt: { accepted: true }, ...notices }));
}
