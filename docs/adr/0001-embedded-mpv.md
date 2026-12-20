# ADR-0001 — Moteur de lecture : mpv embarqué via libmpv, pas de `<video>` HTML

## Statut
Accepté (implémenté).

## Contexte
Un lecteur vidéo desktop peut s'appuyer sur la WebView pour décoder
(`<video>` + codecs du navigateur) ou embarquer un vrai moteur. La WebView2
(Windows) ne décode pas HEVC/x265, HDR, MKV avancé, AV1 selon les codecs
installés — un lecteur sérieux ne peut pas en dépendre.

## Décision
Embarquer **mpv via libmpv** (`tauri-plugin-libmpv`), rendu natif derrière la
webview transparente (`transparent: true` + `html, body { background:
transparent }` + `bundle.resources: lib/**/*`).

## Conséquences
- + Tous les formats/codecs supportés par mpv, hors‑ligne, sans dépendre des
  codecs système.
- + Contrôle total (propriétés observées, commandes, pistes, chapitres).
- − Deux DLL tierces à embarquer (`src-tauri/lib/`), téléchargées par
  `scripts/fetch-mpv-libs.mjs` puis **vérifiées par SHA256 épinglés**
  (`scripts/mpv-libs.sha256`, check CI) contre le risque de tag amont
  déplacé/compromis.
- − La webview ne doit jamais recevoir la commande mpv brute `command` (qui
  inclut `run` = shell) : whitelist côté Rust (`mpv_command` dans `lib.rs`),
  le webview passe par `src/mpvCommand.ts`.

## Alternatives rejetées
- `<video>` HTML : codecs insuffisants (HEVC/HDR), pas de pistes avancées.
- VLC/libvlc embarqué : licence LGPL/GPL plus contraignante pour la
  distribution, intégration plus lourde.
