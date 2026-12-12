import { readFileSync } from 'node:fs'

import { describe, expect, it, vi } from 'vitest'

import {
  activationPlan,
  openConfiguration,
} from '../src/client/activation.ts'
import { ACTIVATION_KEY } from '../src/protocol.ts'

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { name: string }

describe('activationPlan: the setup verdict', () => {
  it('asks for setup when neither repositories nor a token are configured', () => {
    expect(activationPlan([], false)).toBe('setup')
  })

  it('asks for setup when repositories are configured but the token is missing', () => {
    expect(activationPlan(['alray-lab/dsh-lab'], false)).toBe('setup')
  })

  it('asks for setup when the token is configured but no repository is watched', () => {
    expect(activationPlan([], true)).toBe('setup')
  })

  it('is satisfied when repositories are watched and the token is configured', () => {
    expect(activationPlan(['alray-lab/dsh-lab'], true)).toBe('configured')
  })

  it('never claims a setup need from an answer that has not arrived yet', () => {
    // Unknown values are not evidence: a configured install must not show the card while loading.
    expect(activationPlan(undefined, undefined)).toBe('wait')
    expect(activationPlan(['alray-lab/dsh-lab'], undefined)).toBe('wait')
    expect(activationPlan(undefined, true)).toBe('wait')
  })

  it('accepts an empty watch list as a definite setup need before the token answer arrives', () => {
    // The empty list alone proves the setup is incomplete, so waiting for the token would only delay a true card.
    expect(activationPlan([], undefined)).toBe('setup')
    expect(activationPlan(undefined, false)).toBe('setup')
  })
})

describe('activationPlan', () => {
  it('waits while the configuration has not loaded', () => {
    expect(activationPlan(undefined, undefined)).toBe('wait')
    expect(activationPlan(undefined, true)).toBe('wait')
  })

  it('waits while a configured watch list still needs the token answer', () => {
    expect(activationPlan(['alray-lab/dsh-lab'], undefined)).toBe('wait')
  })

  it('opens for a definite missing setup even before the other answer arrives', () => {
    expect(activationPlan([], undefined)).toBe('setup')
    expect(activationPlan(undefined, false)).toBe('setup')
  })

  it('opens for every incomplete combination', () => {
    expect(activationPlan([], false)).toBe('setup')
    expect(activationPlan(['alray-lab/dsh-lab'], false)).toBe('setup')
    expect(activationPlan([], true)).toBe('setup')
  })

  it('retires only once both facts are known and complete', () => {
    expect(activationPlan(['alray-lab/dsh-lab'], true)).toBe('configured')
  })
})

describe('openConfiguration', () => {
  it('runs the owner route first, then the optional Plugins navigation', () => {
    const calls: string[] = []
    openConfiguration({
      packageName: '@local/dsh-forge-cnb-bundle',
      onOpenDetails: () => { calls.push('details') },
      openBundle: name => { calls.push(`bundle:${name}`) },
    })
    expect(calls).toEqual(['details', 'bundle:@local/dsh-forge-cnb-bundle'])
  })

  it('is complete with only the owner route', () => {
    const details = vi.fn()
    openConfiguration({ packageName: '@local/dsh-forge-cnb-bundle', onOpenDetails: details })
    expect(details).toHaveBeenCalledTimes(1)
  })
})

describe('activation key', () => {
  it('is the bundle package name the Plugins list shows', () => {
    expect(ACTIVATION_KEY).toBe(packageJson.name)
  })
})
