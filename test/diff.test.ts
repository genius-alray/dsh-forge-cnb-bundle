import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import type {
  ChangeRequestRef,
  ForgeCommitList,
  ForgeFailure,
} from '@deepseek-ai/dsh-experimental-forge'

import type {
  CnbCommit,
  CnbCompare,
  CnbCompareFile,
  CnbPull,
} from '../src/api/types.ts'
import { createProvider, type ProviderDeps } from '../src/provider.ts'
import { FakeCnbApi, type FakeCnbApiOptions, raiseForgeFailure } from './support/fake-cnb-api.ts'

const FIXTURES = new URL('./fixtures/', import.meta.url)

/** A fixture is a recorded response; tests never edit one. */
async function fixture<T>(name: string): Promise<T> {
  return JSON.parse(await readFile(new URL(name, FIXTURES), 'utf8')) as T
}

const REPOSITORY = { forge: 'cnb', host: 'cnb.cool', owner: 'alray-lab', name: 'dsh-lab' } as const

/** The sandbox merge request every recording was taken against. */
const REF: ChangeRequestRef = { repository: REPOSITORY, number: 1 }

/** PR #1's recorded head, the commit `pull-1.json` and the compare recordings name. */
const HEAD = 'b7fe22b261993a2c02c0529f496f9895c86ec246'

const signal = () => new AbortController().signal

/** Build the provider the way `index.ts` does, against one fake transport. */
function providerWith(api: FakeCnbApi, overrides: Partial<ProviderDeps> = {}) {
  return createProvider({
    hosts: ['cnb.cool'],
    tokenEnv: 'CNB_TOKEN',
    apiEndpoint: 'https://api.cnb.cool',
    fetchTimeoutMs: 1_000,
    snapshotBatchSize: 4,
    briefBatchSize: 8,
    maxReviewThreads: 500,
    maxFiles: 3_000,
    resolveToken: async () => 'token',
    createApi: () => api,
    ...overrides,
  })
}

/** A transport whose `pull` and `compare` answer from a recording, and everything else is unrecorded. */
function recordedApi(
  pull: CnbPull,
  compare: CnbCompare | ((base: string, head: string) => CnbCompare),
  extra: FakeCnbApiOptions = {},
): FakeCnbApi {
  return new FakeCnbApi({
    routes: { ...extra.routes, pull },
    handlers: {
      compare: async (_signal, _slug, base: string, head: string) =>
        typeof compare === 'function' ? compare(base, head) : compare,
      ...extra.handlers,
    },
  })
}

/** PR #1's recorded merge request, re-pointed at another head and base commit. */
async function pullAt(headSha: string, baseSha = '0da1ecd21f27cda93a53c725ae4133d1d2300745'): Promise<CnbPull> {
  const pull = await fixture<CnbPull>('pull-1.json')
  return { ...pull, head: { ...pull.head, sha: headSha }, base: { ...pull.base, sha: baseSha } }
}

/** Diff the compare's own head, so the pull read and the compare agree as they do live. */
async function diffOf(compare: CnbCompare): Promise<string | ForgeFailure> {
  const headSha = compare.head_commit?.sha ?? HEAD
  return await providerWith(recordedApi(await pullAt(headSha), compare)).diff(REF, headSha, signal())
}

/**
 * A compare response with zero or one changed file.
 *
 * The shapes are copied from the recorded compares; CNB has no live recording of `modify`, `copy`, a binary
 * delete, or an empty file list (research §5 records add/delete/rename/binary only), so a scenario that needs
 * one builds it here rather than inventing a "recorded" fixture.
 */
function compareWith(file?: Partial<CnbCompareFile> & { readonly path: string; readonly status: string }): CnbCompare {
  return {
    base_commit: { sha: '0da1ecd21f27cda93a53c725ae4133d1d2300745', commit: {} },
    merge_base_commit: { sha: '0da1ecd21f27cda93a53c725ae4133d1d2300745', commit: {} },
    head_commit: { sha: HEAD, commit: {} },
    total_commits: 1,
    files: file === undefined ? [] : [{ additions: 0, deletions: 0, ...file }],
  }
}

/** Narrow a provider result to the failure it reported instead of a value. */
function expectFailure(value: string | ForgeFailure | ForgeCommitList): ForgeFailure {
  if (typeof value === 'string') throw new Error(`expected a failure, got a patch:\n${value}`)
  if (!('code' in value)) throw new Error('expected a failure, got a commit list')
  return value
}

