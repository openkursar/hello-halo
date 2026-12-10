import { readFileSync } from 'fs'
import { resolve } from 'path'
import { describe, expect, it } from 'vitest'

const sourceRoot = resolve(__dirname, '../../../src/renderer/components')

function readComponent(relativePath: string): string {
  return readFileSync(resolve(sourceRoot, relativePath), 'utf8')
}

describe('model-fetch error UI wiring', () => {
  it('shows the structured service error under the key in provider settings', () => {
    const hook = readComponent('../hooks/useModelListFetch.ts')
    const failure = readComponent('../utils/model-list-failure.ts')
    const source = readComponent('settings/ProviderSelector.tsx')

    expect(hook).toContain('describeModelListFailure(view.failure, t)')
    expect(failure).toContain('formatModelFetchError(t, failure.code, failure.detail)')
    expect(source).toContain('failureMessage={modelList.failureMessage}')
    expect(source).not.toContain(
      "throw new Error(response.error || 'Failed to fetch models')"
    )
  })

  it('surfaces the structured service error in onboarding', () => {
    const source = readComponent('setup/CustomApiSetupForm.tsx')

    expect(source).toContain('await api.fetchModels(enteredKey, requestUrl)')
    expect(source).toContain('formatModelFetchError(t, res.code, res.error)')
    expect(source).not.toContain('const response = await fetch(url')
  })
})
