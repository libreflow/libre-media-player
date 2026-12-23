#!/usr/bin/env node
// Télécharge les bibliothèques natives mpv depuis des releases immutable
// et vérifie SHA256 avant toute extraction. Ne jamais remplacer ces URLs par
// `releases/latest`: le plugin amont le fait et peut changer les DLL entre deux
// exécutions de CI alors que scripts/mpv-libs.sha256 reste inchangé.
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import SevenZip from '7z-wasm'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const LIB_DIR = join(ROOT, 'src-tauri', 'lib')

// Les empreintes ci-dessous sont celles des archives publiées par les
// maintainers, pas celles des DLL extraites. Les DLL Windows sont en outre
// contrôlées par scripts/check-mpv-libs.mjs après l'extraction.
const WRAPPER_RELEASE = 'v0.1.1'
const WRAPPER_BASE_URL = `https://github.com/nini22P/libmpv-wrapper/releases/download/${WRAPPER_RELEASE}`
const WRAPPER_ASSETS = {
  'windows-x86_64': {
    file: 'libmpv-wrapper-windows-x86_64.zip',
    sha256: 'd2ff8b2edcd34d2968e544adaa915e5e5c48eb1a0995945005269c2af119a492',
    library: 'libmpv-wrapper.dll',
  },
  'windows-aarch64': {
    file: 'libmpv-wrapper-windows-aarch64.zip',
    sha256: '3e8e504dddaadf4464589bafae74175d21ea401adb60ca2e516bb6003e6aa19d',
    library: 'libmpv-wrapper.dll',
  },
  'linux-x86_64': {
    file: 'libmpv-wrapper-linux-x86_64.zip',
    sha256: '1583564042f10be25166b52b6fe02db6d87cf9cef34985ba517048c044b7eee0',
    library: 'libmpv-wrapper.so',
  },
  'linux-aarch64': {
    file: 'libmpv-wrapper-linux-aarch64.zip',
    sha256: '94ff6465ae05a86b44e818089270af857657251166bd693caf4a87a53821d943',
    library: 'libmpv-wrapper.so',
  },
  'macos-x86_64': {
    file: 'libmpv-wrapper-macos-x86_64.zip',
    sha256: '99d65d7e368a456c883b4b3cf5d6384c9af64ec29dccaf4923548c2e3784b0e4',
    library: 'libmpv-wrapper.dylib',
  },
  'macos-aarch64': {
    file: 'libmpv-wrapper-macos-aarch64.zip',
    sha256: '086dbf977fe5b51785048cbd190f1809186513688be0ecea1ad27bd766c55de8',
    library: 'libmpv-wrapper.dylib',
  },
}

// Build LGPL non-v3, comme le fait le CLI du plugin. La release et le hash de
// l'archive sont épinglés afin que la DLL extraite reste celle du hash pin.
const MPV_RELEASE = '2026-12-17-af46702b05'
const MPV_BASE_URL = `https://github.com/zhongfly/mpv-winbuild/releases/download/${MPV_RELEASE}`
const MPV_ASSETS = {
  'windows-x86_64': {
    file: 'mpv-dev-lgpl-x86_64-20261217-git-af46702b05.7z',
    sha256: '8731bbbfa08b2359b45eb53579ac22e37c1637cbf1bcdafd10f423db8ff1f61c',
    library: 'libmpv-2.dll',
  },
  'windows-aarch64': {
    file: 'mpv-dev-lgpl-aarch64-20261217-git-af46702b05.7z',
    sha256: '8d4c5872a61096f6164fde061c9b34f0832b054bda74647d89991a53dadd5cf4',
    library: 'libmpv-2.dll',
  },
}

function systemKey() {
  const osNames = { win32: 'windows', linux: 'linux', darwin: 'macos' }
  const archNames = { x64: 'x86_64', arm64: 'aarch64' }
  const osName = osNames[process.platform]
  const archName = archNames[process.arch]
  if (!osName || !archName) {
    throw new Error(`Plateforme non supportée: ${process.platform}/${process.arch}`)
  }
  return `${osName}-${archName}`
}

