import { afterEach, expect, it, vi } from 'vitest'
import { getCACertificates, rootCertificates } from 'node:tls'
import { X509Certificate } from 'node:crypto'
import { relayCA } from '../../../../src/main/services/remote/relay-tls'

vi.mock('node:tls', async importOriginal => ({ ...await importOriginal<typeof import('node:tls')>(), getCACertificates: vi.fn() }))
const roots = vi.mocked(getCACertificates)
const serverUrl = 'https://relay.invalid/control'
const endpoint = new URL(serverUrl)
afterEach(() => {
  roots.mockReset()
})

it('merges runtime and system roots only for the configured endpoint', () => {
  roots.mockImplementation(source => source === 'system' ? ['shared', 'system'] : ['runtime', 'shared'])
  expect(relayCA({ serverUrl }, endpoint)).toEqual(['runtime', 'shared', 'system'])
  expect(roots.mock.calls).toEqual([['default'], ['system']])
})

it('fails closed without any trusted roots', () => {
  roots.mockReturnValue([])
  expect(() => relayCA({ serverUrl }, endpoint)).toThrow()
})

it('uses the supplied root exclusively and accepts CRLF', () => {
  const ca = rootCertificates.map(pem => new X509Certificate(pem)).find(cert => cert.ca && cert.checkIssued(cert) && cert.verify(cert.publicKey))!
  const caPem = ca.toString().replace(/\n/g, '\r\n')
  expect(relayCA({ serverUrl, caPem }, endpoint)).toEqual([ca.toString()])
  expect(() => relayCA({ serverUrl, caPem: caPem + caPem }, endpoint)).toThrow()
  expect(roots).not.toHaveBeenCalled()
})

it.each(['', ' ', 'invalid', null])('does not fall back for invalid explicit CA (%#)', caPem => {
  expect(() => relayCA({ serverUrl, caPem: caPem as string }, endpoint)).toThrow()
  expect(roots).not.toHaveBeenCalled()
})

it.each(['https://other.invalid/control', 'https://relay.invalid/other', 'https://relay.invalid:9443/control', 'http://relay.invalid/control'])('rejects a changed endpoint before reading roots: %s', url => {
  expect(() => relayCA({ serverUrl }, new URL(url))).toThrow()
  expect(roots).not.toHaveBeenCalled()
})
