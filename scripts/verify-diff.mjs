#!/usr/bin/env node
/**
 * npm run verify:diff — prove the synthesized patch against the real host and real Git.
 *
 * This is ticket 03's real-machine acceptance check. It boots no DSH home and writes no profile: it imports
 * the built provider, reads merge request #1 of `alray-lab/dsh-lab` live, asks for the unified patch, and then
 * checks the patch the way a reader would — with `git`:
 *
 *   1. read     the merge request's head, its base sha, the merge base (from the compare response), and the
 *               patch `provider.diff` assembles at that head.
 *   2. clone    `https://cnb.cool/alray-lab/dsh-lab` into a throwaway directory, authenticating the clone with
 *               the token `cnb login` stored, sent as `http.extraHeader` (never on the command line, never in a
 *               URL, never printed).
 *   3. apply    check out the merge-base tree, `git apply --index` the patch, and read `git write-tree`.
 *   4. compare  the written tree with `git rev-parse <headSha>^{tree}`. Equal tree hashes mean the patch
 *               describes every change between the merge base and the head — the ticket's hard criterion.
 *   5. text     read one real file from the clone at the head commit and compare it with `provider.fileText`.
 *
 * The script is deliberately outside `npm test`: it needs the network and a live credential. The throwaway
 * clone is removed in a `finally`, so a failed run leaves nothing behind.
 *
 * Environment:
 *   CNB_VERIFY_PR        merge request number to read (default: 1)
 *   CNB_VERIFY_REPO      `owner/name` to read (default: alray-lab/dsh-lab)
 *   CNB_VERIFY_FILE      file whose live text is compared (default: the patch's first readable path)
 *   CNB_API_ENDPOINT     OpenAPI base URL (default: https://api.cnb.cool)
 *   CNB_TOKEN_FILE       token file (default: ~/.cnb/token)
 *   CNB_VERIFY_KEEP=1    keep the throwaway clone, for inspection
 */

import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { createProvider } from '../lib/provider.js'
import { changeRequestKey } from '@deepseek-ai/dsh-experimental-forge'

const ENDPOINT = process.env.CNB_API_ENDPOINT?.trim() || 'https://api.cnb.cool'
const TOKEN_FILE = process.env.CNB_TOKEN_FILE?.trim() || join(homedir(), '.cnb', 'token')
const NUMBER = Number(process.env.CNB_VERIFY_PR ?? '1')
const SLUG = process.env.CNB_VERIFY_REPO?.trim() || 'alray-lab/dsh-lab'
const KEEP = process.env.CNB_VERIFY_KEEP === '1'
const OVERRIDE_FILE = process.env.CNB_VERIFY_FILE?.trim()
const CLONE_URL = `https://cnb.cool/${SLUG}.git`

const [OWNER = '', NAME = ''] = SLUG.split('/')
const REPOSITORY = { forge: 'cnb', host: 'cnb.cool', owner: OWNER, name: NAME }
const REF = { repository: REPOSITORY, number: NUMBER }

/** Fail loudly with one line; a failed acceptance run must never look like a pass. */
function fail(message) {
  process.stderr.write(`verify:diff: ${message}\n`)
  process.exit(1)
}

/** Read the access token the way `cnb login` stores it; never print it. */
async function readToken() {
  let document
  try {
    document = JSON.parse(await readFile(TOKEN_FILE, 'utf8'))
  } catch (error) {
    fail(`cannot read ${TOKEN_FILE}: ${error.code ?? error.message}; run \`cnb login\` first`)
  }
  const token = document?.auths?.['cnb.cool']?.access_token
  if (typeof token !== 'string' || token.trim().length === 0) {
    fail(`${TOKEN_FILE} has no auths["cnb.cool"].access_token; run \`cnb login\` first`)
  }
  return token.trim()
}

/**
 * Run one git command in the clone, with the token sent as an HTTP header.
 *
 * The header goes in through Git's environment-driven config (`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_0`,
 * `GIT_CONFIG_VALUE_0`, Git 2.31+) instead of `-c` on the command line, so the token never appears in the
 * process arguments other local users can read.
 *
 * @param args git arguments.
 * @param options `allowFailure` keeps a non-zero exit from ending the run.
 * @returns the command's stdout, trimmed.
 */
function git(args, options = {}) {
  const result = spawnSync(
    'git',
    args,
    {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'http.extraHeader',
        GIT_CONFIG_VALUE_0: `Authorization: Bearer ${options.token ?? ''}`,
      },
    },
  )
  if (result.error !== undefined) fail(`cannot run git: ${result.error.message}`)
  if (result.status !== 0 && options.allowFailure !== true) {
    fail(`git ${args.join(' ')} failed (exit ${result.status}):\n${result.stderr ?? ''}`)
  }
  return {
    status: result.status,
    stdout: (result.stdout ?? '').trim(),
    raw: result.stdout ?? '',
    stderr: (result.stderr ?? '').trim(),
  }
}

/** How many files the patch touches, read from its own `diff --git` headers. */
function patchFileCount(patch) {
  return patch.split('\n').filter((line) => line.startsWith('diff --git ')).length
}

