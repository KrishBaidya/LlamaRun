import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Each test file gets its own empty app data folder (what app.getPath returns in tests/fakes/electron.ts).
process.env.LLAMARUN_TEST_USERDATA = mkdtempSync(join(tmpdir(), 'llamarun-test-data-'))

// Tests never read or write the user's real shared skills folder (~/.agents/skills): each file gets an
// empty one unless it sets its own. Otherwise results and timing depend on what the user has installed.
process.env.LLAMARUN_SKILLS_DIR ??= mkdtempSync(join(tmpdir(), 'llamarun-test-skills-'))

// Nor the real Claude skills folder (~/.claude/skills), which skills are read from too.
process.env.LLAMARUN_CLAUDE_SKILLS_DIR ??= mkdtempSync(join(tmpdir(), 'llamarun-test-claude-skills-'))
