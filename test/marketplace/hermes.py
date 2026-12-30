"""Exercise the Hermes reminder with a minimal public turn SDK fixture."""
import importlib.util
import json
from pathlib import Path
import sys
from types import ModuleType, SimpleNamespace


class Plugin:
    def __init__(self):
        self.handlers = {}

    def on(self, name):
        def register(handler):
            self.handlers[name] = handler
            return handler
        return register


sdk = sys.modules["hermes_sdk"] = ModuleType("hermes_sdk")
sdk.Plugin = Plugin
sdk.turn = SimpleNamespace(before_start="before_start", reply_ready="reply_ready")
hooks = sys.modules["hermes_sdk.hooks"] = ModuleType("hermes_sdk.hooks")
hooks.AddContext = SimpleNamespace
source = Path(__file__).resolve().parents[2] / "plugins/hermes/memorax-work/__init__.py"
spec = importlib.util.spec_from_file_location("memorax_work", source)
plugin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(plugin)
before = plugin.plugin.handlers["before_start"]
assert set(plugin.plugin.handlers) == {"before_start"}

home = Path(sys.argv[1])
project = home / "project"
(project / ".git").mkdir(parents=True)
(home / "memorax-work-cli").mkdir()
settings = home / "memorax-work.json"
session = SimpleNamespace(
    cwd=str(project), session_id="session", surface="cli", platform="local", source="oneshot",
    fork_origin=None, turn_origin=None, in_delegated_child=lambda **kwargs: False,
    cron=False, kanban_task_id=None,
)
ctx = SimpleNamespace(session=session, services=SimpleNamespace(profile_home=str(home)))
event = SimpleNamespace(session_id="session", turn_id="turn", user_message="MemoraX recall: private-query")

assert before(ctx, event) is None
settings.write_text(json.dumps(dict(projectRoot=str(project), writeback=True)))
assert before(ctx, event) is None
settings.write_text(json.dumps(dict(projectRoot=str(project), recall=True, writeback=True)))
hint = before(ctx, event).text
assert "No MemoraX lookup ran" in hint and "private-query" not in hint
assert "memorax-cli --lightweight search" in hint and "memorax-cli search" in hint
assert "MEMORAX_CODE_HOME" in hint and "memorax-work-cli" in hint
event.user_message = "记忆查询：其他问题"
assert before(ctx, event).text == hint
for text in ("MemoraX save: use UTF-8", "记忆保存：使用 UTF-8", "", "unmarked",
             "MemoraX recall: ", "MemoraX recall: password=example", "记忆查询：one\ntwo", "记忆查询：" + "a" * 513):
    event.user_message = text
    assert before(ctx, event) is None

settings.write_text(json.dumps(dict(projectRoot=str(project), recall=True)))
event.user_message = "MemoraX recall: encoding"
for obj, key, new in (
    (event, "session_id", "other"), (event, "turn_id", ""), (session, "fork_origin", "parent"),
    (session, "cron", True), (session, "platform", "remote"), (session, "cwd", str(home)),
):
    original = getattr(obj, key)
    setattr(obj, key, new)
    assert before(ctx, event) is None
    setattr(obj, key, original)

nested = project / "nested"
nested.mkdir()
session.cwd = str(nested)
assert before(ctx, event).text == hint
(nested / ".git").mkdir()
assert before(ctx, event) is None
session.cwd = str(project)
settings.write_text("invalid")
assert before(ctx, event) is None
