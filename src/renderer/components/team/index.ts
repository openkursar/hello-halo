/** Barrel for the Digital Team renderer components. */
import { lazy } from 'react'
export { TeamTabContent } from './TeamTabContent'
export { TeamList } from './TeamList'
export { TeamView } from './TeamView'
// Native tasks embedded in the homepage without the team management sidebars.
export { TeamConversationHost } from './TeamConversationHost'
/** The same host, loaded the first time a team task is opened, so the space page does not carry it before. */
export const TeamConversationHostLazy = lazy(() => import('./TeamConversationHost').then(module => ({ default: module.TeamConversationHost })))
// The temporary team an ordinary conversation started: its bar above the composer, and a member's work in place of the chat.
export { TeamCollabBar, TeamCollabMemberView } from './TeamCollabBar'
export { TeamCreateDialog } from './TeamCreateDialog'
