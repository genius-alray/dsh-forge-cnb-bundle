/**
 * The CNB diff, file, and commit reads: one unified patch from `compare.files[]`, a file's text, the commit
 * list, and the merge base.
 *
 * CNB has no diff endpoint (`GET /pulls/{n}/diff` is a 404) and `/pulls/{n}/files` is unusable for paths: its
 * `filename` is a basename, and for a rename it is the *old* basename. Every path here therefore comes from
 * `GET /{repo}/-/git/compare/{base}...{head}`, whose `files[].path` is the full path. CNB's per-file `patch`
 * is bare hunks, so this module prepends the `diff --git` and `---`/`+++` headers Git's own patch format
 * requires, leaving the hunks byte-for-byte as CNB recorded them.
 *
 * Contract points that shaped the code:
 *
 * - `diff` must describe exactly the requested head. CNB's compare is cheap but not free, so the head is
 *   confirmed with one `pull` read first; a moved head is `stale`, never a patch of another commit.
 * - `diff`'s `base` argument is the `baseSha` the registry recorded with `headSha` (research §8.8). Using it
 *   saves nothing on CNB because compare is always merge-base-to-head, but the registry hands it over, so it
 *   is used when present and the merge request's own `base.sha` is the fallback.
 * - No partial patch: more than `maxFiles` changed files is `too-large`, because a truncated patch would
 *   apply cleanly and be wrong.
 */

import type {
  ChangeRequestRef,
  ForgeCommit,
  ForgeCommitList,
  ForgeFailure,
} from '@deepseek-ai/dsh-experimental-forge'

import { asForgeFailure } from './api/failure.js'
import type { CnbApi } from './api/port.js'
import type { CnbCommit, CnbCompare, CnbCompareFile, CnbPull } from './api/types.js'
import { repositorySlug } from './identity.js'

/** Mode Git writes for a regular file; CNB sends `"0"` for a delete. */
const DEFAULT_MODE = '100644'

/** Inputs the diff reader needs from the provider; `index.ts` supplies the same token path readiness uses. */
export interface DiffReaderOptions {
  /** Build the transport for a resolved token. */
  readonly apiForToken: (token: string) => CnbApi
  /** Resolve the token for one host, exactly as `readiness` does. */
  readonly resolveToken: (host: string) => Promise<string | undefined>
  /** Most changed files one patch may assemble. */
  readonly maxFiles: number
}

/** The reads this ticket adds. */
export interface DiffReader {
  /** One unified patch describing `headSha`, or `stale` once the merge request's head moved. */
  diff(ref: ChangeRequestRef, headSha: string, signal: AbortSignal, base?: string): Promise<string | ForgeFailure>

  /** One unified patch from `base` to `head`, confirming the head the comparison names. */
  compare(ref: ChangeRequestRef, base: string, head: string, signal: AbortSignal): Promise<string | ForgeFailure>

  /** The merge base of `base` and `head`, read from the compare response. */
  mergeBase(ref: ChangeRequestRef, base: string, head: string, signal: AbortSignal): Promise<string | ForgeFailure>

  /** The text of `path` at `commit`, decoded by the transport, or a failure when CNB returned no body. */
  fileText(ref: ChangeRequestRef, commit: string, path: string, signal: AbortSignal): Promise<string | ForgeFailure>

  /** The merge request's commits, oldest first, at its current head. */
  commits(ref: ChangeRequestRef, signal: AbortSignal): Promise<ForgeCommitList | ForgeFailure>
}

/** An empty CNB string means "absent"; the diff headers want a path, not `""`. */
function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed
}

/** Abort-shaped failures are the caller's cancellation, never a `ForgeFailure` the caller should see. */
function rethrowIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return
  throw signal.reason instanceof Error ? signal.reason : new Error('forge-cnb: the read was cancelled')
}

/** The mode Git would write for this file; CNB reports `"0"` for a delete and may omit it. */
function modeOf(file: CnbCompareFile): string {
  const mode = nonEmpty(file.mode)
  return mode !== undefined && /^[0-7]{6}$/.test(mode) ? mode : DEFAULT_MODE
}

/**
 * Commits per page; CNB's maximum. Every page is read, because the contract promises that a truncated list is
 * the *oldest* commits: stopping after the first page of a newest-first endpoint would hand back the newest.
 */
const COMMIT_PAGE = { pageSize: 100 } as const

/** The first line of a commit message, as the contract's title. */
function titleOf(message: string | undefined): string {
  const first = (message ?? '').split(/\r?\n/)[0]?.trim()
  return first ?? ''
}

/** One CNB commit as the contract's commit. A root commit has no first parent. */
function commitOf(commit: CnbCommit): ForgeCommit {
  return {
    sha: commit.sha,
    parent: nonEmpty(commit.parents?.[0]?.sha) ?? null,
    title: titleOf(commit.commit.message),
    // The recorded commit carries the same name in both places; the login is the fallback when it does not.
    author: nonEmpty(commit.commit.author?.name) ?? nonEmpty(commit.author?.username) ?? null,
    authoredAt: nonEmpty(commit.commit.author?.date) ?? nonEmpty(commit.commit.committer?.date) ?? '',
  }
}

