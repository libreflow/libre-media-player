// Vérifie que les DLL mpv présentes dans src-tauri/lib/ correspondent
// exactement aux empreintes SHA256 épinglées dans scripts/mpv-libs.sha256.
// Appelé en CI juste après `tauri-plugin-libmpv-api setup-lib` (qui télécharge
// depuis des tags flottants amont) : déjoué si une release amont est déplacée
// ou compromise. Exits non-zero avec un message clair sinon.
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// scripts/mpv-libs.sha256 pins the Windows DLLs only. Linux/macOS setup-lib
// downloads a platform wrapper instead, so requiring those DLLs here would
// break clean non-Windows CI checkouts before cargo check even starts.
if (process.platform !== 'win32') {
  console.log(`mpv-libs: Windows DLL hash check skipped on ${process.platform}`)
  process.exit(0)
}

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const LIB_DIR = `${ROOT}src-tauri/lib`
const PIN_FILE = `${ROOT}scripts/mpv-libs.sha256`

function fail(msg) {
  console.error(`mpv-libs: ${msg}`)
  process.exit(1)
}

if (!existsSync(LIB_DIR)) fail(`src-tauri/lib/ absent -- lancer d'abord "tauri-plugin-libmpv-api setup-lib"`)
if (!existsSync(PIN_FILE)) fail('scripts/mpv-libs.sha256 absent')

const pins = new Map()
for (const line of readFileSync(PIN_FILE, 'utf8').split(/\r?\n/)) {
  const m = line.trim().match(/^([0-9a-f]{64})\s+\*?(\S+)$/)
  if (m) pins.set(m[2], m[1])
}
if (pins.size === 0) fail('aucun hash épinglé valide dans scripts/mpv-libs.sha256')

const dlls = readdirSync(LIB_DIR).filter((f) => f.endsWith('.dll'))
if (dlls.length === 0) fail('aucune DLL dans src-tauri/lib/')

let bad = 0
for (const dll of dlls) {
  const rel = `src-tauri/lib/${dll}`
  const expected = pins.get(rel)
  if (!expected) {
    console.error(`mpv-libs: ${rel} n'a pas de hash épinglé (ajouter à scripts/mpv-libs.sha256)`)
    bad++
    continue
  }
  const actual = createHash('sha256').update(readFileSync(`${LIB_DIR}/${dll}`)).digest('hex')
  if (actual !== expected) {
    console.error(`mpv-libs: HASH MISMATCH ${rel}\n  attendu ${expected}\n  obtenu  ${actual}`)
    bad++
  } else {
    console.log(`mpv-libs: OK ${rel}`)
  }
}

for (const rel of pins.keys()) {
  if (!existsSync(`${ROOT}${rel}`)) {
    console.error(`mpv-libs: ${rel} épinglé mais absent de src-tauri/lib/`)
    bad++
  }
}

if (bad > 0) fail(`${bad} DLL ne correspondent pas aux empreintes épinglées -- ne PAS builder avec`)
console.log('mpv-libs: toutes les DLL correspondent aux empreintes épinglées')
