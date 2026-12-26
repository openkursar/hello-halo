# Local media decoder

For development and unpackaged acceptance tests, run `npm run runtime:media` once and again after changing the build recipe. `npm run dev` and `npm run build` do not build the decoder. `node --test tests/check/media-runtime.test.mjs` prepares and stages the host target, then decodes a WAV through inherited descriptors with an empty PATH.

Desktop packaging (`scripts/afterPack.cjs`) prepares the **target** automatically. It copies only the declared files into `media-runtime/` under Electron's resources, outside ASAR and before distribution checks and macOS signing. The app launches this separate executable by absolute path on demand. No download, PATH search, compiler or runtime installation is involved on the user's machine.

## Build hosts

- All targets require Node as specified by the root package, curl, tar with xz/gzip support, POSIX shell utilities, GNU make, gzip and a host C compiler. For native Windows builds use MSYS2 with these tools on PATH, or supply a trusted prebuilt cache from a POSIX builder.
- Build `darwin-arm64` and `darwin-x64` on macOS with Apple Command Line Tools. Both use the macOS 12 deployment target and system zlib.
- For `win32-x64`, `linux-x64` and `linux-arm64`, the build uses a private Zig 0.15.2 toolchain and statically links zlib. Linux also links musl statically. To prepare another target ahead of time, e.g. Windows from macOS, use `npm run runtime:media -- win32-x64`.
- For offline builds, prepopulate `.cache/archives/<sha256>` using the URLs and pins in `build.mjs`, including Zig for the **build host** when required. These archives are verified before extraction. Alternatively preserve `.cache/<target>/` including its `.stamp` from a trusted builder at the same checkout and line endings. The stamp detects stale builds and damaged files; it is not a signature. Never accept a compiled cache from an untrusted source. Do not commit cache contents.

## Distribution

FFmpeg is unmodified, LGPL 2.1 or later, with no network or file protocol, only `fd` and `pipe`. The package includes the corresponding source archives, notices, license texts and the exact shell recipe for rebuilding the executable independently. Keep these together. The native FFmpeg decoders do not include third-party codec libraries such as dav1d; do not assume software AV1 support. A codec's software license does not grant patent rights.

When updating a pin, review upstream security notices and license changes, update both the fetch manifest and shell recipe, and verify on each target. Cross-compilation verifies the artifact format, not playback or inherited descriptors on that OS.
