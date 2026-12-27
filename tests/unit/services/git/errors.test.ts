import { describe, expect, it } from 'vitest'
import { classifyFailure } from '../../../../src/main/services/git/errors'

describe('classifyFailure', () => {
  it.each([
    'fatal: not a git repository: /missing',
    'fatal: gitfile does not point to a valid repository: .git',
  ])('recognizes a broken gitfile across Git versions: %s', (stderr) => {
    expect(classifyFailure('rev-parse', stderr, '')).toMatchObject({ code: 'GIT_NOT_A_REPOSITORY', message: stderr })
  })

  it('does not classify an unreadable gitfile as a missing repository', () => {
    expect(classifyFailure('rev-parse', 'fatal: error reading gitfile: .git', '').code).toBe('GIT_FAILED')
  })
})
