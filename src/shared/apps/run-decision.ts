export const RUN_DECISION_ERRORS = {
  expired: 'The decision deadline has passed',
  failed: 'The decision continuation failed',
  running: 'The decision continuation is in progress',
  unconfirmed: 'Could not confirm whether the answer was processed. Check the task before retrying.',
} as const
