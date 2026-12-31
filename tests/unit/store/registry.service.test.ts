import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { existsSync, mkdirSync, readFileSync } from "fs"
import { dirname, join } from "path"
import { homedir } from "os"
import { catalogNaming } from "../../../src/main/services/analytics/reporting-names"

const { getAppManagerMock, getAppRuntimeMock, loadProductConfigMock, authorizeInstallMock, completeInstallIntentMock } =
  vi.hoisted(() => ({
    getAppManagerMock: vi.fn(),
    getAppRuntimeMock: vi.fn(),
    loadProductConfigMock: vi.fn(),
    authorizeInstallMock: vi.fn(),
    completeInstallIntentMock: vi.fn(),
  }))

// Stubbed so ledger calls are observable on sources whose real driver has no
// ledger. What a driver without one does is install-orders.test.ts's subject.
vi.mock("../../../src/main/store/backend/install-orders", () => ({
  authorizeInstall: authorizeInstallMock,
  completeInstallIntent: completeInstallIntentMock,
}))

vi.mock("../../../src/main/apps/manager", () => ({
  getAppManager: getAppManagerMock,
}))

vi.mock("../../../src/main/apps/runtime", () => ({
  getAppRuntime: getAppRuntimeMock,
}))

vi.mock("../../../src/main/services/proxy-fetch", () => ({
  proxyFetch: (url: string | URL, init?: RequestInit) => fetch(String(url), init),
}))

vi.mock("../../../src/main/foundation/product-config", () => ({
  loadProductConfig: loadProductConfigMock,
  // config.service indirectly imports getDataFolderName via the same
  // module; provide a deterministic fallback so the test mock surface
  // matches the production export set.
  getDataFolderName: () => "halo-test",
}))

import {
  initRegistryService,
  shutdownRegistryService,
  addRegistry,
  refreshIndex,
  checkUpdates,
  getAppDetail,
  listApps,
  installFromStore,
  applyUpgrade,
  previewUpgrade,
  recordStoreOriginals,
  getRegistries,
  onSyncStatusChanged,
} from "../../../src/main/store/registry.service"
import { createDatabaseManager } from "../../../src/main/platform/store/database-manager"
import { AppManagerStore } from "../../../src/main/apps/manager/store"
import { createAppManagerService } from "../../../src/main/apps/manager/service"
import { MIGRATION_NAMESPACE, migrations } from "../../../src/main/apps/manager/migrations"
import type { DatabaseManager } from "../../../src/main/platform/store/types"
import type { RegistryIndex } from "../../../src/shared/store/store-types"
import type { AppSpec, SkillSpec } from "../../../src/shared/apps/spec-types"
import type { SkillSpec as InstalledSkillSpec } from "../../../src/main/apps/spec"
import { sameSkillSource } from "../../../src/main/services/skills"
import type { SkillInstallationState } from "../../../src/shared/types/skills"

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  })
}

function textResponse(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/plain" },
  })
}

// Unmocked URLs (split index shards, other registries) must 404 rather than
// throw: a 404 makes the HaloAdapter fall back to legacy index.json without
// retry delays, keeping the init-time background sync fast and deterministic.
function notFoundResponse(): Response {
  return new Response("not found", { status: 404 })
}

// initRegistryService kicks off a non-blocking syncAll; refreshIndex skips
// registries that are still mid-flight. Record terminal sync statuses so
// tests can await the background sync instead of racing it.
function trackSyncSettled(): string[] {
  const settled: string[] = []
  onSyncStatusChanged((event) => {
    if (event.status !== "syncing") settled.push(event.registryId)
  })
  return settled
}

