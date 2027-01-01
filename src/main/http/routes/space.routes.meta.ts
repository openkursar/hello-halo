import type { RouteModuleMeta } from './_meta-types'

/**
 * Two groups out of one file: spaces themselves belong to `workspace`, the
 * conversations nested under them belong to `conversation`. Where a route
 * lives on disk and where someone looks for it are different questions.
 */
export const MODULE: RouteModuleMeta = {
  file: 'space',
  routes: {
    'GET /api/spaces/halo': {
      expose: 'ai',
      group: 'workspace',
      summary: 'Read the built-in temporary space',
      returns: '{"success":true,"data":{"id":"halo-temp","name":"Halo","path":"/…","isTemp":true}}',
      notes: 'The scratch space behind Halo\'s temporary sessions. Its id is the fixed string "halo-temp", not a uuid, and it always exists — but GET /api/spaces leaves it out, so it is reachable only through this route.',
    },

    'GET /api/spaces/default-path': {
      expose: 'ai',
      group: 'workspace',
      summary: 'Read the directory new spaces are created under',
      returns: '{"success":true,"data":"/Users/me/HaloSpaces"}',
    },

    'GET /api/spaces': {
      expose: 'ai',
      group: 'workspace',
      summary: 'List all spaces',
      returns: '{"success":true,"data":[{"id":"<uuid>","name":"Work","path":"/…"}]}',
      notes: [
        'Start here when you need a spaceId. $HALO_SPACE_ID is the space this conversation is in, and the one to assume when the user does not name another.',
        'Any space here can be addressed, not just your own — pass its id where a route takes one. Say which space you acted on whenever it was not $HALO_SPACE_ID.',
        'The built-in temporary space is not in this list; GET /api/spaces/halo is the only way to it. Do not answer "how many spaces do I have" from a raw count without saying so.',
      ].join('\n'),
    },

    'POST /api/spaces': {
      expose: 'ai',
      group: 'workspace',
      summary: 'Create a space',
      body: '{"name":"Product research","icon":"📚"}',
      returns: '{"success":true,"data":{"id":"<uuid>","name":"Product research","path":"/…"}}',
      notes: 'customPath is optional; omit it to create under the default directory.',
    },

    'PUT /api/spaces/reorder': {
      expose: 'ai',
      group: 'workspace',
      summary: 'Set the display order of spaces',
      body: '{"spaceIds":["<uuid>","<uuid>","<uuid>"]}',
      returns: '{"success":true}',
      impact: 'reversible',
      notes: 'Send every space id in the order you want. A partial list scrambles the rest — call GET /api/spaces first and reorder that full list.',
    },

    'GET /api/spaces/:spaceId': {
      expose: 'ai',
      group: 'workspace',
      summary: 'Read one space',
      returns: '{"success":true,"data":{"id":"<uuid>","name":"Work","path":"/…"}}',
      notes: 'Add ?includeDeletionImpact=true only when preparing a deletion. The response then includes deletionEffect and deletionImpact {digitalHumans:[{id,name}],activeWorkCount}; ordinary reads do not compute that impact.',
    },

    'PUT /api/spaces/:spaceId': {
      expose: 'ai',
      group: 'workspace',
      summary: 'Rename a space or change its icon',
      body: '{"name":"Renamed space"}',
      returns: '{"success":true,"data":{...updated space}}',
      impact: 'reversible',
    },

    'PUT /api/spaces/:spaceId/working-dir': {
      expose: 'ai',
      group: 'workspace',
      summary: 'Point a space at another working directory',
      body: '{"workingDir":"/absolute/path/to/existing/folder"}',
      returns: '{"success":true,"data":{...updated space}} | {"success":false,"error":"That folder does not exist."}',
      impact: 'reversible',
      notes: 'Confirm with the user first, saying which space’s folder you are changing: its digital humans work in the new folder too, and the files they may send come from there. The folder must already exist, given by its full path, outside Halo’s and the engine’s own data folders; nothing is moved, created or deleted. Conversations keep their history. Refused while a reply, run or background task is going in the space, or while another change of it is under way. The default space cannot be changed.',
    },

    'GET /api/spaces/:spaceId/preferences': {
      expose: 'ai',
      group: 'workspace',
      summary: 'Read a space\'s preferences (layout, memory settings)',
      returns: '{"success":true,"data":{"memory":{"enabled":true,"autoConsolidate":true,"cadence":"diligent"}}}',
      notes: 'Absent memory fields mean the defaults: memory on, auto-consolidation on, cadence "diligent".',
    },

    'PUT /api/spaces/:spaceId/preferences': {
      expose: 'ai',
      group: 'workspace',
      summary: 'Change a space\'s preferences, e.g. turn its shared memory on or off',
      body: '{"memory":{"enabled":false}}',
      returns: '{"success":true,"data":{...updated space}}',
      impact: 'reversible',
      notes: 'Merged into what is stored. memory.enabled turns the memory shared by the space\'s conversations on/off (files are kept); memory.autoConsolidate turns automatic consolidation on/off; memory.cadence is "diligent", "balanced" or "economical". Applies to new conversations.',
    },

    'GET /api/spaces/:spaceId/memory': {
      expose: 'ai',
      group: 'workspace',
      summary: 'Read the state of a space\'s memory',
      returns: '{"success":true,"data":{"exists":true,"totalBytes":48213,"topicCount":7,"lastConsolidatedAt":"2026-09-26T08:00:00.000Z","lastAttempt":{"at":"…","outcome":"committed"},"consolidating":false}}',
    },

    'POST /api/spaces/:spaceId/memory/consolidate': {
      expose: 'ai',
      group: 'workspace',
      summary: 'Consolidate a space\'s memory now',
      returns: '{"success":true,"data":{"started":true}}',
      impact: 'reversible',
      notes: 'Returns once started; the work runs in the background and uses the model. started:false with reason "already-running" or "empty". Every consolidation keeps a restorable snapshot.',
    },

    'DELETE /api/spaces/:spaceId': {
      expose: 'ai',
      group: 'workspace',
      summary: 'Delete a workspace while preserving its digital humans',
      returns: '{"success":true}',
      impact: 'irreversible',
      notes: [
        'Read GET /api/spaces/:spaceId?includeDeletionImpact=true before confirming: its digitalHumans move to Halo Workspace with memory and conversations intact, and activeWorkCount ongoing items are stopped.',
        'Workspace conversations and Halo-owned workspace files are permanently deleted. For legacy projects (deletionEffect: verified-project-data), only verified workspace data is deleted; unverified data stays in place. External project files are kept. Digital humans living elsewhere are preserved too, including legacy storage dependencies.',
        'Name the file loss, digital-human relocation and stopped work and get the user to agree before running this. There is no undo for deleted workspace data.',
      ].join('\n'),
    },

    'POST /api/spaces/:spaceId/open': {
      expose: 'ai',
      group: 'workspace',
      summary: 'Get a space working directory path',
      returns: '{"success":true,"data":{"path":"/Users/me/HaloSpaces/work"}}',
      notes: 'Returns the path only. It opens nothing — use this to find where a space keeps its files.',
    },

    'POST /api/spaces/:spaceId/conversation-categories/read': {
      expose: 'ai',
      group: 'conversation',
      summary: 'Read sidebar categories, assignments, pins and hidden team tasks',
      body: '{}',
      returns: '{success:true,data:{context,revision,groups:[{id,name,count}],byRow:{[key]:{ref,categoryId}},states?:{[key]:{ref,pinned,hidden}},nextCursor?}}',
      notes: [
        'Start with {}. While nextCursor exists, send {context,knownRevision:revision,cursor:nextCursor} and combine pages before assuming a row is uncategorized. For specific rows use cursor:{exact:true,refs:[...]} with context and knownRevision.',
        'This is not a conversation list. Get titles and IDs from the conversation, digital-human or team lists. Refs: {kind:"chat",conversationId}, {kind:"app",appId,conversationId}, {kind:"team",teamId,epochId}. Row keys are conversationId or team:<teamId>:<epochId>.',
      ].join('\n'),
    },
    'PATCH /api/spaces/:spaceId/conversation-categories': {
      expose: 'ai',
      group: 'conversation',
      summary: 'Manage categories, batch move conversations, pin rows or hide and restore team tasks',
      body: '{"context":"<from read>","revision":"<from read>","patch":{"edit":{"type":"create","group":{"id":"new","name":"Research"}},"moves":[{"ref":{"kind":"chat","conversationId":"<uuid>"},"expected":null,"categoryId":"new"}]}}',
      returns: '{success:true,data:{context,revision,delta:{edit?,moves?,state?,skipped?},undo?}}',
      notes: [
        'Use the latest context and revision. The example creates and files together: use the temporary ID for every move, then use delta.edit.group.id. Names: up to 40 characters.',
        'For existing categories send patch.moves alone. expected is the current category ID, categoryId the destination; null means uncategorized on either side. Max 500 distinct rows and 96 KiB per patch. On conflict re-read and preserve intervening changes.',
        'Other patch.edit forms: {type:"rename",id,expectedName,name}, {type:"reorder",id,targetId}, {type:"remove",id,expectedName,expectedCount}. Removing a category keeps the conversations.',
        'Send patch.state alone: {type:"pin",ref,pinned:true|false}, {type:"hide"|"restore",ref} for one team task, or {type:"restoreAll",teamId}. Tasks awaiting user input cannot be hidden. Only change pins or visibility when requested.',
      ].join('\n'),
    },

    'GET /api/spaces/:spaceId/conversations': {
      expose: 'ai',
      group: 'conversation',
      summary: 'List conversations in a space',
      returns: '{"success":true,"data":[{"id":"<uuid>","title":"…","starred":false}]}',
    },

    'POST /api/spaces/:spaceId/conversations': {
      expose: 'ai',
      group: 'conversation',
      summary: 'Create an empty conversation',
      body: '{"title":"Weekly report"}',
      returns: '{"success":true,"data":{"id":"<uuid>","title":"Weekly report"}}',
      notes: [
        'Optional body field: reasoningEffort (off|minimal|low|medium|high|xhigh|max) — how hard it thinks; omit to follow the model\'s configured effort. Creates it empty. Make Halo reply in it with POST /api/agent/message — a conversation you made yourself is the safe target for that, since a turn you start there cannot interrupt one the user is having.',
        'Optional body field: ephemeral (boolean) — for a view that shows the transcript itself (the knowledge base chat): it is left out of every conversation list and search, and deleted at the next start of Halo unless deleted before. Leave it out for a conversation the user should see.',
      ].join('\n'),
    },

    'GET /api/spaces/:spaceId/conversations/:conversationId': {
      expose: 'ai',
      group: 'conversation',
      summary: 'Read a conversation with its messages',
      returns: '{"success":true,"data":{"id":"<uuid>","messages":[{"id":"<uuid>","role":"user","content":"…"}]}}',
      notes: [
        'Long conversations return a lot of text. Read one only when you need its content.',
        'Each message carries its own id — that is the messageId the /thoughts route takes, and the only place to get one.',
      ].join('\n'),
    },

    'PUT /api/spaces/:spaceId/conversations/:conversationId': {
      expose: 'ai',
      group: 'conversation',
      summary: 'Update a conversation title or metadata',
      body: '{"title":"Renamed conversation"}',
      returns: '{"success":true,"data":{...updated conversation}}',
      notes: 'modelSourceId + modelId (always both; sourceId is a uuid from GET /api/config) pin the account and model the conversation runs on. A pin naming an account that no longer exists is not rejected: the conversation runs on the current global account until it is pinned again.',
      impact: 'reversible',
    },

    'DELETE /api/spaces/:spaceId/conversations/:conversationId': {
      expose: 'ai',
      group: 'conversation',
      summary: 'Delete a conversation',
      returns: '{"success":true}',
      impact: 'irreversible',
      notes: [
        'Removes the conversation file and its reasoning history from disk with no backup.',
        'Confirm with the user first — there is no undo.',
      ].join('\n'),
    },

    // Renderer plumbing: the UI appends and patches message records as a turn
    // streams. Writing history directly would let fabricated turns look real.
    'POST /api/spaces/:spaceId/conversations/:conversationId/messages': { expose: 'internal' },
    'PUT /api/spaces/:spaceId/conversations/:conversationId/messages/last': { expose: 'internal' },
    'GET /api/spaces/:spaceId/conversations/:conversationId/messages/:messageId/thoughts': {
      expose: 'ai',
      group: 'conversation',
      summary: 'Read the reasoning and tool calls behind one message',
      returns: '{"success":true,"data":[{"id":"…","type":"…","content":"…","timestamp":"…","toolName":"…","toolInput":{},"toolOutput":"…"}]}',
      notes: [
        'Wrong ids return an empty array, not a 404 — an empty result does not prove the message had no thoughts.',
        'toolInput and toolOutput are the raw arguments and results of that turn, so this gets long fast. Read it to diagnose what Halo actually did, not as a way to read a conversation.',
      ].join('\n'),
    },

    'POST /api/spaces/:spaceId/conversations/:conversationId/star': {
      expose: 'ai',
      group: 'conversation',
      summary: 'Star or unstar a conversation',
      body: '{"starred":true}',
      returns: '{"success":true}',
      impact: 'reversible',
    },
    'POST /api/spaces/:spaceId/forget': { expose: 'internal' },
  },
}
