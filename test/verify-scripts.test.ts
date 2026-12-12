import { execFile, type ExecException } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import type { CompilerOptions, Diagnostic } from 'typescript'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

/**
 * Guards for the `scripts/verify-*.mjs` real-machine CLIs.
 *
 * Those CLIs are neither type-checked (`allowJs` without `checkJs`) nor imported by any test, so a helper extracted
 * into `scripts/lib/cnb-verify.mjs` can be used without being imported — and the breakage only shows up on the real
 * machine, after the plan is printed, because `readToken` runs first (`verify-write`/`verify-threads` kept referencing
 * `TOKEN_FILE` after df5dabf deleted the local declaration, and only crashed once a token existed). Two guards:
 *
 *   1. a static one: run `tsc`'s checker over `scripts/**` with `checkJs` and reject unresolved identifiers
 *      (TS2304). It needs no token, no network and no `lib/` build, and it is what catches that exact regression;
 *   2. a runtime one: run every token-gated CLI in a child process whose `HOME`/`XDG_*` point at an empty temp dir,
 *      so no token exists, and assert the documented failure: exit 1 with `<tool>: cannot read …; run `cnb login`
 *      first` and never an uncaught error, a stack frame, or an `internal error`. This also proves the scripts fail
 *      before any network call instead of hanging.
 *
 * The runtime guard alone cannot see the `TOKEN_FILE` regression: with no token the script exits inside
 * `readToken`, long before the plan line that referenced it. Hence guard 1; keep both.
 *
 * `verify-actions` is not spawned (its no-flag path returns 2 at the `--live` acknowledgement, before the token is
 * read, so a no-token run proves nothing about its plumbing, and it is a one-shot merge script). `verify-home` is not
 * token-gated either — it builds this package and boots dsh — so it is run with `DSH_BIN` pointing nowhere to pin
 * its failure report instead. Both carve-outs are themselves asserted below.
 */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPTS_DIR = join(REPO_ROOT, 'scripts')

/**
 * The scripts import the gitignored build, like the `verify:*` npm scripts, which build first. On a checkout without
 * `npm run build` the runtime suite below skips (it would only report ERR_MODULE_NOT_FOUND); the static checker runs
 * either way, so the missing-import regression is still guarded.
 */
const BUILT_LIB = join(REPO_ROOT, 'lib', 'api', 'http.js')

/** The two scripts the no-token loop excludes; the reasons are in the header comment above. */
const NOT_TOKEN_GATED = new Set(['verify-actions.mjs', 'verify-home.mjs'])

interface RunResult {
  /** the exit status, or `null` when the child was killed (e.g. the timeout fired) */
  code: number | null
  killed: boolean
  signal: string | null
  stdout: string
  stderr: string
}

/** Run one script the way `npm run verify:*` would, but with a controlled environment. */
function runScript(file: string, env: NodeJS.ProcessEnv): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [join(SCRIPTS_DIR, file)],
      { cwd: REPO_ROOT, env, encoding: 'utf8', timeout: 20_000, maxBuffer: 4 * 1024 * 1024 },
      (error: ExecException | null, stdout: string, stderr: string) => {
        resolve({
          code: typeof error?.code === 'number' ? error.code : null,
          killed: error?.killed === true,
          signal: error?.signal ?? null,
          stdout,
          stderr,
        })
      },
    )
  })
}

/** A `HOME` with no `~/.cnb/token`; `CNB_API_ENDPOINT` is a closed port so a broken script cannot reach cnb.cool. */
function emptyHomeEnv(root: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: root,
    XDG_CONFIG_HOME: join(root, '.config'),
    XDG_DATA_HOME: join(root, '.local', 'share'),
    XDG_CACHE_HOME: join(root, '.cache'),
    XDG_STATE_HOME: join(root, '.local', 'state'),
    CNB_TOKEN_FILE: join(root, '.cnb', 'token'),
    CNB_TOKEN: '',
    CNB_API_ENDPOINT: 'http://127.0.0.1:9',
    DSH_VERIFY_HOME: join(root, 'verify-home'),
    // A leftover opt-in from the caller must not change the expected failure here.
    PROBE_REQUIRE_CNB: '',
  }
}

/** What a clean, human-readable failure must never look like. */
function expectNoUncaughtFailure(result: RunResult): void {
  expect(result.killed, 'the script hung instead of failing fast').toBe(false)
  expect(result.signal, 'the script hung instead of failing fast').toBe(null)
  expect(result.stderr).not.toMatch(/\b(ReferenceError|TypeError|SyntaxError|RangeError)\b/)
  expect(result.stderr).not.toMatch(/^\s+at\s/m)
  expect(result.stderr).not.toContain('internal error')
  expect(result.stderr).not.toContain('ERR_MODULE_NOT_FOUND')
}

