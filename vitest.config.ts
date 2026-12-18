import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    environment: 'jsdom',
    // jsdom creation dominated the test run (84% of the tracked time -- one
    // environment per file). vmThreads keeps per-file module isolation while
    // reusing one environment per worker thread.
    pool: 'vmThreads',

    // Langue "OS" fixée à fr-FR pour des tests déterministes (détectée via
    // navigator.language sinon, et jsdom rapporte en-US).
    setupFiles: ['./src/test-setup.ts'],

    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary'],
      // Seuils mesurés sur la suite actuelle : bloque les régressions de
      // couverture plutôt que de viser un chiffre artificiellement haut.
      // Mesuré : statements 75.22, branches 67.29, functions 66.43,
      // lines 78.68 (226 tests) -- seuils fixés juste en dessous.
      thresholds: {
        statements: 74,
        branches: 66,
        functions: 65,
        lines: 78,
      },
    },
  },
})
