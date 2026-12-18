// Génère un petit fichier WAV valide (PCM 8 bits mono 8 kHz, ~0,5 s de
// sinus) pour le test smoke CI : lancer l'exe avec ce fichier et vérifier
// que le processus reste vivant (mpv initialisé, webview lancée, pas de
// crash au démarrage). Usage: node scripts/make-test-wav.mjs <sortie.wav>
import { writeFileSync } from 'node:fs'

const out = process.argv[2] ?? 'smoke-test.wav'

const sampleRate = 8000
const seconds = 0.5
const n = Math.floor(sampleRate * seconds)
const dataSize = n // 8 bits = 1 octet/échantillon
const header = Buffer.alloc(44)
header.write('RIFF', 0)
header.writeUInt32LE(36 + dataSize, 4)
header.write('WAVE', 8)
header.write('fmt ', 12)
header.writeUInt32LE(16, 16) // taille du chunk fmt
header.writeUInt16LE(1, 20) // PCM
header.writeUInt16LE(1, 22) // mono
header.writeUInt32LE(sampleRate, 24)
header.writeUInt32LE(sampleRate, 28) // octets/seconde (8 bits mono)
header.writeUInt16LE(1, 32) // alignement
header.writeUInt16LE(8, 34) // bits/échantillon
header.write('data', 36)
header.writeUInt32LE(dataSize, 40)

const data = Buffer.alloc(dataSize)
for (let i = 0; i < n; i++) {
  // sinus 440 Hz, amplitude centrale (128 = silence en 8 bits non signé)
  data[i] = Math.round(128 + 60 * Math.sin((2 * Math.PI * 440 * i) / sampleRate))
}

writeFileSync(out, Buffer.concat([header, data]))
console.log(`make-test-wav: ${out} (${44 + dataSize} octets, ${seconds}s @ ${sampleRate} Hz)`)
