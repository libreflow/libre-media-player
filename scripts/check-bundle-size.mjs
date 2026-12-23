// Budget de taille du bundle front (dist/assets, après `npm run build`).
// Échoue (exit 1) si un fichier dépasse le budget de son extension, pour
// éviter qu'une dépendance embarquée fasse gonfler silencieusement le
// webview. Lancé en CI dans le job frontend.
// Budgets en Ko (taille non compressée ; le serveur/compresseur gzip fera
// mieux, mais le budget porte sur le brut pour rester lisible).
import { readdirSync, statSync } from 'node:fs'

import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const ASSETS = `${ROOT}dist/assets`

const BUDGETS_KB = {
  '.js': 400,
  '.css': 120,
}

let entries
try {
  entries = readdirSync(ASSETS)
} catch {
  console.error(`bundle-size: ${ASSETS} introuvable -- lancer \`npm run build\` d'abord`)
  process.exit(1)
}

let bad = 0
let total = 0
for (const file of entries.sort()) {
  const ext = file.slice(file.lastIndexOf('.'))
  const budget = BUDGETS_KB[ext]
  const kb = statSync(`${ASSETS}/${file}`).size / 1024
  total += kb
  if (budget == null) {
    console.log(`--   ${file}: ${kb.toFixed(1)} Ko (pas de budget pour ${ext})`)
    continue
  }
  const ok = kb <= budget
  if (!ok) bad++
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${file}: ${kb.toFixed(1)} Ko (budget ${budget} Ko)`)
}
console.log(`bundle-size: total ${total.toFixed(1)} Ko sur ${entries.length} fichier(s)`)
if (bad > 0) {
  console.error(`bundle-size: ${bad} fichier(s) au-dessus du budget`)
  process.exit(1)
}
