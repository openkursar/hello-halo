import { describe, expect, it } from 'vitest'
import { compareSemver, isSemver, meetsMinimumVersion, orderSemver, parseSemver } from '../../../src/shared/semver'

describe('semver', () => {
  it('orders the spec example from lowest to highest', () => {
    const ordered = [
      '1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2',
      '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0',
    ]
    expect([...ordered].reverse().sort(compareSemver)).toEqual(ordered)
  })

  it('orders numeric prerelease identifiers as numbers: rc.10 follows rc.9', () => {
    expect(compareSemver('1.0.0-rc.10', '1.0.0-rc.9')).toBeGreaterThan(0)
    expect(['1.0.0-rc.10', '1.0.0-rc.9', '1.0.0-rc.2'].sort(compareSemver)).toEqual(['1.0.0-rc.2', '1.0.0-rc.9', '1.0.0-rc.10'])
  })

  it('ignores build metadata, also metadata that contains a hyphen', () => {
    expect(compareSemver('1.0.0+b.10', '1.0.0+b.9')).toBe(0)
    expect(compareSemver('1.0.0+build-7', '1.0.0')).toBe(0)
    expect(compareSemver('1.0.1+x', '1.0.0+y')).toBeGreaterThan(0)
    expect(compareSemver('1.0.0-rc.1+build-2', '1.0.0')).toBeLessThan(0)
  })

  it('compares the core numerically and puts a release above its prereleases', () => {
    expect(compareSemver('10.0.0', '9.9.9')).toBeGreaterThan(0)
    expect(compareSemver('1.2.0', '1.10.0')).toBeLessThan(0)
    expect(compareSemver('2.0.0', '2.0.0-rc.1')).toBeGreaterThan(0)
  })

  it('accepts only strict semver', () => {
    for (const bad of ['v1.0.0', '1.0', '01.0.0', '1.0.0-01', '1.0.0-rc..1', '1.0.0-', '1.0.0+', 'external', '']) {
      expect(isSemver(bad)).toBe(false)
    }
    expect(parseSemver('1.2.3-rc.1+sha.5')).toEqual({ major: 1, minor: 2, patch: 3, prerelease: ['rc', '1'] })
    expect(() => compareSemver('external', '1.0.0')).toThrow()
  })

  it('orders stored versions without throwing, ranking what is not semver below every version', () => {
    expect(['1.2.0', '1.2.0-beta.05', '1.1.0'].sort(orderSemver)).toEqual(['1.2.0-beta.05', '1.1.0', '1.2.0'])
    expect(orderSemver('1.0.0-rc.10', '1.0.0-rc.9')).toBeGreaterThan(0)
    expect(orderSemver('1.0.0-01', '1.0.0-02')).toBeLessThan(0)
  })

  it('reads a partial minimum, and refuses what it cannot read', () => {
    expect(meetsMinimumVersion('22.14.0', '18')).toBe(true)
    expect(meetsMinimumVersion('22.14.0', '22.14')).toBe(true)
    expect(meetsMinimumVersion('22.14.0', '22.15')).toBe(false)
    expect(meetsMinimumVersion('22.0.0-pre', '22')).toBe(false)
    expect(meetsMinimumVersion('22.14.0', '>=18')).toBe(false)
    expect(meetsMinimumVersion('nonsense', '18')).toBe(false)
  })
})
