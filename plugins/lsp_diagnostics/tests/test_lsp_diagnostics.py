import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace

HERE = Path(__file__).parent
sys.path[:0] = [str(HERE.parent), str(HERE.parents[2] / "sdk" / "python")]

import lsp_diagnostics as L  # noqa: E402


def test_reports_errors_only_and_clears_when_fixed(tmp_path):
    (tmp_path / "package.json").write_text("{}")
    f = tmp_path / "src" / "a.ts"
    f.parent.mkdir()
    f.write_text("const x = 1\nlet y = oops\n")
    assert L.project_root(f) == tmp_path
    server = L.Server([sys.executable, str(HERE / "fake_ls.py")], tmp_path)
    try:
        out = L.format_diagnostics(str(f), server.check(f, "typescript"))
        assert "a.ts:2:5: Cannot find name 'oops'." in out
        assert "warning" not in out
        f.write_text("const x = 1\n")
        assert L.format_diagnostics(str(f), server.check(f, "typescript")) == ""
    finally:
        server.close()


def test_unknown_languages_have_no_server():
    assert L.find_server(".txt") is None


def test_late_and_empty_answers_are_told_apart(tmp_path):
    (tmp_path / "package.json").write_text("{}")
    f = tmp_path / "a.ts"
    f.write_text("const x = 1\n")
    server = L.Server([sys.executable, str(HERE / "fake_ls.py")], tmp_path)
    try:
        server.check(f, "typescript", wait=5)
        assert server.last == "ok"
        f.write_text("// SILENT\n")
        server.check(f, "typescript", wait=0.5)
        assert server.last == "timeout"
        f.write_text("// EMPTY\n")
        assert server.check(f, "typescript", wait=5) == [] and server.last == "empty"
    finally:
        server.close()


def test_a_late_answer_does_not_bring_back_the_previous_edits_errors(tmp_path):
    (tmp_path / "package.json").write_text("{}")
    f = tmp_path / "a.ts"
    f.write_text("let y = oops\n")
    server = L.Server([sys.executable, str(HERE / "fake_ls.py")], tmp_path)
    try:
        assert server.check(f, "typescript", wait=5)
        f.write_text("// SILENT\n")
        assert server.check(f, "typescript", wait=0.5) == [] and server.last == "timeout"
    finally:
        server.close()


def test_wait_comes_from_the_declared_setting():
    from llamarun import settings

    settings._install_declared({"wait_seconds": 8}, {"wait_seconds": 12})
    try:
        assert L.wait_seconds() == 12
        settings._install_declared({"wait_seconds": 8}, {"wait_seconds": 99})
        assert L.wait_seconds() == 30
    finally:
        settings._reset()


def test_a_relative_path_is_found_in_the_result_even_with_spaces_and_brackets(tmp_path):
    folder = tmp_path / "My work (2026)"
    folder.mkdir()
    f = folder / "a b.ts"
    f.write_text("const x = 1\n")
    assert L.changed_file("a b.ts", f"Edited {f} (1 replacement).\n1 | const x = 1") == f
    assert L.changed_file("a b.ts", f"Edited {f} (2 replacements).") == f
    assert L.changed_file("a b.ts", f"Wrote 12 bytes to {f}") == f
    assert L.changed_file(str(f), "anything") == f
    assert L.changed_file("a b.ts", "Edited nothing I know") is None


def test_an_error_without_a_message_is_still_reported():
    at = {"start": {"line": 0, "character": 0}}
    out = L.format_diagnostics("a.ts", [{"range": at, "severity": 1, "message": ""}, {"range": at, "severity": 1}])
    assert out.count("a.ts:1:1: error") == 2


def test_edits_made_together_share_one_server_one_at_a_time(tmp_path, monkeypatch):
    (tmp_path / "package.json").write_text("{}")
    made, inside, together = [], [], []

    class FakeServer:
        def __init__(self, cmd, root):
            time.sleep(0.05)
            made.append(root)
            self.proc = SimpleNamespace(poll=lambda: None, kill=lambda: None)
            self.last = "ok"

        def check(self, path, language):
            inside.append(path)
            together.append(len(inside))
            time.sleep(0.02)
            inside.remove(path)
            return []

        def close(self):
            pass

    monkeypatch.setattr(L, "Server", FakeServer)
    monkeypatch.setattr(L, "find_server", lambda ext: ["fake"])
    plugin = L.LspDiagnostics()
    plugin.on_load()
    calls = []
    for i in range(4):
        f = tmp_path / f"{i}.ts"
        f.write_text("const x = 1\n")
        result = SimpleNamespace(tool="write_file", is_error=False, arguments={"path": str(f)}, result="")
        calls.append(threading.Thread(target=plugin.on_after_tool_call, args=(result,)))
    for c in calls:
        c.start()
    for c in calls:
        c.join()
    assert len(made) == 1 and together == [1, 1, 1, 1]