/** The first path in the patch whose new side exists, i.e. not a delete. */
function readablePathOf(patch) {
  for (const line of patch.split('\n')) {
    if (!line.startsWith('+++ ')) continue
    const name = line.slice(4).trim()
    if (name === '/dev/null') continue
    return name.startsWith('b/') ? name.slice(2) : name
  }
  return undefined
}

async function main() {
  const token = await readToken()
  const provider = createProvider({
    hosts: ['cnb.cool'],
    tokenEnv: 'CNB_TOKEN',
    apiEndpoint: ENDPOINT,
    // Below the registry's own 30 000 ms fetch deadline, so this inner bound fires first.
    fetchTimeoutMs: 20_000,
    snapshotBatchSize: 4,
    briefBatchSize: 8,
    maxReviewThreads: 500,
    maxFiles: 3_000,
    // No DSH home: the token is the file `cnb login` writes, and nothing else is consulted.
    resolveToken: async () => token,
  })
  const signal = AbortSignal.timeout(60_000)

  process.stdout.write(`verify:diff: reading ${SLUG} #${NUMBER} from ${ENDPOINT}\n`)

  // 1. read the merge request, the merge base, and the patch.
  const results = await provider.fetch([REF], signal)
  const snapshot = results.get(changeRequestKey(REF))
  if (snapshot === undefined) fail('the provider returned no snapshot for the requested merge request')
  if (typeof snapshot.code === 'string') fail(`the snapshot read failed: ${snapshot.code}: ${snapshot.message}`)
  const headSha = snapshot.headSha
  const baseSha = snapshot.baseSha
  process.stdout.write(`verify:diff: head ${headSha} base ${baseSha}\n`)

  const mergeBase = await provider.mergeBase(REF, baseSha, headSha, signal)
  if (typeof mergeBase !== 'string') fail(`mergeBase failed: ${mergeBase.code}: ${mergeBase.message}`)

  const patch = await provider.diff(REF, headSha, signal, baseSha)
  if (typeof patch !== 'string') fail(`diff failed: ${patch.code}: ${patch.message}`)
  const files = patchFileCount(patch)
  process.stdout.write(`verify:diff: merge base ${mergeBase}; patch ${patch.length} bytes over ${files} file(s)\n`)
  if (patch.length === 0) fail('the patch is empty; a merge request with no changes cannot prove the synthesis')

  // 2. clone with the token in a header, never in the URL or argv of a printed command.
  const root = await mkdtemp(join(tmpdir(), 'verify-diff-'))
  const checkout = join(root, 'repo')
  try {
    git(['clone', '--quiet', '--no-checkout', CLONE_URL, checkout], { token })
    git(['-C', checkout, 'checkout', '--quiet', '--detach', mergeBase], { token })
    process.stdout.write(`verify:diff: clone at merge-base tree ${mergeBase}\n`)

    // 3. apply the patch to the merge-base tree and write the resulting tree.
    const patchFile = join(root, 'synthesized.patch')
    await writeFile(patchFile, patch)
    const applied = git(['-C', checkout, 'apply', '--index', '--verbose', patchFile], { token, allowFailure: true })
    if (applied.status !== 0) {
      fail(`git apply rejected the synthesized patch (exit ${applied.status}):\n${applied.stderr}\n`
        + `--- patch ---\n${patch}`)
    }
    const written = git(['-C', checkout, 'write-tree'], { token }).stdout
    const expected = git(['-C', checkout, 'rev-parse', `${headSha}^{tree}`], { token }).stdout

    process.stdout.write(`verify:diff: written tree  ${written}\n`)
    process.stdout.write(`verify:diff: head tree     ${expected}\n`)
    if (written !== expected) {
      fail(`tree hashes differ: the patch does not describe every change between ${mergeBase} and ${headSha}`)
    }

    // 4. one real file's live text must equal the clone's content at the same commit.
    const path = OVERRIDE_FILE ?? readablePathOf(patch)
    if (path === undefined) fail('the patch names no readable file to compare the live text of')
    const text = await provider.fileText(REF, headSha, path, signal)
    if (typeof text !== 'string') fail(`fileText failed for ${path}: ${text.code}: ${text.message}`)
    const cloned = git(['-C', checkout, 'show', `${headSha}:${path}`], { token }).raw
    process.stdout.write(`verify:diff: fileText ${path} ${text.length} bytes, clone ${cloned.length} bytes\n`)
    if (text !== cloned) fail(`fileText of ${path} does not match the clone's content at ${headSha}`)

    process.stdout.write(`\nverify:diff: OK — patch applies cleanly and reproduces the head tree\n`)
    process.stdout.write(`  merge base      ${mergeBase}\n`)
    process.stdout.write(`  head            ${headSha}\n`)
    process.stdout.write(`  written tree    ${written}\n`)
    process.stdout.write(`  head tree       ${expected}\n`)
    process.stdout.write(`  files in patch  ${files}\n`)
    return 0
  } finally {
    if (KEEP) process.stdout.write(`verify:diff: kept ${root}\n`)
    else await rm(root, { recursive: true, force: true })
  }
}

try {
  process.exitCode = await main()
} catch (error) {
  fail(`unexpected failure: ${error?.stack ?? String(error)}`)
}
