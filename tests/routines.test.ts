import { describe, expect, it } from 'vitest'
import { parseWhen } from '../src/main/routines/parse'

// Wednesday 2026-11-04 10:15 local time.
const now = new Date(2026, 10, 4, 10, 15)
const at = (t: number | null): string => (t === null ? 'null' : new Date(t).toString().slice(0, 21))

describe('routine schedules', () => {
  it('reads one-off and repeating schedules', () => {
    expect(parseWhen('in 30m').once).toBe(true)
    expect(parseWhen('in 30m').next(now)).toBe(now.getTime() + 30 * 60_000)
    expect(parseWhen('every 2h').next(now)).toBe(now.getTime() + 2 * 3_600_000)
    expect(at(parseWhen('daily 9:00').next(now))).toBe(at(new Date(2026, 10, 5, 9, 0).getTime()))
    expect(at(parseWhen('every day at 6pm').next(now))).toBe(at(new Date(2026, 10, 4, 18, 0).getTime()))
    expect(at(parseWhen('weekdays at 9am').next(new Date(2026, 10, 6, 12, 0)))).toBe(at(new Date(2026, 10, 9, 9, 0).getTime()))
    expect(at(parseWhen('every monday 18:30').next(now))).toBe(at(new Date(2026, 10, 9, 18, 30).getTime()))
    expect(at(parseWhen('2026-11-20 08:00').next(now))).toBe(at(new Date(2026, 10, 20, 8, 0).getTime()))
    expect(parseWhen('2026-01-01 08:00').next(now)).toBeNull()
  })

  it('reads cron expressions', () => {
    expect(at(parseWhen('0 9 * * 1-5').next(now))).toBe(at(new Date(2026, 10, 5, 9, 0).getTime()))
    expect(at(parseWhen('*/15 * * * *').next(now))).toBe(at(new Date(2026, 10, 4, 10, 30).getTime()))
  })

  it('runs at every time and on every day named', () => {
    const twice = parseWhen('daily at 9:00 and 18:00')
    expect(at(twice.next(now))).toBe(at(new Date(2026, 10, 4, 18, 0).getTime()))
    expect(at(twice.next(new Date(2026, 10, 4, 18, 0)))).toBe(at(new Date(2026, 10, 5, 9, 0).getTime()))
    expect(at(parseWhen('tuesdays, thursday and sat at 8am, 1pm').next(now))).toBe(at(new Date(2026, 10, 5, 8, 0).getTime()))
    // "month" isn't Monday, and a time with words after it isn't a time.
    expect(() => parseWhen('every month 9:00')).toThrow(/Can't read the schedule/)
    expect(() => parseWhen('daily 9 times')).toThrow(/Can't read the schedule/)
  })

  it('finds cron days that are far away, and Sunday as 7', () => {
    expect(at(parseWhen('0 0 29 2 *').next(now))).toBe(at(new Date(2028, 1, 29, 0, 0).getTime()))
    expect(at(parseWhen('0 9 * * 5-7').next(new Date(2026, 10, 7, 12, 0)))).toBe(at(new Date(2026, 10, 8, 9, 0).getTime()))
    expect(parseWhen('0 0 31 2 *').next(now)).toBeNull()
  })

  it('refuses what it cannot read, and runs more often than every 5 minutes', () => {
    expect(() => parseWhen('sometime soon')).toThrow(/Can't read the schedule/)
    expect(() => parseWhen('every 1m')).toThrow(/every 5 minutes/)
  })
})
