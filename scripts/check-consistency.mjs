import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// Cross-language consistency checks that no per-language linter can catch:
// 1. The video extension list is triplicated (TS utils, Rust lib.rs, NSIS
//    hooks + tauri.conf.json) -- a divergence silently breaks file
//    association, drag-drop filtering or the open-with flow for the
//    missing extension.
// 2. The ProgIds in hooks.nsh must match tauri.conf.json's
//    bundle.fileAssociations[].name verbatim (Tauri uses that name as the
//    ProgId; a mismatch points Default Programs at a ProgId that doesn't
//    exist).
// 3. package.json, tauri.conf.json and Cargo.toml must carry the same
//    version -- nothing else keeps the three in sync.
// Exits non-zero with a clear message on any mismatch.

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = (p) => readFileSync(`${ROOT}${p}`, 'utf8')

function fail(msg) {
  console.error(`consistency: ${msg}`)
  process.exit(1)
}

// String.match returns null when the pattern drifts -- fail with a clear
// message instead of crashing on `null[1]`.
function matchOrFail(re, content, label) {
  const m = content.match(re)
  if (!m) fail(`pattern ${re} not found in ${label}`)
  return m
}

// --- 1. Video extensions: TS <-> Rust <-> tauri.conf.json <-> NSIS ---

const tsList = matchOrFail(/export const VIDEO_EXTENSIONS = \[([^\]]+)\]/, read('src/utils.ts'), 'src/utils.ts')[1]
const tsExtensions = [...tsList.matchAll(/'([^']+)'/g)].map((m) => m[1])

const rustList = matchOrFail(/const VIDEO_EXTENSIONS: &\[&str\] = &\[(.*?)\];/s, read('src-tauri/src/lib.rs'), 'src-tauri/src/lib.rs')[1]
const rustExtensions = [...rustList.matchAll(/"([^"]+)"/g)].map((m) => m[1])

const tauriConf = JSON.parse(read('src-tauri/tauri.conf.json'))
const confExtensions = tauriConf.bundle.fileAssociations.flatMap((fa) => fa.ext)

const nsis = read('src-tauri/windows/hooks.nsh')
// Handles both the one-line form and NSIS's line-continuation (backslash)
// form used for the FileAssociations entries.
const nsisExtensions = [
  ...nsis
    .replace(/\\\n\s*/g, ' ')
    .matchAll(/WriteRegStr SHCTX "[^"]*FileAssociations" "\.(\w+)" "(.+?)"/g),
].map((m) => [m[1], m[2]])

// Same membership, ignoring order (the lists are grouped differently per
// file: tauri.conf.json groups extensions by ProgId, utils.ts by codec).
const same = (a, b) =>
  a.length === b.length && a.every((ext) => b.includes(ext)) && b.every((ext) => a.includes(ext))

for (const [label, list] of [
  ['src/utils.ts', tsExtensions],
  ['src-tauri/src/lib.rs', rustExtensions],
  ['tauri.conf.json fileAssociations', confExtensions],
  ['windows/hooks.nsh', nsisExtensions.map(([ext]) => ext)],
]) {
  if (!same(list, tsExtensions)) {
    fail(`video extension list mismatch between src/utils.ts and ${label}:\n  utils.ts: ${tsExtensions.join(', ')}\n  ${label}: ${list.join(', ')}`)
  }
}

// --- 2. ProgIds: hooks.nsh <-> tauri.conf.json fileAssociations[].name ---

const confProgIds = new Set(tauriConf.bundle.fileAssociations.map((fa) => fa.name))
const confProgIdByExtension = new Map(
  tauriConf.bundle.fileAssociations.flatMap((fa) => fa.ext.map((ext) => [ext, fa.name])),
)
for (const [ext, progId] of nsisExtensions) {
  if (confProgIdByExtension.get(ext) !== progId) {
    fail(`hooks.nsh associates .${ext} with ProgId "${progId}", but tauri.conf.json declares "${confProgIdByExtension.get(ext) ?? 'none'}"`)
  }
}
for (const fa of tauriConf.bundle.fileAssociations) {
  if (!nsisExtensions.some(([, progId]) => progId === fa.name)) {
    fail(`tauri.conf.json declares ProgId "${fa.name}" which hooks.nsh does not register`)
  }
}

// --- 3. MIME types: one canonical type per extension in tauri.conf.json ---
// A mimeType copy-pasted from another entry (e.g. video/x-matroska on .avi)
// produces a wrong shared-mime-info registration on Linux and a misleading
// "Open with" description elsewhere. Map each extension to its canonical
// IANA/freedesktop type so a wrong one fails CI instead of shipping.
const CANONICAL_MIME_TYPES = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  webm: 'video/webm',
  avi: 'video/x-msvideo',
  flv: 'video/x-flv',
  wmv: 'video/x-ms-wmv',
  ts: 'video/mp2t',
  mpg: 'video/mpeg',
  mpeg: 'video/mpeg',
}

for (const fa of tauriConf.bundle.fileAssociations) {
  for (const ext of fa.ext) {
    if (fa.mimeType !== CANONICAL_MIME_TYPES[ext]) {
      fail(
        `tauri.conf.json: extension .${ext} has mimeType "${fa.mimeType}", expected "${CANONICAL_MIME_TYPES[ext]}"`,
      )
    }
  }
}

// --- 4. Versions: package.json <-> tauri.conf.json <-> Cargo.toml ---

const pkgVersion = JSON.parse(read('package.json')).version
// Restrict to the [package] section so dependency versions don't match.
const cargoVersion = matchOrFail(/^version = "(.+)"$/m, read('src-tauri/Cargo.toml'), 'src-tauri/Cargo.toml')[1]
if (tauriConf.version !== pkgVersion) {
  fail(`version mismatch: package.json ${pkgVersion} vs tauri.conf.json ${tauriConf.version}`)
}
if (cargoVersion !== pkgVersion) {
  fail(`version mismatch: package.json ${pkgVersion} vs Cargo.toml ${cargoVersion}`)
}

// --- 5. Updater pubkey: non-empty and a well-formed minisign public key --
// (base64 decoding to 42 bytes starting with "Ed" = Ed25519). Empty/malformed
// means every update signature verification fails at runtime (the app
// silently never updates). The private key lives only in GitHub secrets.
const pubkey = tauriConf.plugins?.updater?.pubkey
if (typeof pubkey !== 'string' || pubkey.length === 0) {
  fail('tauri.conf.json: plugins.updater.pubkey is empty -- the updater cannot verify any release. See docs/RELEASE.md.')
}
const pubkeyBytes = Buffer.from(pubkey, 'base64')
// A minisign Ed25519 public key is 2 algorithm bytes + 8 key-id bytes +
// 32 key bytes. Also reject non-canonical base64, which Node otherwise
// decodes permissively and could let a malformed configured key through.
if (
  pubkeyBytes.length !== 42 ||
  pubkeyBytes.subarray(0, 2).toString('latin1') !== 'Ed' ||
  pubkeyBytes.toString('base64') !== pubkey
) {
  fail('tauri.conf.json: plugins.updater.pubkey is not a valid minisign public key (expected canonical base64 of 42 bytes starting with "Ed")')
}

console.log(
  `consistency: OK (${tsExtensions.length} extensions, ${confProgIds.size} ProgIds, version ${pkgVersion}, updater pubkey set)`,
)