/** Narrow a provider result to the patch text it reported instead of a failure. */
function expectPatch(value: string | ForgeFailure): string {
  if (typeof value === 'string') return value
  throw new Error(`expected a patch, got ${value.code}: ${value.message}`)
}

describe('diff', () => {
  it('writes one unified patch with add headers and the recorded hunks, keeping nested paths', async () => {
    const pull = await fixture<CnbPull>('pull-1.json')
    const compare = await fixture<CnbCompare>('git-compare-main...feat-probe.json')
    const provider = providerWith(recordedApi(pull, compare))

    const patch = expectPatch(await provider.diff(REF, HEAD, signal()))

    expect(patch).toBe(
      'diff --git a/src/a.txt b/src/a.txt\n'
      + 'new file mode 100644\n'
      + '--- /dev/null\n'
      + '+++ b/src/a.txt\n'
      + '@@ -0,0 +1,4 @@\n'
      + '+alpha\n'
      + '+beta\n'
      + '+gamma\n'
      + '+delta\n'
      + 'diff --git a/src/b.txt b/src/b.txt\n'
      + 'new file mode 100644\n'
      + '--- /dev/null\n'
      + '+++ b/src/b.txt\n'
      + '@@ -0,0 +1,2 @@\n'
      + '+one\n'
      + '+two\n',
    )
  })

  it('writes delete, pure-rename, and binary headers for the recorded deletion probe', async () => {
    const compare = await fixture<CnbCompare>('git-compare-delete-rename-add.json')

    expect(expectPatch(await diffOf(compare))).toBe(
      // A binary add has no hunks at all, so Git's marker line is the whole body.
      'diff --git a/docs/logo.bin b/docs/logo.bin\n'
      + 'new file mode 100644\n'
      + 'Binary files /dev/null and b/docs/logo.bin differ\n'
      + 'diff --git a/src/gone.txt b/src/gone.txt\n'
      + 'deleted file mode 100644\n'
      + '--- a/src/gone.txt\n'
      + '+++ /dev/null\n'
      + '@@ -1 +0,0 @@\n'
      + '-remove me\n'
      // A 100% rename has no hunks: the rename headers are the whole section.
      + 'diff --git a/src/data.txt b/src/renamed.txt\n'
      + 'rename from src/data.txt\n'
      + 'rename to src/renamed.txt\n',
    )
  })

  it('writes the recorded pure rename as rename headers and nothing else', async () => {
    const compare = await fixture<CnbCompare>('git-compare-main...feat-probe-writes-rename-binary.json')
    const patch = expectPatch(await diffOf(compare))

    expect(patch.startsWith(
      'diff --git a/README.md b/docs/README.md\n'
      + 'rename from README.md\n'
      + 'rename to docs/README.md\n',
    )).toBe(true)
    // The rename section carries no `---`/`+++` lines, and the add that follows it is a normal add.
    expect(patch).not.toContain('--- a/README.md')
    expect(patch).toContain(
      'diff --git a/docs/logo.bin b/docs/logo.bin\n'
      + 'new file mode 100644\n'
      + 'Binary files /dev/null and b/docs/logo.bin differ\n',
    )
  })

  it('writes an add and a delete for a rename CNB reported as a delete plus an add', async () => {
    const compare = await fixture<CnbCompare>('git-compare-rename-with-edit-becomes-add-delete.json')

    expect(expectPatch(await diffOf(compare))).toBe(
      'diff --git a/docs/GUIDE.md b/docs/GUIDE.md\n'
      + 'new file mode 100644\n'
      + '--- /dev/null\n'
      + '+++ b/docs/GUIDE.md\n'
      + '@@ -0,0 +1,5 @@\n'
      + '+# dsh-lab\n'
      + '+\n'
      + '+Sandbox repo for the DSH cnb forge provider.\n'
      + '+conflict probe line\n'
      + '+extra line after rename\n'
      + 'diff --git a/docs/README.md b/docs/README.md\n'
      + 'deleted file mode 100644\n'
      + '--- a/docs/README.md\n'
      + '+++ /dev/null\n'
      + '@@ -1,4 +0,0 @@\n'
      + '-# dsh-lab\n'
      + '-\n'
      + '-Sandbox repo for the DSH cnb forge provider.\n'
      + '-conflict probe line\n',
    )
  })

  it('writes a modify header with the bare hunks untouched', async () => {
    const patch = expectPatch(await diffOf(compareWith({
      path: 'docs/guide.md',
      status: 'modify',
      additions: 1,
      deletions: 1,
      patch: '@@ -1,2 +1,2 @@\n keep\n-before\n+after\n',
    })))

    expect(patch).toBe(
      'diff --git a/docs/guide.md b/docs/guide.md\n'
      + '--- a/docs/guide.md\n'
      + '+++ b/docs/guide.md\n'
      + '@@ -1,2 +1,2 @@\n'
      + ' keep\n'
      + '-before\n'
      + '+after\n',
    )
  })

  it('writes copy headers for a copy and leaves a pure copy without hunks', async () => {
    const patch = expectPatch(await diffOf(compareWith({
      path: 'src/data-copy.txt',
      previous_filename: 'src/data.txt',
      status: 'copy',
      patch: '',
    })))

    expect(patch).toBe(
      'diff --git a/src/data.txt b/src/data-copy.txt\n'
      + 'copy from src/data.txt\n'
      + 'copy to src/data-copy.txt\n',
    )
  })

  it('marks a binary delete and a binary modify with the marker line instead of hunks', async () => {
    expect(expectPatch(await diffOf(compareWith({
      path: 'img/gone.png',
      status: 'delete',
      mode: '0',
      patch: '',
    })))).toBe(
      'diff --git a/img/gone.png b/img/gone.png\n'
      + 'deleted file mode 100644\n'
      + 'Binary files a/img/gone.png and /dev/null differ\n',
    )

    expect(expectPatch(await diffOf(compareWith({
      path: 'img/logo.png',
      status: 'modify',
      patch: '',
    })))).toBe(
      'diff --git a/img/logo.png b/img/logo.png\n'
      + 'Binary files a/img/logo.png and b/img/logo.png differ\n',
    )
  })

  it('returns an empty patch for a compare that changed no files', async () => {
    expect(expectPatch(await diffOf(compareWith()))).toBe('')
  })

  it('returns stale when the merge request\'s head is no longer the requested commit', async () => {
    const moved = 'a'.repeat(40)
    const compare = await fixture<CnbCompare>('git-compare-main...feat-probe.json')
    const provider = providerWith(recordedApi(await pullAt(moved), compare))

    const failure = expectFailure(await provider.diff(REF, HEAD, signal()))

    expect(failure.code).toBe('stale')
    expect(failure.message).toContain(HEAD)
    expect(failure.message).toContain(moved)
  })

  it('returns stale when the compare it read names another head', async () => {
    const named = 'c'.repeat(40)
    const compare: CnbCompare = {
      ...(await fixture<CnbCompare>('git-compare-main...feat-probe.json')),
      head_commit: { sha: named, commit: {} },
    }
    const provider = providerWith(recordedApi(await pullAt(HEAD), compare))

    const failure = expectFailure(await provider.diff(REF, HEAD, signal()))

    expect(failure.code).toBe('stale')
    expect(failure.message).toContain(named)
  })

  it('reads the compare from the base the registry recorded, and from the merge request\'s base otherwise', async () => {
    const recordedBase = 'b'.repeat(40)
    const compare = await fixture<CnbCompare>('git-compare-main...feat-probe.json')
    const api = recordedApi(await pullAt(HEAD), (base: string) => (
      base === recordedBase ? compare : { ...compare, files: [] }
    ))
    const provider = providerWith(api)

    // The pull's own base differs from the recorded base, so only the `base` argument can produce the patch.
    expect(expectPatch(await provider.diff(REF, HEAD, signal(), recordedBase)))
      .toBe(expectPatch(await diffOf(compare)))
    expect(expectPatch(await provider.diff(REF, HEAD, signal()))).toBe('')
  })

  it('returns too-large instead of a partial patch past maxFiles', async () => {
    const compare = await fixture<CnbCompare>('git-compare-delete-rename-add.json')
    const provider = providerWith(recordedApi(await pullAt(compare.head_commit?.sha ?? HEAD), compare), { maxFiles: 2 })

    const failure = expectFailure(await provider.diff(REF, compare.head_commit?.sha ?? HEAD, signal()))

    expect(failure.code).toBe('too-large')
    expect(failure.message).toContain('maxFiles')
  })
})

