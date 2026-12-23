// Garde-fou WCAG AA : calcule les ratios de contraste des paires
// texte/fond déclarées via les design tokens de src/index.css et échoue
// (exit 1) si une paire de TEXTE normal passe sous 4.5:1.
// Les DEUX thèmes sont vérifiés : le bloc :root sombre ET le bloc :root
// redéfini dans @media (prefers-color-scheme: light).
// Lancé en CI -- bloque toute régression d'accessibilité visuelle.
import { readFileSync } from 'node:fs'

import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

const css = readFileSync(`${ROOT}src/index.css`, 'utf8')

// Body of the brace-matched block whose header starts at `from`.
function blockFrom(from) {
  const open = css.indexOf('{', from)
  if (open === -1) throw new Error('accolade ouvrante introuvable')
  let depth = 0
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++
    else if (css[i] === '}') {
      depth--
      if (depth === 0) return css.slice(open + 1, i)
    }
  }
  throw new Error('accolade fermante manquante')
}

const darkBlock = blockFrom(css.indexOf(':root'))
const lightMediaAt = css.indexOf('@media (prefers-color-scheme: light)')
if (lightMediaAt === -1) {
  throw new Error('bloc @media (prefers-color-scheme: light) introuvable dans src/index.css')
}
const lightRootAt = css.indexOf(':root', lightMediaAt)
if (lightRootAt === -1) {
  throw new Error('pas de :root dans le media light de src/index.css')
}
const lightBlock = blockFrom(lightRootAt)

function tokenIn(block, name) {
  const re = new RegExp('--' + name + ':\\s*([^;]+);')
  const m = block.match(re)
  if (!m) throw new Error(`token --${name} introuvable dans le bloc fourni`)
  return m[1].trim()
}

function token(name, theme) {
  const block = theme === 'light' ? lightBlock : darkBlock
  return tokenIn(block, name)
}

function parseColor(v) {
  v = v.trim()
  if (v.startsWith('#')) {
    const h = v.slice(1)
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 1]
  }
  const m = v.match(/rgba?\(([^)]+)\)/)
  if (!m) throw new Error(`couleur non parsée: ${v}`)
  const parts = m[1].split(',').map((x) => parseFloat(x))
  return [parts[0], parts[1], parts[2], parts.length > 3 ? parts[3] : 1]
}

function luminance([r, g, b]) {
  const f = (c) => {
    c /= 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
}

function ratio(fg, bg) {
  const l1 = luminance(fg)
  const l2 = luminance(bg)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

// Composite d'une couleur rgba sur un fond opaque.
function compositeOver(fg, bg) {
  const [r, g, b, a] = fg
  return [r * a + bg[0] * (1 - a), g * a + bg[1] * (1 - a), b * a + bg[2] * (1 - a), 1]
}

const AA = 4.5
let bad = 0

function checkTheme(theme) {
  const bg = parseColor(token('color-bg', theme))
  const overlay = compositeOver(parseColor(token('color-bg-overlay', theme)), bg)
  const errorBg = compositeOver(parseColor(token('color-error-bg', theme)), bg)
  const accent = parseColor(token('color-accent', theme))
  const accentHover = parseColor(token('color-accent-hover', theme))

  const pairs = [
    ['--color-text', parseColor(token('color-text', theme)), bg],
    ['--color-text-muted', parseColor(token('color-text-muted', theme)), bg],
    ['--color-text-faint', parseColor(token('color-text-faint', theme)), bg],
    ['--color-chapter', parseColor(token('color-chapter', theme)), bg],
    ['--color-text sur overlay', parseColor(token('color-text', theme)), overlay],
    ['--color-text-muted sur overlay', parseColor(token('color-text-muted', theme)), overlay],
    ['--color-text-faint sur overlay', parseColor(token('color-text-faint', theme)), overlay],
    ['--color-chapter sur overlay', parseColor(token('color-chapter', theme)), overlay],
    ['--color-error sur error-bg', parseColor(token('color-error', theme)), errorBg],
    ['bouton primaire #fff sur accent', [255, 255, 255, 1], accent],
    ['bouton primaire #fff sur accent-hover', [255, 255, 255, 1], accentHover],
  ]

  console.log(`-- thème ${theme} --`)
  for (const [label, fg, bgc] of pairs) {
    const r = ratio(fg, bgc)
    const ok = r >= AA
    if (!ok) bad++
    console.log(`${ok ? 'OK  ' : 'FAIL'} [${theme}] ${label}: ${r.toFixed(2)}:1 (AA normal >= ${AA}:1)`)
  }
}

checkTheme('dark')
checkTheme('light')

if (bad > 0) {
  console.error(`contrast: ${bad} paire(s) sous le seuil WCAG AA 4.5:1`)
  process.exit(1)
}
console.log('contrast: toutes les paires texte/fond passent WCAG AA (thèmes sombre ET clair)')
