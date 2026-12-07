# Release Verification System

Production builds (any brand variant) must be reproducible, traceable, and
fail loudly when a build input is missing. This directory holds the
variant-agnostic half of that system; each private variant repo holds its own
declaration files. The public repo never references any variant by name.

## Principles

1. **One declaration, two gates.** Every build input a variant needs is
   declared once in that variant's `build-manifest.json`. `verify-inputs`
   asserts the declarations before the build; `verify-artifact` asserts them
   inside the produced packages after the build. Adding a new build input =
   one edit to the manifest; both gates cover it automatically.
2. **Missing blocks, change confirms.** A missing input always aborts and can
   not be overridden. A *change* relative to the last successful release is
   classified by the manifest's `sensitiveFields`: sensitive diffs require
   explicit confirmation, routine diffs are printed only.
3. **Config follows git, secrets follow the environment.** Everything that
   ships inside the package (product.json including telemetry/analytics
   values) lives committed in the variant repo. Only true secrets (publish
   tokens, signing credentials) come from the environment — validated by name
   against `requiredEnv`, never silently defaulted.
4. **The build record is the lock.** Every build writes a `build-record.json`
   capturing the exact SHAs of every participating repo, the product.json
   hash, the mode, and the check results. Release artifacts ship with their
   record; reproducing a build = checking out the recorded SHAs.
5. **Release mode reads no dirty state.** In `--mode release` every
   participating repo must be clean and pushed. In `--mode dev` dirty state
   is allowed but the record is marked `dirty` and publish must not happen.

## Building Linux ARM64 SDKs on Apple Silicon

Run from an isolated client checkout using native ARM64 Node (22.14 or newer),
`npm`, Xcode Command Line Tools and the SDK's pinned Rust host toolchain. The
producer does not install anything globally or publish anything. Use two
separate paths on the build volume **outside the client checkout**. The output
must not exist; the parent directories must exist.

```sh
node scripts/build-linux-arm64-sdk.mjs --output "$STAGE/linux-sdk" --cache "$BUILD_CACHE/linux-sdk"
```

The producer builds the committed SDK tree with its own npm and Cargo locks.
A dirty SDK fails rather than being silently omitted. The first build can
fetch pinned inputs; `<cache>/archives/` may instead be populated with the
original Zig and Rust standard library tarballs. A compiled SDK or compiler
unpacked by a previous build is not an input. Each run compiles from source.

On success `<output>/dist` is the complete Linux-only distribution for
packaging. `src/sdk/halo-sdk/dist` contains both Linux and macOS libraries for
host-side tests. Do not merge these directories: install the Linux-only tree
as a whole when packaging. `<output>/receipt.json` records the exact SDK Git
tree, native source identity, lockfile digests, tools, Linux library digest and
content digests of both distributions. Compare receipts to audit a rebuild;
these static checks do not replace launching the packaged app on Linux.

## Files

| File | Where | Role |
|---|---|---|
| `verify-inputs.mjs` | this repo | Pre-build gate (git state, env, product fields, engines, binaries, baseline diff) |
| `verify-artifact.mjs` | this repo | Post-build gate (asar contents, artifact list, update ymls) + finalizes the record |
| `lib.mjs` | this repo | Shared helpers (manifest, git, hash, asar, diff report) |
| `build-manifest.json` | variant repo | The single declaration of that variant's build inputs |
| `last-release-record.json` | variant repo | Baseline for diffing; updated after each successful release |
| `dist/build-record.json` | build output | Per-build record (lock + audit trail) |

## build-manifest.json shape

```jsonc
{
  "variant": "myvariant",              // free label, goes into the record
  "product": "product.myvariant.json",// path relative to the manifest file
  "requiredEnv": ["GH_TOKEN"],         // must exist AND be non-empty
  "requiredEngines": ["halo", "codex"],
  "requiredProductFields": [           // dot-paths into product.json, must be non-empty
    "updateConfig.provider",
    "analytics.ga.measurementId"
  ],
  "sensitiveFields": [                 // diff vs baseline in these requires confirmation
    "product:authProviders",           //   product:<dot-path> → inside product.json
    "product:telemetry",
    "requiredEngines",                 //   bare key → manifest/record top-level
    "sdkVersion"
  ],
  "expectedArtifacts": {               // keyed by platform id; {version} substituted
    "mac-arm64": ["{productName}-{version}-arm64.dmg", "{productName}-{version}-arm64-mac.zip", "latest-mac.yml"],
    "win":       ["{productName} Setup {version}.exe", "latest.yml"]
  },
  "repos": {                           // repos whose git state is checked & recorded
    "main": "../hello-halo",           //   paths relative to the manifest file
    "variant": "."
  }
}
```

## CLI

```bash
# Before the build (from anywhere; paths resolved against the manifest):
node scripts/release/verify-inputs.mjs \
  --manifest <variant>/build-manifest.json \
  --mode release|dev \
  [--baseline <variant>/last-release-record.json] \
  [--record dist/build-record.json] \
  [--confirm-sensitive]     # non-TTY acknowledgment (CI approval step / operator flag)

# After the build:
node scripts/release/verify-artifact.mjs \
  --manifest <variant>/build-manifest.json \
  --record dist/build-record.json \
  --platforms mac-arm64,mac-x64,win,linux
```

