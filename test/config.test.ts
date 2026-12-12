import { describe, expect, it } from 'vitest'
import { apply, Config } from '../src/index.ts'

type Editable = { hosts: { get(): readonly string[] }; watchRepos: { get(): readonly string[] } }

/** The configuration contract the GUI settings page and the provider both depend on. */
describe('Config', () => {
  it('defaults to the cnb.cool host and no watched repository', () => {
    const config = Config({}) as unknown as Editable
    expect(config.hosts.get()).toEqual(['cnb.cool'])
    expect(config.watchRepos.get()).toEqual([])
  })

  it('accepts nested group slugs and rejects a bare repository name', () => {
    expect(() => Config({ watchRepos: ['alray-lab/dsh-lab', 'org/sub/repo'] })).not.toThrow()
    expect(() => Config({ watchRepos: ['dsh-lab'] })).toThrow()
  })
})

describe('apply', () => {
  it('rejects a limit that is not a positive integer', () => {
    expect(() => apply({} as never, Config({ snapshotBatchSize: 0 }) as never)).toThrow(/snapshotBatchSize/)
  })

  it('rejects a viewer page larger than one CNB page', () => {
    expect(() => apply({} as never, Config({ maxViewerItems: 101 }) as never)).toThrow(/maxViewerItems/)
  })
})
