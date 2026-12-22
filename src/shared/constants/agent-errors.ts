/**
 * Agent failure texts the main process stores in English and the renderer
 * shows in the interface language. Persisted as-is in the message, so an API
 * reader still gets readable English.
 */

export const EMPTY_MODEL_RESPONSE = 'Unexpected empty response. Check logs in Settings > System > Logs.'

export const COMMAND_ENVIRONMENT_NOT_INSTALLED_ERROR =
  'Command execution environment not installed. Please restart the app and complete setup, or install manually in settings.'

export const PROJECT_GOAL_DESKTOP_ONLY = 'Only the desktop app can change the goal while project tools are in use.'

export const PROJECT_ANSWER_DESKTOP_ONLY = 'Only the desktop app can answer this question while project tools are in use.'
