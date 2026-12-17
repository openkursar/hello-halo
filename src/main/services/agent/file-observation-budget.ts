export const MAX_OBSERVED_CHARS = 256 * 1024
export const MAX_OBSERVED_CHANGES = 128

export function fileObservationDeadline(): number {
  return performance.now() + 8
}
