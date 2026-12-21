"""SQL Playground: SQLite compiled to WebAssembly (sql.js), running in a TSX panel.

The database lives in the panel. Python remembers the last query and turns a
question into SQL with ``llm.generate``, given the schema the panel sends.
"""

import re

import llamarun
from llamarun import llm, storage, ui

FIRST_QUERY = """-- Ctrl+Enter runs the query. The sample database has films, people and reviews.
SELECT f.title, f.year, round(avg(r.stars), 1) AS stars, count(r.id) AS reviews
FROM films f LEFT JOIN reviews r ON r.film_id = f.id
GROUP BY f.id
ORDER BY stars DESC;"""

PROMPT = """Write one SQLite query that answers: {question}

The database schema:
{schema}

Answer with the SQL only, no explanation and no code fence."""


class SqlPlayground(llamarun.Plugin):
    def on_load(self):
        self.panel = None

    def open(self):
        if self.panel is None:
            self.panel = ui.panel("SQL Playground", tsx="Playground", state={"query": storage.get("query", FIRST_QUERY)}, width=980, height=680)
            self.panel.on("remember", lambda query: storage.set("query", str(query)[:20000]))
            self.panel.on("ask", self._ask)
        self.panel.show()

    def _ask(self, payload):
        """call('ask', {question, schema}) resolves with SQL."""
        question = str(payload.get("question", ""))[:500]
        schema = str(payload.get("schema", ""))[:6000]
        sql = llm.generate(PROMPT.format(question=question, schema=schema)).strip()
        fenced = re.search(r"```(?:sql)?\s*(.*?)```", sql, re.S | re.I)
        return (fenced.group(1) if fenced else sql).strip()