/** The compare recording taken from one object name to another; its `base_commit` echoes the argument. */
const SHA_COMPARE = 'git-compare-sha...sha.json'
const SHA_BASE = 'df95859eb30fa0d1745b87758f7219d2417b8f7e'
const SHA_HEAD = 'bb0c8816d900f32cb62dcb627e597ee2700b5028'
const SHA_MERGE_BASE = '0da1ecd21f27cda93a53c725ae4133d1d2300745'

describe('compare', () => {
  it('assembles the same headers and hunks for an explicit base and head', async () => {
    const compare = await fixture<CnbCompare>(SHA_COMPARE)
    const provider = providerWith(recordedApi(await pullAt(SHA_HEAD), compare))

    expect(expectPatch(await provider.compare!(REF, SHA_BASE, SHA_HEAD, signal()))).toBe(
      'diff --git a/README.md b/docs/README.md\n'
      + 'rename from README.md\n'
      + 'rename to docs/README.md\n'
      + 'diff --git a/docs/logo.bin b/docs/logo.bin\n'
      + 'new file mode 100644\n'
      + 'Binary files /dev/null and b/docs/logo.bin differ\n'
      + 'diff --git a/src/renamed.txt b/src/renamed.txt\n'
      + 'new file mode 100644\n'
      + '--- /dev/null\n'
      + '+++ b/src/renamed.txt\n'
      + '@@ -0,0 +1,6 @@\n'
      + '+alpha\n'
      + '+beta\n'
      + '+gamma\n'
      + '+delta\n'
      + '+epsilon\n'
      + '+zeta\n',
    )
  })

  it('returns too-large instead of a partial patch past maxFiles', async () => {
    const compare = await fixture<CnbCompare>(SHA_COMPARE)
    const provider = providerWith(recordedApi(await pullAt(SHA_HEAD), compare), { maxFiles: 2 })

    expect(expectFailure(await provider.compare!(REF, SHA_BASE, SHA_HEAD, signal())).code).toBe('too-large')
  })

  it('returns stale when the comparison names another head', async () => {
    const compare: CnbCompare = {
      ...(await fixture<CnbCompare>(SHA_COMPARE)),
      head_commit: { sha: 'd'.repeat(40), commit: {} },
    }
    const provider = providerWith(recordedApi(await pullAt(SHA_HEAD), compare))

    expect(expectFailure(await provider.compare!(REF, SHA_BASE, SHA_HEAD, signal())).code).toBe('stale')
  })
})

