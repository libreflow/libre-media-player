// Setup Vitest global : fixe la langue "OS" à fr-FR pour des tests
// déterministes. Sans ça, jsdom rapporte en-US et detectOsLocale() démarre
// l'app en anglais dans les tests.
Object.defineProperty(window.navigator, 'language', { value: 'fr-FR', configurable: true })

// RTL auto-cleanup only registers when afterEach is global; this project
// imports it from 'vitest' instead, so unmount every rendered tree after
// each test -- otherwise queries like getByRole find duplicates across
// tests in the same file.
import { afterEach } from 'vitest'
import { cleanup } from '@testing-library/react'

afterEach(() => {
  cleanup()
})
