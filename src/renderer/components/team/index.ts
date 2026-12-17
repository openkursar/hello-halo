/** Barrel for the Digital Team renderer components. */
import { lazy } from 'react'
export { TeamTabContent } from './TeamTabContent'
export { TeamList } from './TeamList'
export { TeamView } from './TeamView'
/** Load the homepage conversation only when a team task opens. */
export const TeamConversationHostLazy = lazy(() => import('./TeamConversationHost').then(module => ({ default: module.TeamConversationHost })))
// The temporary team an ordinary conversation started: its bar above the composer, and a member's work in place of the chat.
export { TeamCollabBar, TeamCollabMemberView } from './TeamCollabBar'
export { TeamCreateDialog } from './TeamCreateDialog'