/**
 * The list oldest first, as the contract requires.
 *
 * CNB lists commits newest first (the recorded compare history is ordered that way). Adjacent parent links
 * decide the direction, so a one-commit page or an unrelated pair is left exactly as CNB sent it rather than
 * reversed on a guess.
 */
function oldestFirst(commits: readonly CnbCommit[]): readonly CnbCommit[] {
  for (let index = 0; index + 1 < commits.length; index += 1) {
    const first = commits[index]
    const second = commits[index + 1]
    if (first === undefined || second === undefined) break
    if (nonEmpty(first.parents?.[0]?.sha) === second.sha) return [...commits].reverse()
    if (nonEmpty(second.parents?.[0]?.sha) === first.sha) return commits
  }
  return commits
}

/** A merge request whose head is no longer the requested commit; the caller should read again. */
function stale(ref: ChangeRequestRef, headSha: string, actual: string): ForgeFailure {
  return {
    code: 'stale',
    message: `CNB merge request ${ref.number} is now at ${actual}, not ${headSha}; read the diff again at the new head`,
  }
}

/** Too many changed files for one honest patch. */
function tooLarge(count: number, maxFiles: number): ForgeFailure {
  return {
    code: 'too-large',
    message: `CNB reports ${count} changed files, more than maxFiles (${maxFiles}); no partial patch is assembled`,
  }
}

/**
 * One file's `diff --git` section: the `diff --git` line, the status-specific headers, and CNB's hunks.
 *
 * CNB sends no `index` line and no `similarity index`, so the section is what Git needs to apply the change
 * rather than a byte-identical copy of Git's own output. A rename or copy without hunks is pure metadata and
 * carries headers only. An `add`, `delete`, or `modify` without hunks is CNB's only signal for a binary file
 * (research §5/§6.4: no `Binary files` marker, nothing else to tell it apart), so Git's marker line goes in
 * place of the body.
 */
function filePatch(file: CnbCompareFile): string {
  const path = file.path
  const status = file.status
  const previous = nonEmpty(file.previous_filename)
  // Only a rename or copy moves the file: their old side is `previous_filename`, which is a full path.
  const moved = (status === 'rename' || status === 'copy') && previous !== undefined
  const oldPath = moved ? previous : path
  const lines = [`diff --git a/${oldPath} b/${path}`]
  if (status === 'add') lines.push(`new file mode ${modeOf(file)}`)
  if (status === 'delete') lines.push(`deleted file mode ${modeOf(file)}`)
  if (status === 'rename') lines.push(`rename from ${oldPath}`, `rename to ${path}`)
  if (status === 'copy') lines.push(`copy from ${oldPath}`, `copy to ${path}`)

  const oldName = status === 'add' ? '/dev/null' : `a/${oldPath}`
  const newName = status === 'delete' ? '/dev/null' : `b/${path}`
  const hunks = file.patch ?? ''
  if (hunks.trim().length === 0) {
    if (!moved) lines.push(`Binary files ${oldName} and ${newName} differ`)
    return `${lines.join('\n')}\n`
  }

  lines.push(`--- ${oldName}`, `+++ ${newName}`)
  return `${lines.join('\n')}\n${hunks.endsWith('\n') ? hunks : `${hunks}\n`}`
}

/**
 * Join CNB's per-file patches into one unified patch.
 *
 * @param compare the recorded compare response.
 * @param maxFiles most files one patch may describe.
 * @returns the patch, or `too-large` before any of it is built.
 */
function patchOf(compare: CnbCompare, maxFiles: number): string | ForgeFailure {
  const files = compare.files ?? []
  if (files.length > maxFiles) return tooLarge(files.length, maxFiles)
  return files.map(filePatch).join('')
}

