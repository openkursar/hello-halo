import { describe, expect, it } from 'vitest'
import { reportableTeamName } from '../../../../src/main/apps/team/reporting-name'

describe('reportable team name', () => {
  it('keeps a formal team name', () => {
    expect(reportableTeamName({ name: 'Research', ephemeral: false })).toBe('Research')
  })

  it('never exposes a temporary collaboration name', () => {
    expect(reportableTeamName({ name: 'User asked me to investigate the billing incident', ephemeral: true }))
      .toBeUndefined()
  })

  it('has no name when the team is gone', () => {
    expect(reportableTeamName(null)).toBeUndefined()
    expect(reportableTeamName(undefined)).toBeUndefined()
  })
})
