import sys
from pathlib import Path

HERE = Path(__file__).parent
sys.path[:0] = [str(HERE.parent), str(HERE.parents[2] / "sdk" / "python")]

import usage_insights as U  # noqa: E402
from llamarun import usage  # noqa: E402


def test_report_totals_by_model_and_busiest_day():
    days = [
        usage.Day("2026-11-17", {"gemini-a": usage.Totals(1000, 50, 800, 0, 2)}),
        usage.Day("2026-11-18", {"gemini-a": usage.Totals(3000, 100, 0, 20, 3), "gemma4": usage.Totals(500, 40, 0, 0, 1)}),
    ]
    report = U.report(days)
    assert "| gemini-a | 4.0k | 150 | 800 | 20 | 5 |" in report
    assert "busiest 2026-11-18" in report
    assert report.index("gemini-a") < report.index("gemma4")


def test_empty_report():
    assert U.report([]) == "No usage counted in the last 30 days yet."
    assert U.report([], 7) == "No usage counted in the last 7 days yet."


def test_days_come_from_the_setting_or_a_one_off_argument():
    from llamarun import settings

    settings._install_declared({"days": 30}, {"days": 14})
    try:
        assert U.setting_days() == 14
        assert U.parse_days("7") == 7
        assert U.parse_days(" 9000 ") == 90  # the 90 days Llama Run keeps
        assert U.parse_days("") is None and U.parse_days("week") is None
    finally:
        settings._reset()
