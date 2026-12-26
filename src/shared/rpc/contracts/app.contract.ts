/**
 * App-management RPC contract (passthrough). Exposes the AppManager and
 * AppRuntime request/response surface to the renderer. Handler bodies and
 * return shapes are preserved verbatim by the IPC layer; this contract only
 * pins the channel names and the exposed `window.halo.*` method names.
 */
import { rawRpcMethod } from '../define'

export const appRpc = {
  // Apps Management
  appList: rawRpcMethod('app:list'),
  appGet: rawRpcMethod('app:get'),
  appInstall: rawRpcMethod('app:install'),
  appUninstall: rawRpcMethod('app:uninstall'),
  appReinstall: rawRpcMethod('app:reinstall'),
  appDelete: rawRpcMethod('app:delete'),
  appPause: rawRpcMethod('app:pause'),
  appResume: rawRpcMethod('app:resume'),
  appTrigger: rawRpcMethod('app:trigger'),
  appStartRun: rawRpcMethod('app:start-run'),
  appGetState: rawRpcMethod('app:get-state'),
  appGetStudioSummary: rawRpcMethod('app:get-studio-summary'),
  appListPeople: rawRpcMethod('app:list-people'),
  appGetAllStates: rawRpcMethod('app:get-all-states'),
  appGetPendingEntries: rawRpcMethod('app:get-pending-entries'),
  appGetPendingInbox: rawRpcMethod('app:get-pending-inbox'),
  appRetryEscalationContinuation: rawRpcMethod('app:retry-escalation-continuation'),
  appConfirmEscalationDeadline: rawRpcMethod('app:confirm-escalation-deadline'),
  appDismissEscalation: rawRpcMethod('app:dismiss-escalation'),
  appCloseRun: rawRpcMethod('app:close-run'),
  appStopRun: rawRpcMethod('app:stop-run'),
  appGetCapabilityInventory: rawRpcMethod('app:get-capability-inventory'),
  appPreviewSpaceChange: rawRpcMethod('app:preview-space-change'),
  appGetActivity: rawRpcMethod('app:get-activity'),
  appGetActivityEntry: rawRpcMethod('app:get-activity-entry'),
  appGetSession: rawRpcMethod('app:get-session'),
  appGetRuns: rawRpcMethod('app:get-runs'),
  appGetRunStats: rawRpcMethod('app:get-run-stats'),
  appGetOverview: rawRpcMethod('app:get-overview'),
  appRespondEscalation: rawRpcMethod('app:respond-escalation'),
  appContinueRun: rawRpcMethod('app:continue-run'),
  appInjectRun: rawRpcMethod('app:inject-run'),
  appUpdateConfig: rawRpcMethod('app:update-config'),
  appUpdateFrequency: rawRpcMethod('app:update-frequency'),
  appUpdateOverrides: rawRpcMethod('app:update-overrides'),
  appRenameTag: rawRpcMethod('app:rename-tag'),
  appListTags: rawRpcMethod('app:list-tags'),
  appUpdateSpec: rawRpcMethod('app:update-spec'),
  appGetAuthorSpec: rawRpcMethod('app:get-author-spec'),
  appAdoptAuthorVersion: rawRpcMethod('app:adopt-author-version'),
  appGrantPermission: rawRpcMethod('app:grant-permission'),
  appRevokePermission: rawRpcMethod('app:revoke-permission'),
  appSetUpgradeStrategy: rawRpcMethod('app:set-upgrade-strategy'),

  // App Import / Export
  appExportSpec: rawRpcMethod('app:export-spec'),
  appImportSpec: rawRpcMethod('app:import-spec'),
  appOpenSkillFolder: rawRpcMethod('app:open-skill-folder'),
  // Romanization lives in main so its dictionary stays out of the renderer bundle.
  appDeriveSkillCommandName: rawRpcMethod('app:derive-skill-command-name'),
  appListAvailableSkills: rawRpcMethod('app:list-available-skills'),
  appListAvailableSkillsForSpace: rawRpcMethod('app:list-available-skills-for-space'),
  appListEffectiveMcpApps: rawRpcMethod('app:list-effective-mcp-apps'),
  appGetDataPath: rawRpcMethod('app:get-data-path'),
  appOpenDataFolder: rawRpcMethod('app:open-data-folder'),
  appClearMemory: rawRpcMethod('app:clear-memory'),
  appGetMemoryStatus: rawRpcMethod('app:memory-status'),
  appConsolidateMemory: rawRpcMethod('app:memory-consolidate'),
  appReminderCounts: rawRpcMethod('app:reminder-counts'),
  appListReminders: rawRpcMethod('app:reminders-list'),
  appCancelReminder: rawRpcMethod('app:reminder-cancel'),
  appMoveSpace: rawRpcMethod('app:move-space'),

  // App Chat
  appChatSend: rawRpcMethod('app:chat-send'),
  appChatStop: rawRpcMethod('app:chat-stop'),
  appChatInject: rawRpcMethod('app:chat-inject'),
  appChatWithdraw: rawRpcMethod('app:chat-withdraw'),
  appChatStatus: rawRpcMethod('app:chat-status'),
  appChatMessages: rawRpcMethod('app:chat-messages'),
  appChatTranscript: rawRpcMethod('app:chat-transcript'),
  appChatMessageThoughts: rawRpcMethod('app:chat-message-thoughts'),
  appChatSessionState: rawRpcMethod('app:chat-session-state'),
  appChatClear: rawRpcMethod('app:chat-clear'),
  appChatRestart: rawRpcMethod('app:chat-restart'),
  appChatsClearable: rawRpcMethod('app:chats-clearable'),
  appChatsClearAll: rawRpcMethod('app:chats-clear-all'),
  appImChatMessages: rawRpcMethod('app:im-chat-messages'),
  appImChatClear: rawRpcMethod('app:im-chat-clear'),
  appImChatStop: rawRpcMethod('app:im-chat-stop'),

  // Native multi-session lifecycle (create / fork / delete). Listing and
  // renaming reuse the generic im-sessions RPC (imSessionsList /
  // imSessionsSetCustomName), which already covers 'local'-source sessions.
  appSessionCreate: rawRpcMethod('app:session-create'),
  appSessionFork: rawRpcMethod('app:session-fork'),
  appSessionDelete: rawRpcMethod('app:session-delete'),
}
