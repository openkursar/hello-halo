/**
 * The team's first host comes back after its members elected a successor, over
 * the real Go gateway (`gateway/`): real federation managers on every node, a
 * real election through the hostless relay, and a restart of the first host.
 *
 *   R hosts the office; A, B, C join through the relay; R writes a record.
 *   R stops. The members confirm it offline and elect one of them, which claims
 *   the room and keeps writing.
 *   R starts again and hosts the office. The room refuses it; it takes the
 *   office back through the refused session, and every member follows it.
 *
 * Asserted: R holds the room again without anyone restarting, every node
 * follows R, the elected member's record reaches R, and R's next record reaches
 * every member. Skipped when the Go toolchain is unavailable.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'

import { createDatabaseManager } from '../../../../../src/main/platform/store/database-manager'
import { DEFAULT_OFFICE_SCOPE } from '../../../../../src/main/apps/federation/types'
import { FederationStore } from '../../../../../src/main/apps/federation/store'
import { AuthorityStore } from '../../../../../src/main/apps/federation/authority-store'
import {
  MIGRATION_NAMESPACE as FED_NS,
  migrations as fedMigrations,
} from '../../../../../src/main/apps/federation/migrations'
import { TeamStore } from '../../../../../src/main/apps/team/store'
import {
  MIGRATION_NAMESPACE as TEAM_NS,
  migrations as teamMigrations,
} from '../../../../../src/main/apps/team/migrations'
import { createFederationManager } from '../../../../../src/main/apps/runtime/federation/manager'
import { hasGo, makeIdentity, makeProof, startGoGateway, waitFor, type GoGateway, type TestIdentity } from './_go-gateway'

const OFFICE = 'office-owner-return'
const TOKEN = 'owner-return-token'
const EPOCH = 'epoch-1'

type Manager = ReturnType<typeof createFederationManager>

interface Node {
  name: string
  identity: TestIdentity
  dbm: ReturnType<typeof createDatabaseManager>
  fed: FederationStore
  team: TeamStore
  auth: AuthorityStore
  manager: Manager | null
}

describe.skipIf(!hasGo())('first host returns after its members elected a successor (real Go gateway)', () => {
  let gateway: GoGateway

  beforeAll(async () => {
    gateway = await startGoGateway()
  }, 60_000)

  afterAll(async () => {
    await gateway?.stop()
  })

  function makeNode(name: string): Node {
    const dbm = createDatabaseManager(':memory:')
    const db = dbm.getAppDatabase()
    dbm.runMigrations(db, FED_NS, fedMigrations)
    dbm.runMigrations(db, TEAM_NS, teamMigrations)
    return {
      name,
      identity: makeIdentity(),
      dbm,
      fed: new FederationStore(db),
      team: new TeamStore(db),
      auth: new AuthorityStore(db),
      manager: null,
    }
  }

  function start(node: Node, opts: { hostsRelay: boolean }): Manager {
    node.manager = createFederationManager({
      hostSend: () => false,
      hostListOfficeClients: () => [],
      federationStore: node.fed,
      teamStore: node.team,
      authorityStore: node.auth,
      verifyCredential: (token) => (token === TOKEN ? { officeId: OFFICE, scope: DEFAULT_OFFICE_SCOPE } : null),
      getLocalNodeId: () => node.identity.id,
      getLocalDisplayName: () => node.name,
      getGatewayUrl: opts.hostsRelay ? () => gateway.baseUrl : () => null,
      makeAuthProof: (nonce) => makeProof(node.identity, nonce),
    })
    return node.manager
  }

  /** A board record: the row the kernel writes, then its capture into the log. */
  function write(node: Node, id: string): void {
    const finding = { id, teamId: OFFICE, epochId: EPOCH, authorAppId: `app-${node.name}`, body: id, ref: null, createdAt: Date.now() }
    node.team.insertFinding(finding)
    node.manager!.getOfficeAuthority(OFFICE)!.captureLocalWrite({
      teamId: OFFICE, epochId: EPOCH, op: 'post_finding', payload: finding as unknown as Record<string, unknown>,
    })
  }

  const holds = (node: Node, id: string) => node.team.listFindingsByTeam(OFFICE).some((f) => f.id === id)
  const authorityOf = (node: Node) => node.auth.getAuthorityState(OFFICE)?.authorityNodeId ?? null

  it('takes the office back from the elected member, and no record is lost', async () => {
    const owner = makeNode('R')
    const members = ['A', 'B', 'C'].map(makeNode)
    const everyone = [owner, ...members]
    owner.team.insertTeam({
      id: OFFICE, name: 'Owner Return', owningSpaceId: 'space-r', goal: '', leadAppId: null,
      memberSourcing: 'manual', collabMode: 'structured', escalationRouting: 'lead', status: 'idle',
      currentEpochId: null, createdAt: Date.now(), updatedAt: Date.now(),
    } as Parameters<TeamStore['insertTeam']>[0])

    try {
      start(owner, { hostsRelay: true }).hostOffice(OFFICE)
      await waitFor(() => gateway.log().includes('host attached'), 10_000)
      for (const member of members) {
        const res = await start(member, { hostsRelay: false }).joinOffice({
          officeId: OFFICE,
          serverUrl: gateway.baseUrl,
          credentialToken: TOKEN,
          selfContext: { officeId: OFFICE, selfNodeId: member.identity.id },
          bringMembers: [{ appId: `app-${member.name}`, memberName: member.name }],
        })
        expect(res.ok).toBe(true)
      }
      await new Promise((r) => setTimeout(r, 2000))
      write(owner, 'before-away')
      await waitFor(() => members.every((m) => holds(m, 'before-away')), 10_000)

      // R goes away; the members elect one of themselves, which claims the room.
      owner.manager!.stopAll()
      owner.manager = null
      await waitFor(() => gateway.log().includes('host takeover'), 45_000)
      await waitFor(() => members.some((m) => authorityOf(m) === m.identity.id), 10_000)
      const elected = members.find((m) => authorityOf(m) === m.identity.id)!
      write(elected, 'while-away')
      await waitFor(() => members.every((m) => holds(m, 'while-away')), 10_000)

      // R starts again: it takes the office back without anyone restarting.
      const back = Date.now()
      start(owner, { hostsRelay: true }).hostOffice(OFFICE)
      await waitFor(
        () => authorityOf(owner) === owner.identity.id && members.every((m) => authorityOf(m) === owner.identity.id),
        60_000
      )
      await waitFor(() => (gateway.log().match(/host takeover/g) ?? []).length >= 2, 30_000)
      expect(Date.now() - back).toBeLessThan(60_000)
      const ownerTerm = owner.auth.getAuthorityState(OFFICE)!.term
      expect(ownerTerm).toBeGreaterThan(elected.auth.getAuthorityState(OFFICE)!.term - 1)
      expect(holds(owner, 'while-away')).toBe(true)

      // R's next record reaches every member.
      await new Promise((r) => setTimeout(r, 3000))
      write(owner, 'after-return')
      await waitFor(() => members.every((m) => holds(m, 'after-return')), 20_000)
      for (const node of everyone) {
        for (const id of ['before-away', 'while-away', 'after-return']) expect(holds(node, id)).toBe(true)
      }
    } finally {
      for (const node of everyone) node.manager?.stopAll()
      for (const node of everyone) node.dbm.closeAll()
    }
  }, 180_000)
})
