# Architecture

Lecteur vidéo desktop : **Tauri 2 (Rust) + React 19 / TypeScript**, moteur
**mpv** embarqué via `tauri-plugin-libmpv` (DLL wrapper `libmpv-wrapper.dll`
+ `libmpv-2.dll`, épinglées par SHA256 dans `scripts/mpv-libs.sha256`).
Cible de distribution : **Windows** (NSIS, association de fichiers via
hooks + `winreg`) ; les bundles Linux sont compilés en CI mais encore en
validation (roadmap #62).

```
W:\\libre-media-player
├── src/                     # front React 19 + TS
│   ├── main.tsx / App.tsx   # point d'entrée + composition racine
│   ├── components/          # Controls, SeekBar, TrackMenu, PlaylistPanel, ShortcutHelp…
│   ├── hooks/               # usePlayer, useMpvLifecycle, usePlaylist, useShortcuts,
│   │                        # useSubtitles, useResumePosition, useRecentFiles,
│   │                        # useFilePicker, useFileAssociation, useAppPrefs
│   ├── jsonStore.ts         # persistance JSON atomique (cache + chaîne sérialisée
│   │                        # + tmp/rename + fallback) — ADR-0002
│   ├── settings.ts / resume.ts / recent.ts   # trois stores bâtis sur jsonStore
│   ├── mpvCommand.ts        # wrapper des commandes mpv (whitelist Rust)
│   ├── mpvApi.ts            # lifecycle, propriétés scalaires et événements (commandes validées)
│   ├── fsExists.ts          # wrapper path_exists (périmètre Rust, pas de fs global)
│   ├── i18n.ts              # FR par défaut, détection de la langue OS
│   └── index.css / App.css  # design tokens (thème sombre + clair prefers-color-scheme)
├── src-tauri/
│   ├── src/lib.rs           # commandes IPC (toutes async + generate_handler!) :
│   │                        # get_initial_file, open_default_apps_settings,
│   │                        # mpv_command/mpv_init/mpv_destroy/mpv_get_property/
│   │                        # mpv_set_property (validés), path_exists (périmètre)
│   ├── capabilities/        # permissions Tauri 2 au moindre privilège
│   └── tauri.conf.json      # fenêtre, CSP, updater (pubkey minisign), bundle NSIS
├── scripts/                 # fetch-mpv-libs, check-contrast, check-bundle-size,
│                            # check-mpv-libs, make-test-wav, check-consistency
├── docs/adr/                # décisions structurantes (ADR-0001 mpv embarqué, ADR-0002)
└── .github/workflows/       # ci.yml (jobs frontend/rust/rust-windows/windows-smoke/
                             # windows-installer/linux-bundles/audit), build-release.yml
```

## Flux de lecture

```
fichier (arg CLI / drag-drop / boîte de dialogue)
  → App.tsx → usePlayer (état) + useMpvLifecycle (effets mpv)
  → mpvCommand.ts → invoke('mpv_command') → lib.rs (whitelist) → libmpv
  → événements mpv → usePlayer → UI (SeekBar, OSD, contrôles)
```

- `mpv_command` (Rust) n'accepte qu'une **liste blanche** de commandes
  (`loadfile`, `seek`, `add`, `stop`, `sub-add`, `screenshot-to-file`), avec
  validation des arguments. Les écritures de propriétés passent par
  `mpv_set_property`, dont la propriété et la valeur sont allowlistées ;
  `mpv_get_property` n'expose que des scalaires indexés par l'UI.
- Toute commande IPC est `async fn` et déclarée dans `generate_handler!`
  (règle Tauri 2 : une commande synchrone fige l'UI).

## Persistance

`settings.json`, `resume.json`, `recent.json` vivent dans le dossier de
config OS et passent tous par `createJsonStore` (ADR-0002) : cache mémoire,
chaîne d'écriture sérialisée, écriture atomique (tmp + rename), entrée
malformée rejetée individuellement (jamais de `JSON.parse` qui throw dans
la vue).

## Sécurité

- Capabilities Tauri 2 au **moindre privilège** : plus de wildcard `fs`,
  plus d'`opener:allow-open-url`, plus les permissions brutes `libmpv` ;
  `mpvApi`, `mpv_command` et `path_exists` remplacent ces permissions par
  des commandes Rust validées. Les sondes de chemins sont limitées à
  `$APPCONFIG`, aux médias et aux sidecars/captures de la vidéo courante.
- CSP renforcée (`object-src 'none'`, `base-uri 'self'`, `frame-ancestors
  'none'`, `form-action 'none'`).
- Secrets (clé privée minisign de l'updater) uniquement dans les secrets
  GitHub Actions — jamais dans le dépôt (gitleaks en CI).
- DLL natives épinglées par SHA256 (`scripts/check-mpv-libs.mjs`).

## Thèmes & accessibilité

Deux thèmes via `prefers-color-scheme` (tokens redéfinis dans
`src/index.css`) ; `scripts/check-contrast.mjs` vérifie WCAG AA (4.5:1) sur
les paires texte/fond des **deux** thèmes. Focus trap + restauration du
focus dans la boîte de dialogue d'aide, `prefers-reduced-motion` respecté.

## Tests

226 tests Vitest (jsdom) avec seuils de couverture dans `vitest.config.ts`
(74/66/65/78 mesurés : statements/branches/functions/lines) ; 8 tests Rust
(`cargo test`) ; smoke Windows en CI (`windows-smoke`) qui lance le vrai exe
avec un WAV généré (`scripts/make-test-wav.mjs`).
