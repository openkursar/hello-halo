# Bundled CLI tools

Delivery bundles (`*.zip`, schema `halo.cli.bundle/1`) placed here before
packaging ship with the client and are imported into the user's tool store on
first use. A bundle carries a tool's `halo.cli/1` package and its skill
together. Each bundle needs an entry in `catalog.json` (`halo.cli.catalog/2`)
naming its ID, version, revision, SHA-256 and size; use
`<id>-<version>-r<revision>.zip` as the file name. A catalog entry marked
revoked keeps its bundles from being imported. With `trusted-keys.json`
present, every bundle must carry a valid `bundle.sig` from one of its keys.

Native tools are never presets. Only their public trust file, `native-trusted-keys.json`
(`halo.cli.trust/1`), ships here. A native marketplace installation requires a valid
signature from one of those keys even if JS bundle verification is off.

Plain JavaScript `.hcli` packages are also accepted; they carry no skill of their own and
fall back to their package guide. These build inputs are not tracked in the
repository. The bundled catalog is not a live sync and makes no network
requests. See `src/main/services/cli-tools/DESIGN.md`.
