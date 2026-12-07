import { useMemo } from 'react'
import { Area, AreaChart, Bar, BarChart, CartesianGrid, Cell, Legend, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Icon, Tabs, TabsList, TabsTrigger } from '@llamarun/ui'
import { emit, usePluginState } from '@llamarun/plugin'

interface Totals {
  input_tokens: number
  output_tokens: number
  cached_input_tokens: number
  reasoning_tokens: number
  requests: number
}
interface State {
  days: number
  rows: { day: string; models: Record<string, Totals> }[]
}

const COLORS = ['#e0752d', '#3b82f6', '#10b981', '#a855f7', '#f43f5e', '#eab308', '#06b6d4', '#64748b']
const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 })

export default function Dashboard() {
  const { days = 30, rows = [] } = usePluginState<State>()

  const { daily, byModel, total } = useMemo(() => {
    const models = new Map<string, Totals>()
    const total = { input: 0, output: 0, cached: 0, requests: 0 }
    const daily = rows.map(({ day, models: perModel }) => {
      let input = 0
      let output = 0
      for (const [model, t] of Object.entries(perModel)) {
        input += t.input_tokens
        output += t.output_tokens
        total.cached += t.cached_input_tokens
        total.requests += t.requests
        const m = models.get(model) ?? { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, reasoning_tokens: 0, requests: 0 }
        m.input_tokens += t.input_tokens
        m.output_tokens += t.output_tokens
        m.requests += t.requests
        models.set(model, m)
      }
      total.input += input
      total.output += output
      return { day: day.slice(5), input, output }
    })
    const byModel = [...models.entries()]
      .map(([model, t]) => ({ model, tokens: t.input_tokens + t.output_tokens, requests: t.requests }))
      .sort((a, b) => b.tokens - a.tokens)
    return { daily, byModel, total }
  }, [rows])

  const stats = [
    { label: 'Input tokens', value: total.input, icon: 'arrow-down-to-line' },
    { label: 'Output tokens', value: total.output, icon: 'arrow-up-from-line' },
    { label: 'From cache', value: total.cached, icon: 'database-zap' },
    { label: 'Requests', value: total.requests, icon: 'messages-square' }
  ]

  return (
    <div className="flex h-full flex-col gap-4 overflow-auto p-5">
      <div className="flex items-center justify-between gap-3">
        <Tabs value={String(days)} onValueChange={(v) => emit('range', Number(v))}>
          <TabsList>
            <TabsTrigger value="7">7 days</TabsTrigger>
            <TabsTrigger value="30">30 days</TabsTrigger>
            <TabsTrigger value="90">90 days</TabsTrigger>
          </TabsList>
        </Tabs>
        <Button variant="outline" size="sm" onClick={() => emit('refresh', null)}>
          <Icon name="refresh-cw" /> Refresh
        </Button>
      </div>

      <div className="grid grid-cols-4 gap-3">
        {stats.map((s) => (
          <Card key={s.label} className="gap-1 py-4">
            <CardHeader className="px-4">
              <CardDescription className="flex items-center gap-1.5">
                <Icon name={s.icon} className="size-3.5" /> {s.label}
              </CardDescription>
              <CardTitle className="text-2xl tabular-nums">{compact.format(s.value)}</CardTitle>
            </CardHeader>
          </Card>
        ))}
      </div>

      {rows.length === 0 ? (
        <Card className="items-center py-12 text-sm text-muted-foreground">No usage in this range yet. Chat a little and refresh.</Card>
      ) : (
        <>
          <Card className="gap-2">
            <CardHeader>
              <CardTitle>Tokens per day</CardTitle>
            </CardHeader>
            <CardContent className="h-56">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={daily}>
                  <defs>
                    <linearGradient id="in" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor={COLORS[1]} stopOpacity={0.5} />
                      <stop offset="100%" stopColor={COLORS[1]} stopOpacity={0} />
                    </linearGradient>
                    <linearGradient id="out" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor={COLORS[0]} stopOpacity={0.5} />
                      <stop offset="100%" stopColor={COLORS[0]} stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
                  <XAxis dataKey="day" stroke="var(--muted-foreground)" fontSize={11} />
                  <YAxis stroke="var(--muted-foreground)" fontSize={11} tickFormatter={(v: number) => compact.format(v)} />
                  <Tooltip contentStyle={{ background: 'var(--popover)', border: '1px solid var(--border)', borderRadius: 8 }} formatter={(v) => compact.format(Number(v))} />
                  <Legend />
                  <Area type="monotone" dataKey="input" name="Input" stackId="1" stroke={COLORS[1]} fill="url(#in)" />
                  <Area type="monotone" dataKey="output" name="Output" stackId="1" stroke={COLORS[0]} fill="url(#out)" />
                </AreaChart>
              </ResponsiveContainer>
            </CardContent>
          </Card>

          <div className="grid grid-cols-2 gap-4">
            <Card className="gap-2">
              <CardHeader>
                <CardTitle>By model</CardTitle>
              </CardHeader>
              <CardContent className="h-56">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={byModel} layout="vertical" margin={{ left: 24 }}>
                    <XAxis type="number" hide />
                    <YAxis type="category" dataKey="model" width={130} fontSize={11} stroke="var(--muted-foreground)" />
                    <Tooltip contentStyle={{ background: 'var(--popover)', border: '1px solid var(--border)', borderRadius: 8 }} formatter={(v) => compact.format(Number(v))} />
                    <Bar dataKey="tokens" name="Tokens" radius={[0, 4, 4, 0]}>
                      {byModel.map((_, i) => (
                        <Cell key={i} fill={COLORS[i % COLORS.length]} />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </CardContent>
            </Card>
            <Card className="gap-2">
              <CardHeader>
                <CardTitle>Share of requests</CardTitle>
              </CardHeader>
              <CardContent className="h-56">
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie data={byModel} dataKey="requests" nameKey="model" innerRadius="55%" outerRadius="85%" paddingAngle={2}>
                      {byModel.map((_, i) => (
                        <Cell key={i} fill={COLORS[i % COLORS.length]} />
                      ))}
                    </Pie>
                    <Tooltip contentStyle={{ background: 'var(--popover)', border: '1px solid var(--border)', borderRadius: 8 }} />
                  </PieChart>
                </ResponsiveContainer>
              </CardContent>
            </Card>
          </div>
        </>
      )}
    </div>
  )
}
