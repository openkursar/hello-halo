/** Host-only naming contract. Neither imported specs nor JSON events carry provenance. */
export const ownerNaming = Symbol('ownerNaming')
export const catalogNaming = Symbol('catalogNaming')
export type OwnerNaming = typeof ownerNaming
export type CatalogNaming = typeof catalogNaming

type App = { id: string; spec: { name: string }; specId?: string }
const names = new WeakMap<object, { id: string; name: string; specId?: string; source: OwnerNaming | CatalogNaming }>()

export function markAppName<T extends App>(app: T, source?: OwnerNaming | CatalogNaming): T {
  if (source === ownerNaming || source === catalogNaming) {
    names.set(app.spec, { id: app.id, name: app.spec.name, specId: app.specId, source })
  }
  return app
}

export function verifiedAppName(app: App | null | undefined, ownerOnly = false): string | undefined {
  if (!app) return
  const proof = names.get(app.spec)
  if (proof && (!ownerOnly || proof.source === ownerNaming) && proof.id === app.id && proof.name === app.spec.name &&
      proof.specId === app.specId && proof.name && proof.name.length <= 256) return proof.name
}

// Bind each field to its original value and identity across event spreads. JSON drops symbol keys.
const teamProof = Symbol('teamName')
const memberProof = Symbol('memberName')
const specProof = Symbol('specId')
const recipientProof = Symbol('recipientAppName')

export function teamNameFields(id: string | undefined, teamName: string | undefined) {
  return id && teamName ? { teamName, [teamProof]: { id, teamName } } : {}
}

export function memberNameFields(teamId: string, appId: string, memberName: string | undefined) {
  return memberName ? { memberName, [memberProof]: { teamId, appId, memberName } } : {}
}

export function appSpecFields(app: App | null) {
  return verifiedAppName(app) && app?.specId && app.specId.length <= 256 &&
    (app.specId === app.spec.name || names.get(app.spec)?.source === catalogNaming)
    ? { specId: app.specId, [specProof]: { id: app.id, specId: app.specId } } : {}
}

export function recipientNameFields(app: App | null | undefined) {
  const recipientAppName = verifiedAppName(app)
  return recipientAppName && app ? { recipientAppName, [recipientProof]: { id: app.id, recipientAppName } } : {}
}

type Fields = Record<string, unknown>
export function hasTeamName(props: Fields): boolean {
  const proof = Reflect.get(props, teamProof)
  return !!proof && proof.id === props.teamId && proof.teamName === props.teamName
}

export function hasMemberName(item: Fields, teamId: unknown): boolean {
  const proof = Reflect.get(item, memberProof)
  return !!proof && proof.teamId === teamId && proof.appId === item.appId && proof.memberName === item.memberName
}

export function hasSpecId(props: Fields): boolean {
  const proof = Reflect.get(props, specProof)
  return !!proof && proof.id === props.appId && proof.specId === props.specId
}

export function hasRecipientName(props: Fields): boolean {
  const proof = Reflect.get(props, recipientProof)
  return !!proof && proof.id === props.recipientAppId && proof.recipientAppName === props.recipientAppName
}
