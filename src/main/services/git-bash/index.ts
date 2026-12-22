/**
 * Windows shell discovery and recovery. Packaged builds include a ready-to-run
 * Git Bash; the installer and chat-only fallback support missing runtimes.
 */

export {
  detectGitBash,
  resolveGitBashAvailability,
  setGitBashPathEnv,
  getAppLocalGitBashDir,
  isAppLocalInstallation,
  type GitBashDetectionResult,
  type GitBashAvailability,
} from './detection'

export {
  downloadAndInstallGitBash,
  getEstimatedDownloadSize,
  getPortableGitVersion,
  type DownloadProgress,
  type ProgressCallback,
} from './installer'

export {
  createMockBash,
  cleanupMockBash,
  isMockBashMode,
  getMockBashErrorMessage,
  getMockBashDir,
} from './mock'
