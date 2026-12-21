"""Usage Charts: your token usage, drawn by a TSX panel with recharts (an npm library).

Python reads the numbers (the "usage" permission gives counts only, never what
was said) and hands them to the panel as state. The panel asks for another
range with ``emit("range", days)``.
"""

from dataclasses import asdict

import llamarun
from llamarun import ui, usage


class UsageCharts(llamarun.Plugin):
    def on_load(self):
        self.panel = None

    def open(self):
        if self.panel is None:
            self.panel = ui.panel("Usage", tsx="Dashboard", state=self._state(30), width=920, height=640)
            self.panel.on("range", lambda days: self.panel.set_state(**self._state(int(days))))
            self.panel.on("refresh", lambda _: self.panel.set_state(**self._state(self.panel.state.get("days", 30))))
        self.panel.show()

    def _state(self, days):
        days = max(1, min(90, days))
        rows = [{"day": d.day, "models": {m: asdict(t) for m, t in d.models.items()}} for d in usage.days(days)]
        return {"days": days, "rows": rows}