describe("registry.service", () => {
  const fetchMock = vi.fn<[RequestInfo | URL], Promise<Response>>()
  let db: DatabaseManager

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal("fetch", fetchMock)
    mkdirSync(join(homedir(), ".halo-dev"), { recursive: true })
    db = createDatabaseManager(":memory:")
    getAppManagerMock.mockReset()
    getAppRuntimeMock.mockReset()
    getAppManagerMock.mockReturnValue(null)
    getAppRuntimeMock.mockReturnValue(null)
    // Default: no product.json overrides (open-source build behaviour)
    loadProductConfigMock.mockReturnValue({ authProviders: [], registryOverrides: undefined })
    authorizeInstallMock.mockReset()
    completeInstallIntentMock.mockReset()
    authorizeInstallMock.mockResolvedValue(null)
  })

  afterEach(() => {
    shutdownRegistryService()
    db.closeAll()
    vi.unstubAllGlobals()
  })

  it("lazily initializes and degrades to empty results without a db", async () => {
    // No explicit init: ensureInitialized() runs without a DatabaseManager,
    // so queries must return empty without throwing or touching the network.
    const apps = await listApps()
    expect(apps).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("checks updates against the installed app registry when slugs collide", async () => {
    const officialIndex: RegistryIndex = {
      version: 1,
      generated_at: "2026-02-24T00:00:00.000Z",
      source: "https://openkursar.github.io/digital-human-protocol",
      apps: [
        {
          slug: "shared-app",
          name: "Shared App",
          version: "1.0.0",
          author: "official",
          description: "Official version",
          type: "automation",
          format: "bundle",
          path: "packages/digital-humans/shared-app",
          category: "other",
          tags: [],
        },
      ],
    }

    const customIndex: RegistryIndex = {
      version: 1,
      generated_at: "2026-02-24T00:00:00.000Z",
      source: "https://example.com/registry",
      apps: [
        {
          slug: "shared-app",
          name: "Shared App",
          version: "2.0.0",
          author: "custom",
          description: "Custom newer version",
          type: "automation",
          format: "bundle",
          path: "packages/digital-humans/shared-app",
          category: "other",
          tags: [],
        },
      ],
    }

    fetchMock.mockImplementation(async (input) => {
      const url = String(input)
      if (url === "https://openkursar.github.io/digital-human-protocol/index.json") {
        return jsonResponse(officialIndex)
      }
      if (url === "https://example.com/registry/index.json") {
        return jsonResponse(customIndex)
      }
      return notFoundResponse()
    })

    const settled = trackSyncSettled()
    initRegistryService({ db })

    const custom = addRegistry({
      name: "Custom Registry",
      url: "https://example.com/registry",
      enabled: true,
    })

    await vi.waitFor(() => expect(settled).toContain("official"))
    await refreshIndex()

    const updates = await checkUpdates([
      {
        id: "installed-1",
        spec: {
          name: "Shared App",
          version: "1.5.0",
          store: {
            slug: "shared-app",
            registry_id: custom.id,
          },
        },
      },
    ])

    expect(updates).toHaveLength(1)
    expect(updates[0].latestVersion).toBe("2.0.0")
    expect(updates[0].entry.author).toBe("custom")
  })

  it("re-fetches spec when cached version does not match latest index", async () => {
    const indexV1: RegistryIndex = {
      version: 1,
      generated_at: "2026-02-24T00:00:00.000Z",
      source: "https://openkursar.github.io/digital-human-protocol",
      apps: [
        {
          slug: "cache-app",
          name: "Cache App",
          version: "1.0.0",
          author: "tester",
          description: "Cache test",
          type: "automation",
          format: "bundle",
          path: "packages/digital-humans/cache-app",
          category: "other",
          tags: [],
        },
      ],
    }

    const indexV2: RegistryIndex = {
      ...indexV1,
      generated_at: "2026-02-25T00:00:00.000Z",
      apps: [{ ...indexV1.apps[0], version: "2.0.0" }],
    }

    const specV1 = `
name: "Cache App"
version: "1.0.0"
author: "tester"
description: "Cache test"
type: automation
system_prompt: "run"
store:
  slug: "cache-app"
`

    const specV2 = `
name: "Cache App"
version: "2.0.0"
author: "tester"
description: "Cache test"
type: automation
system_prompt: "run"
store:
  slug: "cache-app"
`

    let currentIndex = indexV1
    let currentSpec = specV1

    fetchMock.mockImplementation(async (input) => {
      const url = String(input)
      if (url === "https://openkursar.github.io/digital-human-protocol/index.json") {
        return jsonResponse(currentIndex)
      }
      if (url === "https://openkursar.github.io/digital-human-protocol/packages/digital-humans/cache-app/spec.yaml") {
        return textResponse(currentSpec)
      }
      return notFoundResponse()
    })

    const settled = trackSyncSettled()
    initRegistryService({ db })

    await vi.waitFor(() => expect(settled).toContain("official"))
    await refreshIndex()
    const first = await getAppDetail("cache-app")
    expect(first.spec.version).toBe("1.0.0")

    currentIndex = indexV2
    currentSpec = specV2

    await refreshIndex()
    const second = await getAppDetail("cache-app")
    expect(second.spec.version).toBe("2.0.0")

    const specFetchCalls = fetchMock.mock.calls.filter(([input]) =>
      String(input).endsWith("/packages/digital-humans/cache-app/spec.yaml")
    )
    expect(specFetchCalls).toHaveLength(2)
  })

  it("installs bundle app and persists store provenance metadata", async () => {
    const index: RegistryIndex = {
      version: 1,
      generated_at: "2026-02-24T00:00:00.000Z",
      source: "https://openkursar.github.io/digital-human-protocol",
      apps: [
        {
          slug: "install-app",
          name: "Install App",
          version: "1.2.3",
          author: "tester",
          description: "Install test",
          type: "automation",
          format: "bundle",
          path: "packages/digital-humans/install-app",
          category: "other",
          tags: [],
        },
      ],
    }

    const specYaml = `
name: "Install App"
version: "1.2.3"
author: "tester"
description: "Install test"
type: automation
system_prompt: "run"
store:
  slug: "install-app"
  category: "other"
`

    const installSpy = vi.fn().mockResolvedValue("app-installed-1")
    getAppManagerMock.mockReturnValue({
      install: installSpy,
    })

    fetchMock.mockImplementation(async (input) => {
      const url = String(input)
      if (url === "https://openkursar.github.io/digital-human-protocol/index.json") {
        return jsonResponse(index)
      }
      if (url === "https://openkursar.github.io/digital-human-protocol/packages/digital-humans/install-app/spec.yaml") {
        return textResponse(specYaml)
      }
      return notFoundResponse()
    })

    const settled = trackSyncSettled()
    initRegistryService({ db })

    await vi.waitFor(() => expect(settled).toContain("official"))
    await refreshIndex()

    const appId = await installFromStore("install-app", "space-1", { threshold: 10 })
    expect(appId).toBe("app-installed-1")

    expect(installSpy).toHaveBeenCalledTimes(1)
    const [spaceId, installedSpec, userConfig] = installSpy.mock.calls[0]
    expect(spaceId).toBe("space-1")
    expect(userConfig).toEqual({ threshold: 10 })
    expect(installedSpec.store).toMatchObject({
      slug: "install-app",
      registry_id: "official",
    })
  })

  it("rolls back the installed app (deactivate → uninstall → deleteApp) when a required skill fails", async () => {
    const index: RegistryIndex = {
      version: 1,
      generated_at: "2026-02-24T00:00:00.000Z",
      source: "https://openkursar.github.io/digital-human-protocol",
      apps: [
        {
          slug: "rollback-app",
          name: "Rollback App",
          version: "1.0.0",
          author: "tester",
          description: "Rollback test",
          type: "automation",
          format: "bundle",
          path: "packages/digital-humans/rollback-app",
          category: "other",
          tags: [],
        },
      ],
    }

    // Declares a required skill that does not exist in any registry,
    // forcing installRequiredSkills to fail after the app is installed.
    const specYaml = `
name: "Rollback App"
version: "1.0.0"
author: "tester"
description: "Rollback test"
type: automation
system_prompt: "run"
requires:
  skills:
    - missing-skill
store:
  slug: "rollback-app"
  category: "other"
`

    const installSpy = vi.fn().mockResolvedValue("app-rollback-1")
    const uninstallSpy = vi.fn().mockResolvedValue(undefined)
    const deleteAppSpy = vi.fn().mockResolvedValue(undefined)
    getAppManagerMock.mockReturnValue({
      install: installSpy,
      uninstall: uninstallSpy,
      deleteApp: deleteAppSpy,
      listApps: vi.fn(() => []),
    })

    const activateSpy = vi.fn().mockResolvedValue(undefined)
    const deactivateSpy = vi.fn().mockResolvedValue(undefined)
    getAppRuntimeMock.mockReturnValue({
      activate: activateSpy,
      deactivate: deactivateSpy,
    })

    fetchMock.mockImplementation(async (input) => {
      const url = String(input)
      if (url === "https://openkursar.github.io/digital-human-protocol/index.json") {
        return jsonResponse(index)
      }
      if (url === "https://openkursar.github.io/digital-human-protocol/packages/digital-humans/rollback-app/spec.yaml") {
        return textResponse(specYaml)
      }
      return notFoundResponse()
    })

    const settled = trackSyncSettled()
    initRegistryService({ db })

    await vi.waitFor(() => expect(settled).toContain("official"))
    await refreshIndex()

    await expect(installFromStore("rollback-app", "space-1")).rejects.toThrow(
      /Installation of "Rollback App" failed.*missing-skill/
    )

    // Rollback must observe deleteApp's precondition (status === 'uninstalled')
    expect(deactivateSpy).toHaveBeenCalledWith("app-rollback-1")
    expect(uninstallSpy).toHaveBeenCalledWith("app-rollback-1", { reason: "system" })
    expect(deleteAppSpy).toHaveBeenCalledWith("app-rollback-1")
    expect(Math.min(...uninstallSpy.mock.invocationCallOrder))
      .toBeLessThan(Math.min(...deleteAppSpy.mock.invocationCallOrder))
  })

  it("filters out legacy yaml entries from the merged index", async () => {
    // Deliberately inject legacy format data to verify runtime filtering.
    const index = {
      version: 1,
      generated_at: "2026-02-24T00:00:00.000Z",
      source: "https://openkursar.github.io/digital-human-protocol",
      apps: [
        {
          slug: "legacy-app",
          name: "Legacy App",
          version: "1.0.0",
          author: "tester",
          description: "Legacy format test",
          type: "automation",
          format: "yaml",
          path: "packages/digital-humans/legacy-app.yaml",
          category: "other",
          tags: [],
        },
      ],
    } as unknown as RegistryIndex

    fetchMock.mockImplementation(async (input) => {
      const url = String(input)
      if (url === "https://openkursar.github.io/digital-human-protocol/index.json") {
        return jsonResponse(index)
      }
      return notFoundResponse()
    })

    const settled = trackSyncSettled()
    initRegistryService({ db })

    // The empty-list assertion is only meaningful after the official sync has
    // actually ingested (and filtered) the legacy index — wait for it.
    await vi.waitFor(() => expect(settled).toContain("official"))
    await refreshIndex()

    const apps = await listApps()
    expect(apps).toEqual([])

    await expect(installFromStore("legacy-app", "space-1")).rejects.toThrow(
      /app not found in store/i
    )
  })

  // The ledger hangs off the download, not off any UI entry point. These cases
  // pin the two places bytes are transferred — a fresh install and an upgrade —
  // plus the one dependency case that would otherwise bill a download that
  // never happens.
  describe("install ledger convergence", () => {
    const APP = {
      slug: "ledger-app",
      name: "Ledger App",
      author: "tester",
      description: "Ledger test",
      type: "automation" as const,
      format: "bundle" as const,
      path: "packages/digital-humans/ledger-app",
      category: "other",
      tags: [] as string[],
    }
    const BASE = "https://openkursar.github.io/digital-human-protocol"

    function specYaml(version: string, requiresSkill?: string): string {
      return `
name: "Ledger App"
version: "${version}"
author: "tester"
description: "Ledger test"
type: automation
system_prompt: "run"
${requiresSkill ? `requires:\n  skills:\n    - ${requiresSkill}\n` : ""}store:
  slug: "ledger-app"
  category: "other"
`
    }

    /** Publish `apps` on the official source and wait for the sync to land. */
    async function serve(apps: unknown[], specs: Record<string, string>): Promise<void> {
      fetchMock.mockImplementation(async (input) => {
        const url = String(input)
        if (url === `${BASE}/index.json`) {
          return jsonResponse({
            version: 1,
            generated_at: "2026-02-24T00:00:00.000Z",
            source: BASE,
            apps,
          } as RegistryIndex)
        }
        for (const [path, body] of Object.entries(specs)) {
          if (url === `${BASE}/${path}`) return textResponse(body)
        }
        return notFoundResponse()
      })
      const settled = trackSyncSettled()
      initRegistryService({ db })
      await vi.waitFor(() => expect(settled).toContain("official"))
      await refreshIndex()
    }

    it("opens an order against the entry's own source on a fresh install", async () => {
      getAppManagerMock.mockReturnValue({ install: vi.fn().mockResolvedValue("app-1"), listApps: vi.fn(() => []) })
      await serve([{ ...APP, version: "1.0.0" }], {
        "packages/digital-humans/ledger-app/spec.yaml": specYaml("1.0.0"),
      })

      await installFromStore("ledger-app", "space-1")

      expect(authorizeInstallMock).toHaveBeenCalledWith(
        expect.objectContaining({ id: "official" }),
        { slug: "ledger-app", version: "1.0.0" },
      )
      expect(completeInstallIntentMock).toHaveBeenCalledTimes(1)
    })

    it("opens an order on upgrade against the installed app's own source", async () => {
      const installed = {
        id: "app-1",
        specId: "Ledger App",
        status: "active",
        spec: { name: "Ledger App", version: "1.0.0", store: { slug: "ledger-app", registry_id: "official" } },
      }
      getAppManagerMock.mockReturnValue({
        getApp: vi.fn(() => installed),
        upgradeSpec: vi.fn(() => ({ fromVersion: "1.0.0", toVersion: "1.1.0", kept: [], editsKnown: true })),
        listApps: vi.fn(() => []),
      })
      await serve([{ ...APP, version: "1.1.0" }], {
        "packages/digital-humans/ledger-app/spec.yaml": specYaml("1.1.0"),
      })

      await applyUpgrade("app-1")

      expect(authorizeInstallMock).toHaveBeenCalledWith(
        expect.objectContaining({ id: "official" }),
        { slug: "ledger-app", version: "1.1.0" },
      )
    })

    // Every upgrade path ends in the manager's merge, which is what keeps the
    // user's edits; replacing the spec here would bypass it.
    it("hands the author's new version to the manager's upgrade merge", async () => {
      const installed = {
        id: "app-1",
        specId: "Ledger App",
        status: "active",
        spec: { name: "Ledger App", version: "1.0.0", store: { slug: "ledger-app", registry_id: "official" } },
      }
      const manager = {
        getApp: vi.fn(() => installed),
        upgradeSpec: vi.fn(() => ({ fromVersion: "1.0.0", toVersion: "1.1.0", kept: ["system_prompt"], editsKnown: true })),
        updateSpec: vi.fn(),
        listApps: vi.fn(() => []),
      }
      getAppManagerMock.mockReturnValue(manager)
      await serve([{ ...APP, version: "1.1.0" }], {
        "packages/digital-humans/ledger-app/spec.yaml": specYaml("1.1.0"),
      })

      const result = await applyUpgrade("app-1", "patch_minor")

      expect(manager.upgradeSpec).toHaveBeenCalledWith("app-1", expect.objectContaining({
        version: "1.1.0",
        store: expect.objectContaining({ slug: "ledger-app", registry_id: "official", install_source: "store" }),
      }))
      expect(manager.updateSpec).not.toHaveBeenCalled()
      expect(result).toMatchObject({ from: "1.0.0", to: "1.1.0", kept: ["system_prompt"], editsKnown: true })
    })

    it("reports the retained version when the manager keeps a customized skill package", async () => {
      const installed = {
        id: "skill-1",
        status: "active",
        spec: { name: "Ledger App", type: "skill", version: "1.0.0", store: { slug: "ledger-app", registry_id: "official" } },
        userOverrides: { skill: { version: 1, filePath: "/fixture/skills/ledger-app", customized: true } },
      }
      const manager = {
        getApp: vi.fn(() => installed),
        upgradeSpec: vi.fn(() => ({ fromVersion: "1.0.0", toVersion: "1.0.0", kept: ["skill_files"], editsKnown: true })),
        listApps: vi.fn(() => []),
      }
      getAppManagerMock.mockReturnValue(manager)
      await serve([{ ...APP, type: "skill", version: "1.1.0" }], {
        "packages/digital-humans/ledger-app/spec.yaml":
          'spec_version: "1"\nname: Ledger App\nversion: 1.1.0\nauthor: tester\n' +
          "description: Ledger test\ntype: skill\nskill_files: {}\n",
      })

      const result = await applyUpgrade("skill-1", "patch_minor")

      expect(manager.upgradeSpec).toHaveBeenCalledWith("skill-1", expect.objectContaining({ type: "skill", version: "1.1.0" }))
      expect(result).toMatchObject({ from: "1.0.0", to: "1.0.0", kept: ["skill_files"], editsKnown: true })
    })

    it("replaces a customized skill only when the user explicitly forces the complete update", async () => {
      const installed = {
        id: "skill-1", status: "paused",
        spec: { name: "Ledger App", type: "skill", version: "1.0.0", store: { slug: "ledger-app", registry_id: "official" } },
        userOverrides: { skill: { version: 1, filePath: "/fixture/skills/ledger-app", customized: true } },
      }
      const manager = {
        getApp: vi.fn(() => installed),
        replaceSkillFromAuthor: vi.fn((_id: string, next: { version: string }) => {
          installed.spec.version = next.version
          return { fromVersion: "1.0.0", toVersion: next.version, kept: [], editsKnown: true }
        }),
        updateSpec: vi.fn(), upgradeSpec: vi.fn(), listApps: vi.fn(() => []),
      }
      getAppManagerMock.mockReturnValue(manager)
      await serve([{ ...APP, type: "skill", version: "1.1.0" }], {
        "packages/digital-humans/ledger-app/spec.yaml":
          'spec_version: "1"\nname: Ledger App\nversion: 1.1.0\nauthor: tester\n' +
          "description: Ledger test\ntype: skill\nskill_files: {}\n",
      })
      const result = await applyUpgrade("skill-1", "force")
      expect(manager.replaceSkillFromAuthor).toHaveBeenCalledWith("skill-1", expect.objectContaining({ version: "1.1.0" }))
      expect(manager.updateSpec).not.toHaveBeenCalled()
      expect(manager.upgradeSpec).not.toHaveBeenCalled()
      expect(installed.status).toBe("paused")
      expect(result).toMatchObject({ from: "1.0.0", to: "1.1.0", kept: [] })
    })

    it("resets customization through a real SQLite force upgrade and keeps later edits on normal upgrade", async () => {
      const appDb = db.getAppDatabase()
      db.runMigrations(appDb, MIGRATION_NAMESPACE, migrations)
      const store = new AppManagerStore(appDb)
      const manager = createAppManagerService({ store, getSpacePath: () => null, getAppDataPath: () => null,
        getGlobalAppDir: () => join(globalThis.__HALO_TEST_DIR__, "managed-skills"),
      })
      getAppManagerMock.mockReturnValue(manager)
      const installed: InstalledSkillSpec = {
        spec_version: "1", type: "skill", name: "Ledger App", version: "1.0.0", description: "Ledger test",
        store: { slug: "ledger-app", registry_id: "official", install_source: "store", tags: [] },
        skill_files: { "SKILL.md": "Original instructions", "obsolete.txt": "old resource" },
      }
      const id = await manager.install(null, installed)
      manager.updateSpec(id, { skill_content: "Customized instructions" })
      manager.pause(id)
      const file = manager.getApp(id)!.userOverrides.skill!.filePath
      await serve([{ ...APP, type: "skill", version: "1.1.0" }], {
        "packages/digital-humans/ledger-app/spec.yaml":
          'spec_version: "1"\nname: Ledger App\nversion: 1.1.0\nauthor: tester\n' +
          "description: Ledger test\ntype: skill\nskill_files:\n  SKILL.md: Author replacement\n  new.txt: new resource\n",
      })
      expect(await applyUpgrade(id, "force")).toMatchObject({ from: "1.0.0", to: "1.1.0", kept: [] })
      expect(manager.getApp(id)).toMatchObject({ status: "paused", userOverrides: { skill: { customized: false } } })
      expect(readFileSync(file, "utf8")).toContain("Author replacement")
      expect(existsSync(join(dirname(file), "obsolete.txt"))).toBe(false)
      const author = manager.getSkillRecord(id)!.spec as InstalledSkillSpec
      expect(author.skill_files).toHaveProperty("new.txt", "new resource")
      const following = { ...author, version: "1.2.0", skill_files: { "SKILL.md": "Following author version" } }
      expect(manager.upgradeSpec(id, following)).toMatchObject({ fromVersion: "1.1.0", toVersion: "1.2.0", kept: [] })
      manager.updateSpec(id, { skill_content: "New local edit" })
      expect(manager.upgradeSpec(id, { ...following, version: "1.3.0" })).toMatchObject({ toVersion: "1.2.0", kept: ["skill_files", "skill_assets", "skill_content"] })
      expect(readFileSync(file, "utf8")).toBe("New local edit")
      expect(manager.getApp(id)).toMatchObject({ status: "paused", userOverrides: { skill: { customized: true } } })
    })

    // The update dialog shows what would keep the user's version before
    // anything is installed, so the preview is a browse fetch, never an order.
    it("previews an upgrade without opening an install order", async () => {
      const installed = {
        id: "app-1",
        specId: "Ledger App",
        status: "active",
        spec: { name: "Ledger App", version: "1.0.0", store: { slug: "ledger-app", registry_id: "official" } },
      }
      const preview = { fromVersion: "1.0.0", toVersion: "1.1.0", kept: ["system_prompt"], editsKnown: true }
      const manager = {
        getApp: vi.fn(() => installed),
        previewUpgradeSpec: vi.fn(() => preview),
        upgradeSpec: vi.fn(),
        listApps: vi.fn(() => []),
      }
      getAppManagerMock.mockReturnValue(manager)
      await serve([{ ...APP, version: "1.1.0" }], {
        "packages/digital-humans/ledger-app/spec.yaml": specYaml("1.1.0"),
      })

      await expect(previewUpgrade("app-1")).resolves.toEqual(preview)

      expect(manager.previewUpgradeSpec).toHaveBeenCalledWith("app-1", expect.objectContaining({
        version: "1.1.0",
        store: expect.objectContaining({ slug: "ledger-app", registry_id: "official" }),
      }))
      expect(manager.upgradeSpec).not.toHaveBeenCalled()
      expect(authorizeInstallMock).not.toHaveBeenCalled()
    })

    describe("recording the originals of earlier installs", () => {
      /** `registryId: null` is an install that recorded no source. */
      function legacyManager(installedVersion: string, registryId: string | null = "official") {
        const installed = {
          id: "app-1",
          specId: "Ledger App",
          status: "active",
          spec: { name: "Ledger App", version: installedVersion, store: { slug: "ledger-app", registry_id: registryId ?? undefined } },
        }
        return {
          getApp: vi.fn(() => installed),
          listApps: vi.fn(() => []),
          listStoreInstallsWithoutAuthorSpec: vi.fn(() => ["app-1"]),
          recordAuthorSpec: vi.fn(() => true),
        }
      }

      it("records the store's copy of the installed version without opening an install order", async () => {
        const manager = legacyManager("1.0.0")
        getAppManagerMock.mockReturnValue(manager)
        await serve([{ ...APP, version: "1.0.0" }], {
          "packages/digital-humans/ledger-app/spec.yaml": specYaml("1.0.0"),
        })

        await expect(recordStoreOriginals()).resolves.toBe(1)

        expect(manager.recordAuthorSpec).toHaveBeenCalledWith("app-1", expect.objectContaining({
          version: "1.0.0",
          store: expect.objectContaining({ slug: "ledger-app", registry_id: "official" }),
        }))
        expect(authorizeInstallMock).not.toHaveBeenCalled()
      })

      it("leaves an install alone once the store has moved past its version", async () => {
        const manager = legacyManager("1.0.0")
        getAppManagerMock.mockReturnValue(manager)
        await serve([{ ...APP, version: "1.1.0" }], {
          "packages/digital-humans/ledger-app/spec.yaml": specYaml("1.1.0"),
        })
        fetchMock.mockClear()

        await expect(recordStoreOriginals()).resolves.toBe(0)

        expect(manager.recordAuthorSpec).not.toHaveBeenCalled()
        expect(fetchMock).not.toHaveBeenCalled()
      })

      it("records an install with no recorded source when only one source lists its slug", async () => {
        const manager = legacyManager("1.0.0", null)
        getAppManagerMock.mockReturnValue(manager)
        await serve([{ ...APP, version: "1.0.0" }], {
          "packages/digital-humans/ledger-app/spec.yaml": specYaml("1.0.0"),
        })

        await expect(recordStoreOriginals()).resolves.toBe(1)
      })

      // The same slug in another source can be another author's app entirely.
      it("skips an install with no recorded source when several sources list its slug", async () => {
        const manager = legacyManager("1.0.0", null)
        getAppManagerMock.mockReturnValue(manager)
        const OTHER = "https://example.com/registry"
        fetchMock.mockImplementation(async (input) => {
          const url = String(input)
          const index = (source: string) => jsonResponse({
            version: 1, generated_at: "2026-02-24T00:00:00.000Z", source, apps: [{ ...APP, version: "1.0.0" }],
          } as RegistryIndex)
          if (url === `${BASE}/index.json`) return index(BASE)
          if (url === `${OTHER}/index.json`) return index(OTHER)
          if (url.endsWith("/spec.yaml")) return textResponse(specYaml("1.0.0"))
          return notFoundResponse()
        })
        const settled = trackSyncSettled()
        initRegistryService({ db })
        addRegistry({ name: "Other", url: OTHER, enabled: true })
        await vi.waitFor(() => expect(settled).toContain("official"))
        await refreshIndex()

        await expect(recordStoreOriginals()).resolves.toBe(0)

        expect(manager.recordAuthorSpec).not.toHaveBeenCalled()
      })

      it("skips an install whose recorded source no longer lists it", async () => {
        const manager = legacyManager("1.0.0", "removed-source")
        getAppManagerMock.mockReturnValue(manager)
        await serve([{ ...APP, version: "1.0.0" }], {
          "packages/digital-humans/ledger-app/spec.yaml": specYaml("1.0.0"),
        })

        await expect(recordStoreOriginals()).resolves.toBe(0)

        expect(manager.recordAuthorSpec).not.toHaveBeenCalled()
      })
    })

    it("settles the intent only once the bytes have arrived", async () => {
      getAppManagerMock.mockReturnValue({ install: vi.fn(), listApps: vi.fn(() => []) })
      // The index lists the app but its bundle 404s, which is the shape of a
      // broken release: the order was opened, the download never completed.
      await serve([{ ...APP, version: "1.0.0" }], {})

      await expect(installFromStore("ledger-app", "space-1")).rejects.toThrow()

      expect(authorizeInstallMock).toHaveBeenCalledTimes(1)
      expect(completeInstallIntentMock).not.toHaveBeenCalled()
    })

    /** Parent app declaring `helper-skill`, with that skill offered at 2.0.0. */
    async function serveWithDependency(
      installedSkillVersion: string | null,
      otherSkill?: { id: string; spaceId: string; status: string; spec: SkillSpec; userOverrides: { skill: SkillInstallationState } },
    ): Promise<void> {
      const skillState: SkillInstallationState = {
        version: 1,
        filePath: "/fixture/space-1/skills/helper-skill",
        owners: [],
      }
      const skill = {
        id: "skill-1",
        spaceId: "space-1",
        specId: "helper-skill",
        status: "active",
        spec: {
          name: "helper-skill", version: installedSkillVersion ?? "2.0.0", type: "skill", spec_version: "1", description: "Helper workflow",
          store: { slug: "helper-skill", registry_id: "official", install_source: "store", tags: [] },
        } as SkillSpec,
        userOverrides: { skill: skillState },
      }
      let skillInstalled = installedSkillVersion !== null
      let parentSpec: AppSpec | undefined
      getAppManagerMock.mockReturnValue({
        install: vi.fn(async (spaceId: string | null, spec: AppSpec) => {
          expect(spaceId).toBe("space-1")
          if (spec.type === "skill") {
            if (otherSkill && otherSkill.spec.name === spec.name && sameSkillSource(otherSkill.spec, spec)) {
              return otherSkill.id
            }
            skill.spec = spec
            skillInstalled = true
            return skill.id
          }
          parentSpec = spec
          return "app-1"
        }),
        listApps: vi.fn(() => []),
        listSkillRecords: vi.fn((spaceId: string | null) =>
          [otherSkill, ...(skillInstalled ? [skill] : [])].filter(row => row && row.spaceId === spaceId),
        ),
        getApp: vi.fn((id: string) => {
          if (id === otherSkill?.id) return otherSkill
          if (id === skill.id && skillInstalled) return skill
          if (id === "app-1" && parentSpec) {
            return { id, spaceId: "space-1", status: "active", spec: parentSpec }
          }
          return null
        }),
        updateSkillRecord: vi.fn((id: string, patch: { skill: SkillInstallationState }) => {
          expect(id).toBe(skill.id)
          skill.userOverrides.skill = patch.skill
        }),
      })
      await serve(
        [
          { ...APP, version: "1.0.0" },
          {
            ...APP,
            slug: "helper-skill",
            name: "helper-skill",
            version: "2.0.0",
            type: "skill",
            path: "packages/skills/helper-skill",
          },
        ],
        {
          "packages/digital-humans/ledger-app/spec.yaml": specYaml("1.0.0", "helper-skill"),
          "packages/skills/helper-skill/spec.yaml":
            'spec_version: "1"\nname: helper-skill\nversion: 2.0.0\nauthor: tester\n' +
            "description: dep\ntype: skill\nskill_files: {}\n",
        },
      )
    }

    it.each([
      ["paused", "paused", false],
      ["deleted", "uninstalled", true],
    ])("installs a dependency without changing a %s same-name skill from another source", async (_case, status, deleted) => {
      const otherSkill = {
        id: "other-skill",
        spaceId: "space-1",
        status,
        spec: {
          spec_version: "1", name: "helper-skill", version: "2.0.0", type: "skill",
          author: "tester", description: "dep", skill_files: {},
          store: { slug: "helper-skill", registry_id: "other-source", install_source: "store", tags: [] },
        } as SkillSpec,
        userOverrides: { skill: {
          version: 1, filePath: "/fixture/space-1/skills/other-skill", deleted,
          owners: [{ kind: "digital-human", id: "other-app", name: "Other App" }],
        } as SkillInstallationState },
      }
      const original = structuredClone(otherSkill)
      await serveWithDependency(null, otherSkill)

      await expect(installFromStore("ledger-app", "space-1")).resolves.toBe("app-1")

      const manager = getAppManagerMock()
      expect(manager.install).toHaveBeenCalledWith("space-1", expect.objectContaining({
        name: "helper-skill", type: "skill",
        store: expect.objectContaining({ slug: "helper-skill", registry_id: "official" }),
      }), {}, catalogNaming)
      expect(manager.getApp("skill-1")).toMatchObject({
        status: "active",
        spec: { store: { registry_id: "official" } },
        userOverrides: { skill: { owners: [{ kind: "digital-human", id: "app-1", name: "Ledger App" }] } },
      })
      expect(manager.updateSkillRecord).toHaveBeenCalledTimes(1)
      expect(manager.updateSkillRecord).toHaveBeenCalledWith("skill-1", {
        skill: expect.objectContaining({ owners: [{ kind: "digital-human", id: "app-1", name: "Ledger App" }] }),
      })
      expect(otherSkill).toEqual(original)
    })

    function orderedTargets(): unknown[] {
      return authorizeInstallMock.mock.calls.map(([, target]) => target)
    }

    // A declared dependency is a separate artifact pulled over the network, so
    // it is a download whether or not a copy is already on disk — AppManager's
    // skill branch overwrites, which is also how damaged files get repaired.
    it.each([
      ["not installed", null],
      ["installed but stale", "1.0.0"],
      ["installed at the offered version", "2.0.0"],
    ])("orders a declared skill when it is %s", async (_case, installedVersion) => {
      await serveWithDependency(installedVersion)

      await installFromStore("ledger-app", "space-1")

      expect(orderedTargets()).toEqual([
        { slug: "ledger-app", version: "1.0.0" },
        { slug: "helper-skill", version: "2.0.0" },
      ])
      const manager = getAppManagerMock()
      expect(manager.listSkillRecords).toHaveBeenCalledWith("space-1")
      expect(manager.updateSkillRecord).toHaveBeenCalledWith("skill-1", {
        skill: expect.objectContaining({ owners: [{ kind: "digital-human", id: "app-1", name: "Ledger App" }] }),
      })
    })
  })

  describe("registryOverrides (product.json enterprise config)", () => {
    it("redirects the official registry URL when product.json declares an override", () => {
      loadProductConfigMock.mockReturnValue({
        authProviders: [],
        registryOverrides: {
          official: { url: "http://registry.example.internal:18081", name: "Enterprise Registry" },
        },
      })

      initRegistryService()

      const registries = getRegistries()
      const official = registries.find(r => r.id === "official")
      expect(official?.url).toBe("http://registry.example.internal:18081")
      expect(official?.name).toBe("Enterprise Registry")
      // sourceType must be preserved from builtin
      expect(official?.sourceType).toBe("halo")
    })

    it("force-disables registries when product.json sets enabled: false", () => {
      loadProductConfigMock.mockReturnValue({
        authProviders: [],
        registryOverrides: {
          "mcp-official":  { enabled: false },
          "smithery":      { enabled: false },
          "claude-skills": { enabled: false },
        },
      })

      initRegistryService()

      const registries = getRegistries()
      expect(registries.find(r => r.id === "mcp-official")?.enabled).toBe(false)
      expect(registries.find(r => r.id === "smithery")?.enabled).toBe(false)
      expect(registries.find(r => r.id === "claude-skills")?.enabled).toBe(false)
      // official should remain enabled (no override)
      expect(registries.find(r => r.id === "official")?.enabled).toBe(true)
    })

    it("re-enforces overrides on re-init (simulates app restart)", () => {
      loadProductConfigMock.mockReturnValue({
        authProviders: [],
        registryOverrides: {
          official: { url: "http://registry.example.internal:18081" },
        },
      })

      // First startup
      initRegistryService()
      expect(getRegistries().find(r => r.id === "official")?.url).toBe("http://registry.example.internal:18081")

      // Simulate restart
      shutdownRegistryService()
      initRegistryService()

      expect(getRegistries().find(r => r.id === "official")?.url).toBe("http://registry.example.internal:18081")
    })

    it("preserves builtin defaults when registryOverrides is absent (open-source build)", () => {
      loadProductConfigMock.mockReturnValue({ authProviders: [], registryOverrides: undefined })

      initRegistryService()

      const registries = getRegistries()
      const official = registries.find(r => r.id === "official")
      expect(official?.url).toBe("https://openkursar.github.io/digital-human-protocol")
      expect(official?.enabled).toBe(true)
    })

    it("does not override enabled when product.json omits the enabled field", () => {
      loadProductConfigMock.mockReturnValue({
        authProviders: [],
        registryOverrides: {
          // Only override URL, leave enabled untouched
          official: { url: "http://registry.example.internal:18081" },
        },
      })

      initRegistryService()

      // enabled should retain the builtin default (true)
      expect(getRegistries().find(r => r.id === "official")?.enabled).toBe(true)
    })

    it("removes hidden built-in registries entirely (not just disabled)", () => {
      loadProductConfigMock.mockReturnValue({
        authProviders: [],
        registryOverrides: {
          "mcp-official":  { hidden: true },
          "smithery":      { hidden: true },
          "claude-skills": { hidden: true },
        },
      })

      initRegistryService()

      const registries = getRegistries()
      // Hidden registries must NOT appear in the list at all — they are
      // not just disabled, they are absent.
      expect(registries.find(r => r.id === "mcp-official")).toBeUndefined()
      expect(registries.find(r => r.id === "smithery")).toBeUndefined()
      expect(registries.find(r => r.id === "claude-skills")).toBeUndefined()
      // Non-hidden built-ins remain visible.
      expect(registries.find(r => r.id === "official")).toBeDefined()
    })

    it("hidden takes precedence over enabled", () => {
      loadProductConfigMock.mockReturnValue({
        authProviders: [],
        registryOverrides: {
          // Both flags set — hidden wins.
          "smithery": { enabled: true, hidden: true },
        },
      })

      initRegistryService()

      expect(getRegistries().find(r => r.id === "smithery")).toBeUndefined()
    })
  })

  describe("addRegistry host policy", () => {
    it("accepts a public https registry URL", () => {
      initRegistryService()
      const reg = addRegistry({ name: "Public", url: "https://registry.example.com", enabled: true })
      expect(reg.url).toBe("https://registry.example.com")
    })

    it.each([
      "http://127.0.0.1:8080",
      "http://localhost/registry",
      "http://10.1.2.3",
      "http://192.168.0.5",
      "http://172.16.9.9",
      "http://169.254.169.254/latest/meta-data",
      "http://[::1]/registry",
    ])("rejects loopback/private/link-local host %s", (url) => {
      initRegistryService()
      expect(() => addRegistry({ name: "Bad", url, enabled: true })).toThrow(/public host/i)
    })
  })
})
