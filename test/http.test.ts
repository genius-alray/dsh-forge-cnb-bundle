import { describe, expect, it } from 'vitest'

import { CnbApiError } from '../src/api/failure.ts'
import { CNB_ACCEPT, createHttpCnbApi } from '../src/api/http.ts'

const signal = () => new AbortController().signal

interface Seen {
  readonly url: string
  readonly method: string
  readonly headers: Headers
  readonly body: string | undefined
}

function response(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

/** A fetch double that answers from a queue and records what it saw. */
function fetchQueue(answers: readonly (() => Response | Promise<Response>)[]) {
  const seen: Seen[] = []
  const queue = [...answers]
  const fetchImpl: typeof fetch = async (input, init) => {
    seen.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : undefined,
    })
    const next = queue.shift()
    if (next === undefined) throw new Error(`unexpected request to ${String(input)}`)
    return next()
  }
  return { fetchImpl, seen }
}

function client(fetchImpl: typeof fetch, options: { maxResponseBytes?: number; fetchTimeoutMs?: number } = {}) {
  return createHttpCnbApi({
    endpoint: 'https://api.cnb.cool/',
    token: 'secret-token',
    fetchTimeoutMs: options.fetchTimeoutMs ?? 1_000,
    ...(options.maxResponseBytes === undefined ? {} : { maxResponseBytes: options.maxResponseBytes }),
    fetch: fetchImpl,
  })
}

const SLUG = 'alray-lab/dsh-lab'