async function downloadVerified(baseUrl, asset, workDir) {
  const url = `${baseUrl}/${asset.file}`
  const archivePath = join(workDir, asset.file)
  console.log(`mpv-libs: téléchargement ${url}`)
  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(`Échec du téléchargement ${url}: ${response.status} ${response.statusText}`)
  }
  if (!response.body) throw new Error(`Réponse vide pour ${url}`)
  await pipeline(Readable.fromWeb(response.body), createWriteStream(archivePath))
  const actual = createHash('sha256').update(readFileSync(archivePath)).digest('hex')
  if (actual !== asset.sha256) {
    throw new Error(
      `Hash SHA256 inattendu pour ${asset.file}\n  attendu ${asset.sha256}\n  obtenu  ${actual}`,
    )
  }
  console.log(`mpv-libs: archive vérifiée ${asset.file}`)
  return archivePath
}

async function extractArchive(archivePath, extractDir) {
  mkdirSync(extractDir, { recursive: true })
  const sevenZip = await SevenZip({ print: () => {}, printErr: () => {} })
  const mountSrc = '/archive_source'
  const mountDest = '/archive_dest'
  sevenZip.FS.mkdir(mountSrc)
  sevenZip.FS.mkdir(mountDest)
  sevenZip.FS.mount(sevenZip.NODEFS, { root: dirname(archivePath) }, mountSrc)
  sevenZip.FS.mount(sevenZip.NODEFS, { root: extractDir }, mountDest)
  try {
    sevenZip.callMain(['x', `${mountSrc}/${basename(archivePath)}`, `-o${mountDest}`, '-y'])
  } catch (error) {
    // 7z-wasm signale parfois une extraction réussie avec status === 0.
    if (!error || error.status !== 0) {
      throw new Error(`Échec de l'extraction de ${basename(archivePath)}: ${error}`)
    }
  } finally {
    try {
      sevenZip.FS.unmount(mountSrc)
      sevenZip.FS.unmount(mountDest)
    } catch {
      // Le montage peut déjà avoir été libéré par 7z-wasm.
    }
  }
}

function findFile(directory, fileName) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      const found = findFile(path, fileName)
      if (found) return found
    } else if (entry.name === fileName) {
      return path
    }
  }
  return null
}

async function installAsset(baseUrl, asset, workDir, label) {
  const archivePath = await downloadVerified(baseUrl, asset, workDir)
  const extractDir = join(workDir, `${label}-extract`)
  await extractArchive(archivePath, extractDir)
  const source = findFile(extractDir, asset.library)
  if (!source) throw new Error(`${asset.library} absent de ${asset.file}`)
  const destination = join(LIB_DIR, asset.library)
  copyFileSync(source, destination)
  console.log(`mpv-libs: ${asset.library} installé dans src-tauri/lib/`)
}

async function main() {
  const key = systemKey()
  const wrapper = WRAPPER_ASSETS[key]
  if (!wrapper) throw new Error(`Wrapper mpv non épinglé pour ${key}`)
  mkdirSync(LIB_DIR, { recursive: true })
  const workDir = mkdtempSync(join(LIB_DIR, '.fetch-'))
  try {
    await installAsset(WRAPPER_BASE_URL, wrapper, workDir, 'wrapper')
    if (process.platform === 'win32') {
      const mpv = MPV_ASSETS[key]
      if (!mpv) throw new Error(`libmpv non épinglé pour ${key}`)
      await installAsset(MPV_BASE_URL, mpv, workDir, 'libmpv')
    } else {
      console.log('mpv-libs: libmpv système requis sur Linux/macOS')
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
  console.log('mpv-libs: bibliothèques natives prêtes')
}

main().catch((error) => {
  console.error(`mpv-libs: ${error.message}`)
  process.exitCode = 1
})