Exit codes: `0` all green · `1` missing/hard failure · `2` unconfirmed
sensitive diff (rerun with confirmation after review).

## What each gate checks

`verify-inputs` (nothing has been compiled yet — failing here costs zero):

1. Git state of every repo in `repos`: release → clean + pushed, dev → dirty
   allowed, recorded as `dirty` with a diff summary.
2. `requiredEnv`: every key present and non-empty (names are printed, values
   never are).
3. product.json: parses, schema-level required fields, every
   `requiredProductFields` dot-path non-empty. Its sha256 is recorded.
4. Engines + binaries via `tests/check/binaries.mjs --require-engines`.
5. Baseline diff vs `last-release-record.json` → three-tier report
   (missing = abort · sensitive = confirm · routine = print).
6. Writes `build-record.json` (mode, SHAs, hashes, env key names, versions).

`verify-artifact` (runs against `dist/` after all platforms are packed):

1. Every unpacked app (`dist/mac*`, `dist/*-unpacked`) contains in its asar:
   `product.json` with the recorded hash, every `requiredProductFields`
   non-empty, every required engine directory.
2. Every `expectedArtifacts` entry for the built platforms exists on disk;
   `latest*.yml` files parse and their `version` matches `package.json`.
3. Finalizes `build-record.json` with per-check results. Release flows upload
   it next to the artifacts and copy it into the variant repo as
   `last-release-record.json` (the next build's baseline).

## Marking a release mandatory

A release users must not defer carries `mandatory: true` in its channel yml
(`latest-mac.yml`, `latest.yml`, `latest-linux.yml`). electron-updater parses
the yml and hands it to the client untouched, so the field costs no protocol
work and no client release — and it can be appended to a yml that is *already
published*, which makes an existing release mandatory retroactively.

```bash
# after the artifacts are built, before they are uploaded
printf 'mandatory: true\n' >> dist/latest-mac.yml
```

The client then shows the update prompt with no "remind me later" and no close
button, and ignores a deferral the user may already have recorded for that
version. Downloading and installing are unchanged.

Only a literal `true` counts. `"true"`, `1` or a misspelled key leave the
release deferrable — a malformed feed must never be able to trap users behind a
prompt they cannot close.

Self-hosted (`generic`) feeds generate their yml server-side; there the field
belongs in that generator, not in this repo.

## Which Macs a Mac release is offered to

`latest-mac.yml` carries `minimumSystemVersion`, so a Mac the release cannot run
on keeps the version it has. Without it electron-updater downloads the update,
swaps it in when the app quits, and macOS then refuses to open the app.
`finalize-mac-artifacts.mjs` writes it from the `LSMinimumSystemVersion` of the
packaged apps of the release version, and fails when it cannot.

The value is a **Darwin** version (macOS 12 → `21.0.0`): electron-updater
compares it with `os.release()`. Writing the macOS number gates nothing. The
mapping lives in `macos-floor.mjs`; a self-hosted feed applies the same rule in
its own generator. Never put the field in a Windows yml — there it would be
compared with the NT version and block every update.

## Staged Windows updates

A variant enables the Windows background-unpack update path in product.json
(`updateConfig.windowsMode: "staged"` plus `manifestPublicKey`; see
`src/main/services/updater/DESIGN.md`). Its releases then carry two more files
next to the installer:

| File | What it is |
|---|---|
| `halo-<version>-win-x64.tar.zst` | the packed `win-unpacked` tree |
| `staged-win-x64.json` | its signed description, which clients fetch |

`electron-builder.cjs` produces both after packing Windows
(`staged-artifacts.cjs` → `sign-staged-update.mjs`), signing with the Ed25519
private key in `HALO_UPDATE_SIGNING_KEY`. That key is a secret: environment
only, never committed. Generate a pair with
`node scripts/release/sign-staged-update.mjs --keygen`; the public half goes
into product.json.

The signer packs with the host build of the update helper's packer, so the
build machine needs Go: `node scripts/build-update-helper.mjs --host` builds
the Windows helper the package ships and `win-update-helper/bin/halo-update-packer`.

`verify-inputs --mode release` blocks a release that enables staged updates
when the key is missing or does not belong to `manifestPublicKey`, before
anything is built; a dev build only warns and produces no staged files. A
GitHub feed covers the stable channel only — clients read descriptions from
the latest release, which is never a prerelease — so a preview build needs no
key. Upload both files with the installer; a release without them is not an
error anywhere, clients just keep using the installer.

## Telemetry / analytics configuration

Telemetry and analytics identifiers ship inside the package and are readable
by any user — they are configuration, not secrets. They live in
`product.json` (`analytics.ga`, `analytics.baidu`, `telemetry.endpoint`,
`telemetry.apiKey`) and are read at runtime by the analytics service. There
is deliberately **no build-time env injection** for them: a missing value is
a missing product field caught by gate 3, not a silently-empty constant.
Open-source builds omit both blocks entirely → all providers disabled.