/** Build the reader the provider wires into `diff`. */
export function createDiffReader(options: DiffReaderOptions): DiffReader {
  const { apiForToken, resolveToken, maxFiles } = options

  /** Build (or report) the transport for one host, resolving the token once per read. */
  async function apiFor(host: string): Promise<CnbApi | ForgeFailure> {
    let token: string | undefined
    try {
      token = await resolveToken(host)
    } catch (error) {
      return asForgeFailure(error)
    }
    if (token === undefined || token.trim().length === 0) {
      return {
        code: 'unauthenticated',
        message: `No CNB token is configured for ${host}; run \`cnb login\` or set the token environment variable`,
      }
    }
    return apiForToken(token)
  }

  /** Separate a resolved transport from the failure token resolution reported instead. */
  function isFailure(value: CnbApi | ForgeFailure): value is ForgeFailure {
    return typeof (value as ForgeFailure).code === 'string'
  }

  /** Read the merge request's single-PR object, or the transport failure. */
  async function readPull(
    api: CnbApi,
    slug: string,
    number: number,
    signal: AbortSignal,
  ): Promise<CnbPull | ForgeFailure> {
    try {
      return await api.pull(slug, number, signal)
    } catch (error) {
      rethrowIfAborted(signal)
      return asForgeFailure(error)
    }
  }

  /** Read the merge request's commits (every page, so a truncated list is still the oldest), or a failure. */
  async function readCommits(
    api: CnbApi,
    slug: string,
    number: number,
    signal: AbortSignal,
  ): Promise<{ readonly items: readonly CnbCommit[]; readonly total: number | null; readonly truncated: boolean }
    | ForgeFailure> {
    try {
      return await api.pullCommits(slug, number, COMMIT_PAGE, signal)
    } catch (error) {
      rethrowIfAborted(signal)
      return asForgeFailure(error)
    }
  }

  /** Read the comparison, turning a transport failure into the contract's vocabulary. */
  async function readCompare(
    api: CnbApi,
    slug: string,
    base: string,
    head: string,
    signal: AbortSignal,
  ): Promise<CnbCompare | ForgeFailure> {
    try {
      return await api.compare(slug, base, head, signal)
    } catch (error) {
      rethrowIfAborted(signal)
      return asForgeFailure(error)
    }
  }

  return {
    async diff(ref, headSha, signal, base) {
      const host = ref.repository.host.trim().toLowerCase()
      const slug = repositorySlug(ref.repository)
      const api = await apiFor(host)
      if (isFailure(api)) return api

      const pull = await readPull(api, slug, ref.number, signal)
      if ('code' in pull) return pull
      if (pull.head.sha !== headSha) return stale(ref, headSha, pull.head.sha)

      const from = nonEmpty(base) ?? pull.base.sha
      const compare = await readCompare(api, slug, from, headSha, signal)
      if ('code' in compare) return compare
      const head = compare.head_commit?.sha
      if (head !== undefined && head !== headSha) return stale(ref, headSha, head)
      return patchOf(compare, maxFiles)
    },

    async compare(ref, base, head, signal) {
      const host = ref.repository.host.trim().toLowerCase()
      const slug = repositorySlug(ref.repository)
      const api = await apiFor(host)
      if (isFailure(api)) return api

      const compare = await readCompare(api, slug, base, head, signal)
      if ('code' in compare) return compare
      const named = compare.head_commit?.sha
      if (named !== undefined && named !== head) return stale(ref, head, named)
      return patchOf(compare, maxFiles)
    },

    async mergeBase(ref, base, head, signal) {
      const host = ref.repository.host.trim().toLowerCase()
      const slug = repositorySlug(ref.repository)
      const api = await apiFor(host)
      if (isFailure(api)) return api

      // CNB has no merge-base-only endpoint: `base_commit` merely echoes the argument (research §2 #15), so the
      // only honest source is `merge_base_commit`.
      const compare = await readCompare(api, slug, base, head, signal)
      if ('code' in compare) return compare
      const mergeBase = nonEmpty(compare.merge_base_commit?.sha)
      return mergeBase ?? {
        code: 'unavailable',
        message: `CNB named no merge base for ${base} and ${head} in ${slug}`,
      }
    },

    async fileText(ref, commit, path, signal) {
      const host = ref.repository.host.trim().toLowerCase()
      const slug = repositorySlug(ref.repository)
      const api = await apiFor(host)
      if (isFailure(api)) return api

      let content: { readonly type: string; readonly text: string }
      try {
        // The transport base64-decodes the recorded body; this read never re-decodes it.
        content = await api.contents(slug, path, commit, signal)
      } catch (error) {
        rethrowIfAborted(signal)
        return asForgeFailure(error)
      }
      // An empty blob is a legitimate empty file and must read as "". CNB answers a directory with a `dir`
      // body that also carries no content, so the entry type — not the text length — decides.
      if (content.type === 'blob') return content.text
      return {
        code: 'not-found',
        message: `CNB returned a ${JSON.stringify(content.type || 'non-blob')} entry for ${path} at ${commit} `
          + `in ${slug}, not a file`,
      }
    },

    async commits(ref, signal) {
      const host = ref.repository.host.trim().toLowerCase()
      const slug = repositorySlug(ref.repository)
      const api = await apiFor(host)
      if (isFailure(api)) return api

      // The head is the merge request's, not the newest listed commit: `headSha` must name the commit the list
      // ends with, and a list the host truncated still needs one.
      const pull = await readPull(api, slug, ref.number, signal)
      if ('code' in pull) return pull

      const page = await readCommits(api, slug, ref.number, signal)
      if ('code' in page) return page
      return {
        headSha: pull.head.sha,
        commits: oldestFirst(page.items).map(commitOf),
        truncated: page.truncated || (page.total !== null && page.total > page.items.length),
      }
    },
  }
}