describe('HTTP transport', () => {
  it('sends the bearer token and the vendor media type, normalized against the configured base', async () => {
    const { fetchImpl, seen } = fetchQueue([() => response({ username: 'alray' })])
    await client(fetchImpl).user(signal())

    expect(seen[0]?.url).toBe('https://api.cnb.cool/user')
    expect(seen[0]?.method).toBe('GET')
    expect(seen[0]?.headers.get('authorization')).toBe('Bearer secret-token')
    expect(seen[0]?.headers.get('accept')).toBe(CNB_ACCEPT)
  })

  it('decodes a base64 contents body to UTF-8 text', async () => {
    const text = '# dsh-lab\n\nSandbox repo.\n'
    const { fetchImpl, seen } = fetchQueue([() => response({
      type: 'blob',
      path: 'README.md',
      encoding: 'base64',
      content: Buffer.from(text, 'utf8').toString('base64'),
    })])

    await expect(client(fetchImpl).contents(SLUG, 'docs/README.md', 'b7fe22b2', signal()))
      .resolves.toEqual({ type: 'blob', text })
    expect(seen[0]?.url).toBe(`https://api.cnb.cool/${SLUG}/-/git/contents/docs/README.md?ref=b7fe22b2`)
  })

  it('keeps a directory body distinguishable from an empty file', async () => {
    const { fetchImpl } = fetchQueue([() => response({
      type: 'dir',
      path: 'docs',
      encoding: 'base64',
      content: '',
    })])

    await expect(client(fetchImpl).contents(SLUG, 'docs', 'b7fe22b2', signal()))
      .resolves.toEqual({ type: 'dir', text: '' })
  })

  it('follows x-cnb-page / x-cnb-total across pages and reports no truncation when the total is reached', async () => {
    const first = { number: '1', state: 'open', mergeable_state: 'mergeable', title: 'one', base: { ref: 'refs/heads/main', sha: 'b' }, head: { ref: 'refs/heads/a', sha: 'a' } }
    const second = { ...first, number: '2' }
    const third = { ...first, number: '3' }
    const { fetchImpl, seen } = fetchQueue([
      () => response([first, second], 200, { 'x-cnb-page': '1', 'x-cnb-page-size': '2', 'x-cnb-total': '3' }),
      () => response([third], 200, { 'x-cnb-page': '2', 'x-cnb-page-size': '2', 'x-cnb-total': '3' }),
    ])

    const page = await client(fetchImpl).listPulls(SLUG, { state: 'open', pageSize: 2 }, signal())

    expect(page.items.map((item) => item.number)).toEqual(['1', '2', '3'])
    expect(page.total).toBe(3)
    expect(page.truncated).toBe(false)
    expect(seen).toHaveLength(2)
    expect(seen[0]?.url).toContain('page=1')
    expect(seen[0]?.url).toContain('page_size=2')
    expect(seen[1]?.url).toContain('page=2')
  })

  it('stops, and reports truncation, when the host repeats a page instead of advancing the cursor', async () => {
    const item = { number: '1', state: 'open', mergeable_state: 'mergeable', title: 'one', base: { ref: 'refs/heads/main', sha: 'b' }, head: { ref: 'refs/heads/a', sha: 'a' } }
    const samePage = () => response([item, item], 200, {
      'x-cnb-page': '1',
      'x-cnb-page-size': '2',
      'x-cnb-total': '10',
    })
    const { fetchImpl, seen } = fetchQueue([samePage, samePage, samePage])

    const page = await client(fetchImpl).listPulls(SLUG, { pageSize: 2 }, signal())

    expect(seen).toHaveLength(2)
    expect(page.items).toHaveLength(2)
    expect(page.truncated).toBe(true)
  })

  it('honours maxItems and reports truncation when more entries exist', async () => {
    const items = Array.from({ length: 2 }, (_, index) => ({
      number: String(index + 1),
      state: 'open',
      title: `pull ${index + 1}`,
      base: { ref: 'refs/heads/main', sha: 'b' },
      head: { ref: 'refs/heads/a', sha: 'a' },
    }))
    const { fetchImpl } = fetchQueue([
      () => response(items, 200, { 'x-cnb-page': '1', 'x-cnb-page-size': '2', 'x-cnb-total': '2' }),
    ])

    const page = await client(fetchImpl).listPulls(SLUG, { pageSize: 2, maxItems: 1 }, signal())

    expect(page.items).toHaveLength(1)
    expect(page.truncated).toBe(true)
  })

  it('maps a read 401 to unauthenticated with the host text', async () => {
    const { fetchImpl } = fetchQueue([
      () => response({ errcode: 401, errmsg: 'bad credentials' }, 401),
    ])

    await expect(client(fetchImpl).user(signal())).rejects.toMatchObject({
      name: 'CnbApiError',
      code: 'unauthenticated',
      status: 401,
      message: 'bad credentials',
    })
  })

  it('maps a read 404 to not-found and an unknown errcode to unavailable', async () => {
    const { fetchImpl } = fetchQueue([
      () => response({ errcode: 2004000, errmsg: 'pull not found' }, 404),
      () => response({ errcode: 9999999, errmsg: 'something new' }, 418),
    ])
    const api = client(fetchImpl)

    await expect(api.pull(SLUG, 99, signal())).rejects.toMatchObject({ code: 'not-found', message: 'pull not found' })
    await expect(api.user(signal())).rejects.toMatchObject({ code: 'unavailable', message: 'something new' })
  })

  it('keeps the server text on a write 403 and reports failed, not unauthenticated', async () => {
    const text = 'forbidden to approve pull request created by your own NPC'
    const { fetchImpl } = fetchQueue([
      () => response({ errcode: 2003024, errmsg: text }, 403),
    ])

    await expect(client(fetchImpl).submitReview(SLUG, 1, { event: 'approve', body: 'ok' }, signal()))
      .rejects.toMatchObject({ code: 'failed', message: text, status: 403 })
  })

  it('maps a rate-limit response to rate-limited on a read', async () => {
    const { fetchImpl } = fetchQueue([
      () => response({ errcode: 429, errmsg: 'too many requests' }, 429),
    ])

    await expect(client(fetchImpl).listPulls(SLUG, {}, signal())).rejects.toMatchObject({ code: 'rate-limited' })
  })

  it('refuses an oversized body as too-large before parsing it', async () => {
    const { fetchImpl } = fetchQueue([() => response({ blob: 'x'.repeat(1_000) })])

    await expect(client(fetchImpl, { maxResponseBytes: 32 }).user(signal()))
      .rejects.toMatchObject({ code: 'too-large' })
  })

  it('turns the per-request deadline into unavailable', async () => {
    const stalled: typeof fetch = async (_input, init) => await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('The operation was aborted.', 'AbortError'))
      })
    })

    await expect(client(stalled, { fetchTimeoutMs: 5 }).user(signal()))
      .rejects.toMatchObject({ code: 'unavailable', message: expect.stringContaining('timed out') })
  })

  it('turns a network error into unavailable with its cause', async () => {
    const broken: typeof fetch = async () => { throw new TypeError('fetch failed') }

    await expect(client(broken).user(signal())).rejects.toMatchObject({
      code: 'unavailable',
      message: expect.stringContaining('fetch failed'),
    })
  })

  it('propagates the caller’s abort reason rather than wrapping it', async () => {
    const controller = new AbortController()
    const reason = new Error('panel cancelled')
    const waiting: typeof fetch = async (_input, init) => await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init?.signal?.reason))
    })
    const pending = client(waiting).user(controller.signal)
    controller.abort(reason)

    await expect(pending).rejects.toBe(reason)
  })

  it('throws CnbApiError instances so the provider can map one type', async () => {
    const { fetchImpl } = fetchQueue([() => response({ errcode: 401, errmsg: 'nope' }, 401)])
    const error = await client(fetchImpl).user(signal()).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(CnbApiError)
  })
})