describe('mergeBase', () => {
  it('names the merge base from the compare response, not the echoed base argument', async () => {
    const compare = await fixture<CnbCompare>(SHA_COMPARE)
    const provider = providerWith(recordedApi(await pullAt(SHA_HEAD), compare))

    await expect(provider.mergeBase!(REF, SHA_BASE, SHA_HEAD, signal())).resolves.toBe(SHA_MERGE_BASE)
  })

  it('fails honestly when the comparison names no merge base', async () => {
    const { merge_base_commit: _omitted, ...compare } = await fixture<CnbCompare>(SHA_COMPARE)
    const provider = providerWith(recordedApi(await pullAt(SHA_HEAD), compare))

    expect(expectFailure(await provider.mergeBase!(REF, SHA_BASE, SHA_HEAD, signal())).code).toBe('unavailable')
  })
})

/** The recorded `GET /git/contents/README.md` body, with the base64 payload decoded the way the transport does. */
async function readmeFixture(): Promise<{ readonly path: string; readonly ref: string; readonly text: string }> {
  const contents = await fixture<{ readonly path: string; readonly content: string }>('git-contents-README.md.json')
  return { path: contents.path, ref: HEAD, text: Buffer.from(contents.content, 'base64').toString('utf8') }
}

describe('fileText', () => {
  it('returns the file text the transport decoded from the recorded contents body', async () => {
    const readme = await readmeFixture()
    // The transport decodes the base64 payload (`http.test.ts` proves that); the fake stands in for the decoded
    // value, keyed by the exact path and commit the provider must ask for.
    const api = new FakeCnbApi({
      routes: {
        [`GET /alray-lab/dsh-lab/-/git/contents/${readme.path}?ref=${readme.ref}`]: {
          type: 'blob',
          text: readme.text,
        },
      },
    })
    const provider = providerWith(api)

    await expect(provider.fileText(REF, HEAD, readme.path, signal())).resolves.toBe(readme.text)
  })

  it('returns an empty string for a legitimate empty blob', async () => {
    // An empty blob is a real file with no bytes; returning not-found would hide it.
    const api = new FakeCnbApi({ handlers: { contents: async () => ({ type: 'blob', text: '' }) } })

    await expect(providerWith(api).fileText(REF, HEAD, 'src/empty.txt', signal())).resolves.toBe('')
  })

  it('fails honestly on a directory instead of returning a half string', async () => {
    const api = new FakeCnbApi({ handlers: { contents: async () => ({ type: 'dir', text: '' }) } })
    const provider = providerWith(api)

    const failure = expectFailure(await provider.fileText(REF, HEAD, 'docs', signal()))

    expect(failure.code).toBe('not-found')
    expect(failure.message).toContain('docs')
    expect(failure.message).toContain(HEAD)
  })
})