async function withTempDir(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-verify-scripts-'))
  try {
    await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

describe('the shared verify-script plumbing is imported, not assumed', () => {
  const ts = createRequire(import.meta.url)('typescript') as typeof import('typescript')

  /** Every unresolved identifier in `scripts/**`, as `path:line message`, over the files it read. */
  function unresolvedIdentifiers(): { files: string[]; problems: string[] } {
    const options: CompilerOptions = {
      target: ts.ScriptTarget.ES2023,
      lib: ['ES2023'],
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      types: ['node'],
      typeRoots: [join(REPO_ROOT, 'node_modules', '@types')],
      allowJs: true,
      checkJs: true,
      noEmit: true,
      strict: true,
      skipLibCheck: true,
      forceConsistentCasingInFileNames: true,
    }
    const files = ts.sys.readDirectory(SCRIPTS_DIR, ['.mjs'])
    const program = ts.createProgram(files, options)
    const format = (diagnostic: Diagnostic): string => {
      const where = diagnostic.file === undefined
        ? '<global>'
        : `${relative(REPO_ROOT, diagnostic.file.fileName)}:${diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1}`
      return `${where} ${ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')}`
    }
    return {
      files: files.map((file) => relative(REPO_ROOT, file)),
      problems: ts.getPreEmitDiagnostics(program)
        // TS2304 is "Cannot find name": the identifier was used but neither declared, imported, nor a known global.
        .filter((diagnostic) => diagnostic.code === 2304)
        .map(format),
    }
  }

  it('has no identifier that is used without being declared or imported', async () => {
    // e.g. `TOKEN_FILE` in verify-write/verify-threads after df5dabf extracted it into lib/cnb-verify.mjs.
    const { files, problems } = unresolvedIdentifiers()
    // The checker must have read every script and shared library; an empty program would pass this test vacuously.
    const onDisk = (await readdir(SCRIPTS_DIR, { recursive: true }))
      .map((entry) => join('scripts', String(entry)))
      .filter((entry) => entry.endsWith('.mjs'))
    expect(files.sort()).toEqual(onDisk.sort())
    expect(files).toEqual(expect.arrayContaining(['scripts/verify-write.mjs', 'scripts/lib/cnb-verify.mjs']))
    expect(problems).toEqual([])
  })
})

describe.skipIf(!existsSync(BUILT_LIB))('every verify script fails cleanly before it can reach the network', () => {
  async function tokenScripts(): Promise<string[]> {
    const entries = await readdir(SCRIPTS_DIR)
    return entries
      .filter((entry) => entry.startsWith('verify-') && entry.endsWith('.mjs'))
      .filter((entry) => !NOT_TOKEN_GATED.has(entry))
      .sort()
  }

  it('covers the token-gated scripts and knows about the two carve-outs', async () => {
    const scripts = await tokenScripts()
    expect(scripts).toEqual([
      'verify-activity.mjs',
      'verify-diff.mjs',
      'verify-review.mjs',
      'verify-snapshot.mjs',
      'verify-threads.mjs',
      'verify-viewer.mjs',
      'verify-write.mjs',
    ])
  })

  it('reports a missing token with the shared `run cnb login first` message, never a stack trace', async () => {
    const scripts = await tokenScripts()
    for (const script of scripts) {
      await withTempDir(async (root) => {
        const result = await runScript(script, emptyHomeEnv(root))
        // Nothing may be written to stdout before the token is known: the plan is printed only after readToken.
        expect(result.stdout, `${script} printed to stdout before it had a token`).toBe('')
        expect(result.code, `${script} exit: ${result.stderr}`).toBe(1)
        expect(result.stderr).toContain('cannot read ')
        expect(result.stderr).toContain(join(root, '.cnb', 'token'))
        expect(result.stderr).toContain('run `cnb login` first')
        expectNoUncaughtFailure(result)
      })
    }
  }, 30_000)

  it('skips verify-actions because its `--live` acknowledgement returns 2 before the token is read', async () => {
    const source = await readFile(join(SCRIPTS_DIR, 'verify-actions.mjs'), 'utf8')
    // The carve-out is only valid while the acknowledgement guard precedes readToken; assert the source ordering.
    expect(source.indexOf('if (!LIVE)')).toBeGreaterThan(-1)
    expect(source.indexOf('if (!LIVE)')).toBeLessThan(source.indexOf('readToken(fail)'))
  })

  it('verify-home is not token-gated: a missing dsh binary fails its first stage with a readable report', async () => {
    await withTempDir(async (root) => {
      const result = await runScript('verify-home.mjs', {
        ...emptyHomeEnv(root),
        DSH_BIN: join(root, 'no-such-dsh'),
      })
      expect(result.code, result.stderr).toBe(1)
      expect(result.stderr).toContain('FAIL stage=create-profile')
      expect(result.stderr).toContain('ENOENT')
      expectNoUncaughtFailure(result)
    })
  }, 30_000)
})
