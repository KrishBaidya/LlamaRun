import sys
from pathlib import Path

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
