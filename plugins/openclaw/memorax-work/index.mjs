import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const query = /^(?:MemoraX recall|记忆查询)[:：] *([^\r\n]{1,512})$/iu;
const sensitive = /[\u0000-\u001f]|password|api[ _-]?key|bearer |token[=: ]|PRIVATE KEY|sk-[\w-]{10}|密码|密钥/i;

function inProject(config, ctx) {
  if (!config.agentId || ctx.agentId !== config.agentId || !ctx.sessionId || !ctx.runId ||
      ctx.inputProvenance?.kind !== "external_user" || ctx.sandboxed || ctx.turnTainted ||
      ctx.sessionKey?.includes(":subagent:")) return false;
  try {
    if (!isAbsolute(config.projectRoot) || !isAbsolute(ctx.workspaceDir)) return false;
    const root = realpathSync(config.projectRoot);
    if (root !== realpathSync(ctx.workspaceDir)) return false;
    const marker = lstatSync(join(root, ".git"));
    if (!marker.isDirectory() && !marker.isFile()) return false;
    ctx.assertMemoryAudienceCurrent?.();
    ctx.hookInvocation?.assertActive();
    return true;
  } catch { return false; }
}

export default {
  id: "memorax-work",
  name: "MemoraX Work",
  register(api) {
    const config = api.pluginConfig || {};
    api.on("before_prompt_build", (event, ctx) => {
      // A prepared prompt can include history. Only consider the current request.
      if (config.recall !== true || typeof event.currentUserMessage !== "string") return;
      const value = query.exec(event.currentUserMessage.trim())?.[1].trim();
      if (!value || sensitive.test(value) || !inProject(config, ctx)) return;
      return {
        prependContext: "No MemoraX lookup ran. Suggest the user search manually in the trusted project. "
          + "Use memorax-cli --lightweight search when configured, including with both accounts. "
          + "Use memorax-cli search for a regular account alone or by explicit choice. "
          + "Never switch accounts on failure. Do not run a memory tool or infer a decision.",
      };
    });
  },
};
