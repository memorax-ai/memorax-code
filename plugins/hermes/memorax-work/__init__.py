"""Local query reminders for the Hermes public turn SDK."""
import json
from pathlib import Path
import re

from hermes_sdk import Plugin, turn
from hermes_sdk.hooks import AddContext

_QUERY = re.compile(r"(?:MemoraX recall|记忆查询)[:：] *([^\r\n]{1,512})", re.I)
_SENSITIVE = re.compile(r"[\x00-\x1f]|password|api[ _-]?key|bearer |token[=: ]|PRIVATE KEY|sk-[\w-]{10}|密码|密钥", re.I)
plugin = Plugin()


def _root(cwd):
    if not cwd or not Path(cwd).is_absolute():
        return None
    path = Path(cwd).resolve(strict=True)
    if not path.is_dir():
        return None
    for parent in (path, *path.parents):
        marker = parent / ".git"
        if marker.is_symlink():
            return None
        try:
            marker.stat()
        except FileNotFoundError:
            continue
        return parent if marker.is_dir() or marker.is_file() else None
    return None


def _in_project(ctx, event):
    # The Hermes worker can serve multiple projects. Only the calling turn owns cwd.
    s = ctx.session
    if (not event.session_id or event.session_id != s.session_id or not event.turn_id
            or s.surface not in ("cli", "tui") or s.platform != "local"
            or s.source not in ("cli", "tui", "oneshot")
            or s.fork_origin or s.turn_origin or s.in_delegated_child(include_subprocesses=True)
            or s.cron or s.kanban_task_id or getattr(event, "parent_session_id", None)):
        return False
    root = _root(s.cwd)
    if root is None:
        return False
    home = Path(ctx.services.profile_home).resolve(strict=True)
    settings = home / "memorax-work.json"
    connection = home / "memorax-work-cli"
    if (settings.is_symlink() or not settings.is_file() or connection.is_symlink()
            or not connection.is_dir() or connection.resolve(strict=True).parent != home):
        return False
    cfg = json.loads(settings.read_text(encoding="utf-8"))
    if not isinstance(cfg, dict) or cfg.get("recall") is not True:
        return False
    approved = Path(cfg["projectRoot"])
    return approved.is_absolute() and approved.resolve(strict=True) == root


@plugin.on(turn.before_start)
def before(ctx, event):
    text = getattr(event, "user_message", None)
    if not isinstance(text, str):
        return None
    match = _QUERY.fullmatch(text.strip())
    if not match or not match[1].strip() or _SENSITIVE.search(match[1]):
        return None
    try:
        if not _in_project(ctx, event):
            return None
    except (AttributeError, OSError, RuntimeError, KeyError, TypeError, ValueError):
        return None
    return AddContext(text="No MemoraX lookup ran. Suggest the user search manually in the trusted project "
                      "with MEMORAX_CODE_HOME set to the dedicated Hermes memorax-work-cli directory. "
                      "Use memorax-cli --lightweight search when configured, including with both accounts. "
                      "Use memorax-cli search for a regular account alone or by explicit choice. "
                      "Never switch accounts on failure. "
                      "Do not run a memory tool or infer a decision.")
