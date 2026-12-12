import { describe, expect, it, vi } from 'vitest'

import {
  clearToken,
  describeToken,
  requestStatus,
  saveToken,
  type CredentialsRemoteLike,
  type RpcLike,
} from '../src/client/api.ts'
import { RPC_CHANNEL, RPC_STATUS } from '../src/protocol.ts'

function rpc(result: Awaited<ReturnType<RpcLike['call']>>): RpcLike {
  return { call: vi.fn(async () => result) }
}

const status = {
  host: 'cnb.cool',
  readiness: { state: 'ready', message: null, signIn: null },
  repos: [{ slug: 'a/b', ok: true, state: 'ready', message: null }],
  partial: null,
}

describe('requestStatus', () => {
  it('calls the status endpoint with the repositories it should probe', async () => {
    const caller = rpc({ ok: true, value: status })
    await expect(requestStatus(caller, ['a/b', 'c/d'], new AbortController().signal))
      .resolves.toEqual({ kind: 'status', status })
    expect(caller.call).toHaveBeenCalledWith(
      RPC_CHANNEL,
      RPC_STATUS,
      { repos: ['a/b', 'c/d'] },
      expect.any(AbortSignal),
    )
  })

  it('sends an explicit empty list so the host does not fall back to its saved list', async () => {
    const caller = rpc({ ok: true, value: { ...status, repos: [] } })
    await requestStatus(caller, [], new AbortController().signal)
    expect(caller.call).toHaveBeenCalledWith(RPC_CHANNEL, RPC_STATUS, { repos: [] }, expect.any(AbortSignal))
  })

  it('carries the host failure message verbatim', async () => {
    const caller = rpc({ ok: false, error: { code: 'forge-cnb/forbidden', message: 'owner access required' } })
    await expect(requestStatus(caller, [], new AbortController().signal))
      .resolves.toEqual({ kind: 'failed', message: 'owner access required' })
  })

  it('flags a well-formed call whose value is not a status result', async () => {
    const caller = rpc({ ok: true, value: { host: 'cnb.cool' } })
    await expect(requestStatus(caller, [], new AbortController().signal)).resolves.toEqual({ kind: 'invalid' })
  })

  it('rejects when the transport aborts instead of reporting a connectivity state', async () => {
    const controller = new AbortController()
    controller.abort()
    const caller: RpcLike = {
      call: async () => {
        throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
      },
    }
    await expect(requestStatus(caller, [], controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  })
})

function credentials(overrides: Partial<CredentialsRemoteLike> = {}): CredentialsRemoteLike {
  return {
    describe: async () => ({ ok: true, value: {} }),
    set: async () => ({ ok: true, value: undefined }),
    unset: async () => ({ ok: true, value: undefined }),
    ...overrides,
  }
}

describe('token credential calls', () => {
  it('projects a described reference onto the presence badge fields only', async () => {
    const remote = credentials({
      describe: async (refs) => ({
        ok: true,
        value: {
          [refs[0]!]: { configured: true, writable: true, source: 'user', masked: 'cnb_…1234', secret: 'leak' },
        },
      }),
    })
    await expect(describeToken(remote, 'CNB_TOKEN')).resolves.toEqual({
      configured: true,
      writable: true,
      source: 'user',
      masked: 'cnb_…1234',
    })
  })

  it('reports a reference the host did not describe as absent rather than configured', async () => {
    await expect(describeToken(credentials(), 'CNB_TOKEN')).resolves.toEqual({ configured: false, writable: false })
  })

  it('answers undefined when the describe call fails, so the badge shows no claim', async () => {
    const remote = credentials({
      describe: async () => ({ ok: false, error: { message: 'gateway/bad-request' } }),
    })
    await expect(describeToken(remote, 'CNB_TOKEN')).resolves.toBeUndefined()
  })

  it('writes and removes through the remote, returning the host refusal message', async () => {
    const set = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const unset = vi.fn(async () => ({ ok: false as const, error: { message: 'refused' } }))
    const remote = credentials({ set, unset })
    await expect(saveToken(remote, 'CNB_TOKEN', 'secret-value')).resolves.toBeUndefined()
    expect(set).toHaveBeenCalledWith('CNB_TOKEN', 'secret-value')
    await expect(clearToken(remote, 'CNB_TOKEN')).resolves.toBe('refused')
    expect(unset).toHaveBeenCalledWith('CNB_TOKEN')
  })
})