describe('fileUrl', () => {
  it('builds the blob page the recorded blob_url fixture uses', async () => {
    const files = await fixture<readonly { readonly blob_url: string; readonly filename: string }[]>('pull-1-files.json')
    const recorded = files[0]
    if (recorded === undefined) throw new Error('the recorded file list is empty')
    const provider = providerWith(new FakeCnbApi())

    expect(provider.fileUrl(REF, HEAD, 'src/a.txt')).toBe(recorded.blob_url)
  })
})

/** Narrow a provider result to the commit list it reported instead of a failure. */
function expectCommits(value: ForgeCommitList | ForgeFailure): ForgeCommitList {
  if ('code' in value) throw new Error(`expected a commit list, got ${value.code}: ${value.message}`)
  return value
}

describe('commits', () => {
  it('lists the recorded commit with its first parent, title, author, and recorded offset', async () => {
    const api = new FakeCnbApi({
      routes: {
        pull: await fixture<CnbPull>('pull-1.json'),
        pullCommits: await fixture<readonly CnbCommit[]>('pull-1-commits.json'),
      },
    })
    const provider = providerWith(api)

    const list = expectCommits(await provider.commits!(REF, signal()))

    expect(list.headSha).toBe(HEAD)
    expect(list.truncated).toBe(false)
    expect(list.commits).toHaveLength(1)
    expect(list.commits[0]).toEqual({
      sha: 'b7fe22b261993a2c02c0529f496f9895c86ec246',
      parent: '0da1ecd21f27cda93a53c725ae4133d1d2300745',
      title: 'feat: add probe files',
      author: 'alray',
      // The recorded commit was authored at +08:00; the offset must survive the mapping.
      authoredAt: '2026-12-12T13:01:39+08:00',
    })
  })

  it('keeps CNB\'s oldest-first order across a recorded multi-commit history', async () => {
    const compare = await fixture<CnbCompare>('git-compare-main...feat-probe-writes-rename-binary.json')
    const commits = compare.commits ?? []
    const api = new FakeCnbApi({
      routes: { pull: await pullAt(compare.head_commit?.sha ?? HEAD), pullCommits: commits },
    })
    const provider = providerWith(api)

    const list = expectCommits(await provider.commits!(REF, signal()))

    expect(list.commits.map((commit) => commit.sha)).toEqual([
      'b79caaffceb229ae5487e8f1d550386a37c29d5f',
      '74f533af63d089d97b36c7f5c1e035d8579200df',
      '18067aa7b71f56afed2f6aeede63bee5f39973e5',
      '2a489c183a7c1383cb8209af6ce506f76136250e',
      'fb41b225f353a514952c439c7bcd46f60b06c45d',
    ])
    expect(list.commits[0]?.title).toBe('feat: seed files for write probe')
    expect(list.commits.at(-1)?.title).toBe('feat: modify renamed.txt (single-line append)')
    expect(list.truncated).toBe(false)
  })

  it('reports truncated when the endpoint holds more commits than the page', async () => {
    const recorded = await fixture<readonly CnbCommit[]>('pull-1-commits.json')
    const page = { items: recorded, page: 1, pageSize: 100, total: 3, truncated: false }
    const api = new FakeCnbApi({
      routes: { pull: await pullAt(HEAD), pullCommits: page },
    })
    const provider = providerWith(api)

    const list = expectCommits(await provider.commits!(REF, signal()))

    expect(list.commits).toHaveLength(1)
    expect(list.truncated).toBe(true)
  })

  it('says honestly when a commit has no parent or no recorded author name', async () => {
    const root: CnbCommit = {
      sha: 'e'.repeat(40),
      commit: { message: 'root commit\n\nwith a body\n', author: { date: '2026-12-12T00:00:00Z' } },
      author: { username: 'alray' },
      parents: [],
    }
    const api = new FakeCnbApi({
      routes: { pull: await pullAt(HEAD), pullCommits: [root] },
    })
    const provider = providerWith(api)

    const list = expectCommits(await provider.commits!(REF, signal()))

    expect(list.commits[0]).toEqual({
      sha: 'e'.repeat(40),
      parent: null,
      title: 'root commit',
      author: 'alray',
      authoredAt: '2026-12-12T00:00:00Z',
    })
  })
})
