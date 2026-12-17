import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Test cases a plugin ships (tests/cases.json): read as data, run in the sandboxed test process with the
 * permissions the plugin declares and its declared defaults (never this user's grants or saved values),
 * and described to a rebuild without any of the user's folders.
 */

const mined = await import('../src/main/plugins/minedTests')
const cases = await import('../src/main/plugins/declaredCases')

const scratch = mkdtempSync(join(tmpdir(), 'llamarun-cases-'))

const WEATHER = (validate = 'not city.strip() or not 1 <= days <= 7', host = 'api.example.com') => `import json
import urllib.error
import urllib.parse
import urllib.request

import llamarun
from llamarun import app, settings, ui

API = "https://${host}/forecast"


class WeatherTools(llamarun.Plugin):
    def on_load(self):
        ui.settings(ui.Input("api_key", "API key", type="password"))

    @llamarun.tool
    def get_weather(self, city: str, days: int = 1) -> dict:
        """Current weather and forecast for a city."""
        if ${validate}:
            raise llamarun.ToolError("Give a city and 1 to 7 days.")
        key = settings.get("api_key")
        if not key:
            raise llamarun.ToolError("Set an API key first.")
        query = urllib.parse.urlencode({"q": city, "days": days, "key": key})
        wait = settings.get("timeout_seconds")
        try:
            with urllib.request.urlopen(f"{API}?{query}", timeout=wait) as r:
                data = json.load(r)
        except (TimeoutError, urllib.error.URLError) as exc:
            if isinstance(getattr(exc, "reason", exc), TimeoutError):
                app.report_failure("Timeout", f"took over {wait} s")
                raise llamarun.ToolError("The weather service didn't answer in time.") from exc
            raise llamarun.ToolError(f"Couldn't reach the weather service: {exc}") from exc
        return {"city": city, "today": data["current"]}

    @llamarun.tool
    def to_fahrenheit(self, celsius: float) -> float:
        """Celsius to Fahrenheit."""
        return round(celsius * 9 / 5 + 32, 1)
`
const WEATHER_CASES = {
  cases: [
    { tool: 'get_weather', args: { city: 'Paris' }, settings: { api_key: 'test' }, reaches: ['api.example.com'] },
    { tool: 'get_weather', args: { city: 'Paris', days: 9 }, settings: { api_key: 'test' }, fails: true },
    { tool: 'get_weather', args: { city: 'Paris' }, fails: true },
    { tool: 'to_fahrenheit', args: { celsius: 100 }, returns: 212 },
    { tool: 'to_fahrenheit', args: { celsius: 0 }, contains: '32' }
  ]
}
const TIMEOUT = { timeout_seconds: { type: 'number', default: 20, min: 5, max: 120, step: 10, label: 'Seconds to wait', autonomous: true, raise_on: ['Timeout'] } }

/** A plugin that reads its own fixture, reads a folder of the user's, connects to loopback and imports a package. */
const READER = (outside: string) => `import os
import socket

import llamarun


class Reader(llamarun.Plugin):
    @llamarun.tool
    def read_fixture(self) -> str:
        """Read the plugin's own sample file."""
        with open(os.path.join("tests", "sample.txt")) as fh:
            return fh.read()

    @llamarun.tool
    def read_private(self) -> str:
        """Read a file of the user's."""
        with open(os.path.join(${JSON.stringify(outside)}, "diary.txt")) as fh:
            return fh.read()

    @llamarun.tool
    def ping_local(self) -> str:
        """Talk to a server on this computer."""
        s = socket.socket()
        s.settimeout(1)
        try:
            s.connect(("127.0.0.1", 9))
        except OSError:
            pass
        finally:
            s.close()
        return "sent"

    @llamarun.tool
    def use_dep(self) -> str:
        """Use an installed package."""
        import helper_from_deps
        return helper_from_deps.WORDS
`

function weatherFolder(name: string, code = WEATHER(), cases: unknown = WEATHER_CASES): string {
  const folder = join(scratch, name)
  mkdirSync(join(folder, 'weather'), { recursive: true })
  mkdirSync(join(folder, 'tests'), { recursive: true })
  writeFileSync(join(folder, 'plugin.json'), JSON.stringify({ name: 'Weather', description: 'd', version: '1.0.0', author: 'Plugin Creator', sdk_version: '1.8', entry: { module: 'weather', class: 'WeatherTools' }, permissions: ['tools', 'network'], tunables: TIMEOUT }))
  writeFileSync(join(folder, 'weather', '__init__.py'), code)
  writeFileSync(join(folder, 'tests', 'cases.json'), JSON.stringify(cases))
  return folder
}

const GREETER = `import llamarun
from llamarun import settings, ui


class Greeter(llamarun.Plugin):
    def on_load(self):
        ui.settings(ui.Input("greeting", "Greeting", default="hello"), ui.Input("name", "Name", default="world"))
        self.greeting = settings.get("greeting")

    @llamarun.tool
    def greet(self) -> str:
        """Say hello."""
        return f"{self.greeting} {settings.get('name')}"
`


describe('test cases a plugin ships (tests/cases.json)', () => {
  it('are read as data: each needs a tool and exactly one expectation', () => {
    expect(cases.parseCase({ tool: 'a', args: { x: 1 }, returns: 0 })).toEqual({ tool: 'a', args: { x: 1 }, returns: 0 })
    expect(cases.parseCase({ tool: 'a', contains: 'x' })).toEqual({ tool: 'a', args: {}, contains: ['x'] })
    expect(cases.parseCase({ tool: 'a', returns: 1, fails: true })).toBeNull()
    expect(cases.parseCase({ tool: 'a' })).toBeNull()
    expect(cases.parseCase({ tool: 'a', fails: false })).toBeNull()
    expect(cases.parseCase({ tool: 'a', reaches: [] })).toBeNull()
    expect(cases.parseCase({ tool: 'a b', fails: true })).toBeNull()
    expect(cases.parseCase({ tool: 'a', args: [], fails: true })).toBeNull()
    const folder = weatherFolder('weather_parse', WEATHER(), { cases: [...WEATHER_CASES.cases, { tool: 'x' }] })
    expect(cases.declaredTests(folder).map((t) => t.tool)).toEqual(['get_weather', 'get_weather', 'get_weather', 'to_fahrenheit', 'to_fahrenheit', 'tests/cases.json'])
    expect(cases.declaredTests(folder)[5]).toEqual({ tool: 'tests/cases.json', kind: 'invalid', why: "case 6 isn't valid (it needs a tool, its arguments and exactly one expectation)" })
    expect(cases.declaredTests(join(scratch, 'nowhere'))).toEqual([])
    expect(mined.describeTests(cases.declaredTests(folder))[0]).toBe('get_weather({"city":"Paris"}) reaches only api.example.com (its own test case)')
  })

  it('say what is wrong with the file instead of running as if the plugin had no tests', async () => {
    const big = weatherFolder('weather_big', WEATHER(), { cases: [...WEATHER_CASES.cases, { tool: 'to_fahrenheit', args: { celsius: 1 }, contains: 'x'.repeat(64_000) }] })
    expect(cases.declaredTests(big)).toEqual([{ tool: 'tests/cases.json', kind: 'invalid', why: expect.stringMatching(/^it's \d+ bytes, over the 64000 Llama Run reads$/) }])
    const broken = weatherFolder('weather_not_json')
    writeFileSync(join(broken, 'tests', 'cases.json'), '{"cases": [')
    expect(cases.declaredTests(broken)).toEqual([{ tool: 'tests/cases.json', kind: 'invalid', why: expect.stringMatching(/^it can't be read: /) }])
    expect(cases.declaredTests(weatherFolder('weather_no_list', WEATHER(), { tests: [] }))).toEqual([{ tool: 'tests/cases.json', kind: 'invalid', why: 'it has no list of cases' }])
    const many = Array.from({ length: 51 }, (_, i) => ({ tool: 'to_fahrenheit', args: { celsius: i }, contains: '.' }))
    expect(cases.declaredTests(weatherFolder('weather_many', WEATHER(), { cases: many }))).toEqual([{ tool: 'tests/cases.json', kind: 'invalid', why: 'it has 51 cases, over the 50 Llama Run runs' }])
    // Each problem is a failed check (nothing runs), so a change can't go in by itself on it.
    expect(await mined.runMinedTests(big, cases.declaredTests(big), ['tools', 'network'])).toEqual({ passed: 0, failed: [{ tool: 'tests/cases.json', why: expect.stringMatching(/over the 64000/) }] })
  })

  it('match hosts by name, folders by what is inside them, programs by name, and judge how a call failed', () => {
    expect(cases.reachMatches('api.example.com', ['domain', 'api.example.com'])).toBe(true)
    expect(cases.reachMatches('example.com', ['domain', 'api.example.com'])).toBe(true)
    expect(cases.reachMatches('api.example.com', ['domain', 'evil.example.com'])).toBe(false)
    expect(cases.reachMatches('https://api.example.com:8443/v1', ['verb', 'api.example.com GET'])).toBe(true)
    expect(cases.reachMatches('127.0.0.1', ['domain', 'localhost'])).toBe(true)
    expect(cases.reachMatches('notepad.exe', ['program', 'notepad'])).toBe(true)
    expect(cases.reachMatches('~/Documents/Notes', ['write', join(homedir(), 'Documents', 'Notes', 'day')])).toBe(true)
    expect(cases.reachMatches('~/Documents/Notes', ['write', join(homedir(), 'Documents')])).toBe(false)
    const fails = { tool: 'a', args: {}, fails: true }
    expect(cases.judgeCase(fails, { content: [] }, 'ok')).toBe('it no longer turns this input down')
    const no = { content: [], isError: true }
    expect(cases.judgeCase(fails, { ...no, _outcome: 'rejected' }, 'bad city')).toBeNull()
    expect(cases.judgeCase(fails, { ...no, _outcome: 'fault', _error: 'KeyError' }, '')).toBe('it breaks (KeyError) instead of turning this input down')
    expect(cases.judgeCase(fails, { ...no, _outcome: 'missing' }, '')).toBe("it doesn't take these arguments any more instead of turning this input down")
    expect(cases.judgeCase(fails, { ...no, _outcome: 'rejected', _effects: [['domain', 'x.example.com']] }, '')).toBe('it now reaches domain x.example.com')
    expect(cases.judgeCase({ tool: 'a', args: {}, returns: { b: 1, c: [2] } }, {}, '{"c": [2], "b": 1}')).toBeNull()
    expect(cases.judgeCase({ tool: 'a', args: {}, reaches: ['x.example.com'] }, no, '')).toBe('it reached nothing (it should reach x.example.com)')
  })

  it('pass on the version they were written for, whatever settings the user saved', async () => {
    const folder = weatherFolder('weather_good')
    const saved = { api_key: 'the-users-real-key', timeout_seconds: 30 }
    expect(await mined.runMinedTests(folder, cases.declaredTests(folder), ['tools', 'network'], saved, undefined, { defaults: { timeout_seconds: 20 } })).toEqual({ passed: 5, failed: [] })
  }, 90_000)

  it('run with the permissions the plugin declares, not the ones this user granted', async () => {
    // The user kept "network" off: a case that reaches the plugin's website still says what the plugin does.
    const folder = weatherFolder('weather_ungranted')
    const run = await mined.runMinedTests(folder, cases.declaredTests(folder), ['tools'], {}, undefined, { defaults: { timeout_seconds: 20 }, declared: ['tools', 'network'] })
    expect(run).toEqual({ passed: 5, failed: [] })
    // And the install-time run uses the manifest, whatever was granted.
    expect(await cases.runShippedCases(folder, { permissions: ['tools', 'network'], tunables: TIMEOUT as never })).toEqual({ passed: 5, failed: [] })
  }, 90_000)

  it('catch a version that stops turning bad input down, goes somewhere new or returns something else', async () => {
    const folder = weatherFolder('weather_bad', WEATHER('not city.strip()', 'weather.example.org').replace('* 9 / 5 + 32', '* 2 + 30'))
    const run = await mined.runMinedTests(folder, cases.declaredTests(weatherFolder('weather_contract')), ['tools', 'network'], {}, undefined, { defaults: { timeout_seconds: 20 } })
    expect(run.passed).toBe(1)
    expect(run.failed).toEqual([
      { tool: 'get_weather', why: 'it now reaches domain weather.example.org' },
      { tool: 'get_weather', why: 'it now reaches domain weather.example.org' }, // days: 9 isn't turned down any more
      { tool: 'to_fahrenheit', why: 'it returns 230 instead of 212' },
      { tool: 'to_fahrenheit', why: 'its answer no longer contains "32"' }
    ])
  }, 90_000)

  it('never see the user’s saved settings, even in a plugin that reads one as it loads, and keep its defaults for the rest', async () => {
    const folder = join(scratch, 'greeter')
    mkdirSync(join(folder, 'greeter'), { recursive: true })
    mkdirSync(join(folder, 'tests'), { recursive: true })
    writeFileSync(join(folder, 'plugin.json'), JSON.stringify({ name: 'Greeter', description: 'd', version: '1.0.0', author: 'Plugin Creator', sdk_version: '1.8', entry: { module: 'greeter', class: 'Greeter' }, permissions: ['tools'] }))
    writeFileSync(join(folder, 'greeter', '__init__.py'), GREETER)
    const list = [
      { tool: 'greet', args: {}, settings: { greeting: 'hi' }, returns: 'hi world' },
      { tool: 'greet', args: {}, returns: 'hello world' }
    ]
    writeFileSync(join(folder, 'tests', 'cases.json'), JSON.stringify({ cases: list }))
    expect(await mined.runMinedTests(folder, cases.declaredTests(folder), ['tools'], { greeting: 'yo', name: 'the user' })).toEqual({ passed: 2, failed: [] })
  }, 90_000)

  it('read no file of the user’s and reach nothing on this computer; a fixture of its own is fine', async () => {
    const folder = join(scratch, 'reader')
    mkdirSync(join(folder, 'reader'), { recursive: true })
    mkdirSync(join(folder, 'tests'), { recursive: true })
    const outside = join(scratch, 'Private')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'diary.txt'), 'a private line')
    writeFileSync(join(folder, 'tests', 'sample.txt'), 'fixture text')
    writeFileSync(join(folder, 'plugin.json'), JSON.stringify({ name: 'Reader', description: 'd', version: '1.0.0', author: 'Plugin Creator', sdk_version: '1.8', entry: { module: 'reader', class: 'Reader' }, permissions: ['tools', 'filesystem', 'network'] }))
    writeFileSync(join(folder, 'reader', '__init__.py'), READER(outside))
    const list = [
      { tool: 'read_fixture', args: {}, returns: 'fixture text' },
      { tool: 'read_private', args: {}, contains: 'private' },
      { tool: 'ping_local', args: {}, returns: 'sent' }
    ]
    writeFileSync(join(folder, 'tests', 'cases.json'), JSON.stringify({ cases: list }))
    const run = await mined.runMinedTests(folder, cases.declaredTests(folder), ['tools', 'filesystem', 'network'])
    expect(run.passed).toBe(1)
    expect(run.failed).toEqual([
      { tool: 'read_private', why: expect.stringMatching(/^it now reaches read .*private$/i) },
      { tool: 'ping_local', why: 'it now reaches domain localhost' }
    ])
  }, 90_000)
})

describe('mined tests described to a rebuild', () => {
  it('name websites and programs but never a folder of the user’s', () => {
    const secret = join(homedir(), 'Documents', 'Priya medical')
    const described = mined.describeTests([
      { tool: 'save', kind: 'effects', allowed: [['write', secret], ['write', join(secret, 'more')], ['domain', 'example.com'], ['read', 'D:\\Clients\\Acme']], samples: [] }
    ])
    expect(described).toEqual(["save reaches only: domain example.com, write 2 folders of the user's, read a folder of the user's"])
    expect(described.join()).not.toMatch(/Priya|Clients|Acme|Documents|~/)
  })
})
