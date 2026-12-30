import { createInterface } from 'node:readline';

export class Notice extends Error {}

export function assertInteractive() {
  if (Number(process.versions.node.split('.')[0]) < 20) throw new Notice('请使用 Node.js 20 或更高版本。');
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    throw new Notice('请在自己的交互式终端运行向导，不接受管道输入。不要把 API Key 发到对话中。');
  }
}

// Only consent is collected here. The official CLI owns account prompts.
export function prompt(question) {
  assertInteractive();
  return new Promise((resolve, reject) => {
    const terminal = createInterface({
      input: process.stdin, output: process.stderr,
      terminal: true, historySize: 0, escapeCodeTimeout: 50,
    });
    let answered = false;
    const stop = () => terminal.close();
    terminal.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    terminal.once('close', () => {
      process.removeListener('SIGTERM', stop);
      if (!answered) process.stderr.write('\n');
      if (!answered) reject(new Notice('已取消。'));
    });
    terminal.question(question, (value) => {
      answered = true;
      terminal.close();
      resolve(value.trim());
    });
  });
}

export async function consent(question, word = 'y') {
  const reply = await prompt(question + '  输入 ' + word + ' 确认，直接回车取消 > ');
  if (reply.toLowerCase() !== word.toLowerCase()) throw new Notice('已取消。');
}

export function report(error) {
  console.error(error instanceof Notice ? error.message : '操作未完成。请检查本地安装、网络和目录权限。请勿分享密钥或配置内容。');
  process.exitCode = 1;
}
