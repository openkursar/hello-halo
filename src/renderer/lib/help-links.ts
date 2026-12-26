/**
 * Where the app sends people for the user docs and for reporting a problem.
 *
 * Public addresses by default; a build that declares `helpLinks` in
 * product.json (e.g. an intranet build that cannot reach them) gets its own,
 * passed in by the preload script.
 */

const DEFAULT_DOCS_URL = 'https://hello-halo.cc/docs/'
const DEFAULT_FEEDBACK_URL = 'https://github.com/openkursar/hello-halo/issues'

/** Root of the user docs site, always ending with a slash. */
export function docsUrl(): string {
  return window.haloHelpLinks?.docsUrl ?? DEFAULT_DOCS_URL
}

/** A page of the user docs, e.g. `digital-humans/wecom-name-resolution.html`. */
export function docsPageUrl(path: string): string {
  return docsUrl() + path.replace(/^\/+/, '')
}

/** Where to report a problem. */
export function feedbackUrl(): string {
  return window.haloHelpLinks?.feedbackUrl ?? DEFAULT_FEEDBACK_URL
}
