import { useCallback, useEffect, useMemo, useState } from 'react'
import initSqlJs, { type Database, type QueryExecResult } from 'sql.js'
import wasmUrl from 'sql.js/dist/sql-wasm.wasm'
import CodeMirror, { keymap } from '@uiw/react-codemirror'
import { sql, SQLite } from '@codemirror/lang-sql'
import { oneDark } from '@codemirror/theme-one-dark'
import { Badge, Button, Card, Icon, Input, ScrollArea } from '@llamarun/ui'
import { call, emit, usePluginState } from '@llamarun/plugin'
import { SAMPLE } from './sample'

interface Outcome {
  results: QueryExecResult[]
  ms: number
  changed: number
}

export default function Playground() {
  const { query: saved = '' } = usePluginState<{ query: string }>()
  const [db, setDb] = useState<Database | null>(null)
  const [query, setQuery] = useState(saved)
  const [outcome, setOutcome] = useState<Outcome | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [question, setQuestion] = useState('')
  const [asking, setAsking] = useState(false)
  const [schema, setSchema] = useState<Record<string, string[]>>({})

  // SQLite itself: the .wasm is bundled into the panel as a data URL, so it loads with no network.
  useEffect(() => {
    let open: Database | null = null
    initSqlJs({ locateFile: () => wasmUrl })
      .then((SQL) => {
        open = new SQL.Database()
        open.run(SAMPLE)
        setDb(open)
      })
      .catch((err: Error) => setError(`SQLite didn't start: ${err.message}`))
    return () => open?.close()
  }, [])

  const readSchema = useCallback((database: Database) => {
    const tables: Record<string, string[]> = {}
    const [list] = database.exec("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    for (const [name] of list?.values ?? []) {
      const [cols] = database.exec(`PRAGMA table_info(${JSON.stringify(String(name))})`)
      tables[String(name)] = (cols?.values ?? []).map((c) => `${c[1]} ${c[2]}`.trim())
    }
    setSchema(tables)
  }, [])

  useEffect(() => {
    if (db) readSchema(db)
  }, [db, readSchema])

  const run = useCallback(
    (text = query) => {
      if (!db) return
      const started = performance.now()
      try {
        const results = db.exec(text)
        setOutcome({ results, ms: performance.now() - started, changed: db.getRowsModified() })
        setError(null)
        readSchema(db)
      } catch (err) {
        setError((err as Error).message)
        setOutcome(null)
      }
      emit('remember', text)
    },
    [db, query, readSchema]
  )

  const ask = async (): Promise<void> => {
    setAsking(true)
    setError(null)
    try {
      const schemaText = Object.entries(schema)
        .map(([t, cols]) => `${t}(${cols.join(', ')})`)
        .join('\n')
      const answer = (await call('ask', { question, schema: schemaText })) as string
      setQuery(answer)
      run(answer)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setAsking(false)
    }
  }

  const extensions = useMemo(
    () => [
      sql({ dialect: SQLite, schema, upperCaseKeywords: true }),
      keymap.of([{ key: 'Mod-Enter', run: () => (run(), true) }])
    ],
    [schema, run]
  )
  const last = outcome?.results[outcome.results.length - 1]

  return (
    <div className="flex h-full">
      <aside className="w-52 shrink-0 border-r">
        <ScrollArea className="h-full p-3">
          <p className="mb-2 text-xs font-medium text-muted-foreground">Tables</p>
          {Object.entries(schema).map(([table, cols]) => (
            <div key={table} className="mb-3">
              <button className="flex items-center gap-1.5 text-sm font-medium hover:underline" onClick={() => setQuery(`SELECT * FROM ${table} LIMIT 50;`)}>
                <Icon name="table" className="size-3.5" /> {table}
              </button>
              {cols.map((c) => (
                <p key={c} className="truncate pl-5 text-xs text-muted-foreground">
                  {c}
                </p>
              ))}
            </div>
          ))}
        </ScrollArea>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col gap-3 p-4">
        <div className="flex gap-2">
          <Input value={question} placeholder="Ask in plain words: which director has the best-rated films?" onChange={(e) => setQuestion(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && question.trim() && void ask()} />
          <Button disabled={asking || !question.trim() || !db} onClick={ask}>
            <Icon name={asking ? 'loader-circle' : 'sparkles'} className={asking ? 'animate-spin' : ''} /> Ask
          </Button>
        </div>

        <Card className="overflow-hidden p-0">
          <CodeMirror value={query} height="200px" theme={oneDark} extensions={extensions} onChange={setQuery} basicSetup={{ foldGutter: false }} />
        </Card>

        <div className="flex items-center gap-2">
          <Button disabled={!db} onClick={() => run()}>
            <Icon name="play" /> Run
          </Button>
          <span className="text-xs text-muted-foreground">Ctrl+Enter</span>
          <div className="flex-1" />
          {!db && !error && <Badge variant="secondary">Starting SQLite…</Badge>}
          {outcome && (
            <Badge variant="secondary">
              {last ? `${last.values.length} rows` : `${outcome.changed} rows changed`} · {outcome.ms.toFixed(1)} ms
            </Badge>
          )}
        </div>

        {error && <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 font-mono text-xs text-destructive">{error}</p>}

        {last && (
          <Card className="min-h-0 flex-1 overflow-auto p-0">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-card">
                <tr>
                  {last.columns.map((c) => (
                    <th key={c} className="border-b px-3 py-2 text-left font-medium">
                      {c}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {last.values.slice(0, 500).map((row, i) => (
                  <tr key={i} className="hover:bg-muted/50">
                    {row.map((v, j) => (
                      <td key={j} className="border-b px-3 py-1.5 tabular-nums">
                        {v === null ? <span className="text-muted-foreground">NULL</span> : String(v)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        )}
      </main>
    </div>
  )
}
