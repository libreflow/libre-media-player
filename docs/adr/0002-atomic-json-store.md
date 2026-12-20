# ADR-0002 — Persistance JSON : un store unique, écritures atomiques et sérialisées

## Statut
Accepté (implémenté dans `src/jsonStore.ts`).

## Contexte
Trois petits fichiers d'état (`settings.json`, `resume.json`, `recent.json`)
dans `$APPCONFIG`. Des copies de la logique de lecture/écriture avaient
provoqué des courses read-modify-write (perte de mises à jour concurrentes)
et un bug de cache (prune annulé par la sauvegarde suivante).

## Décision
Un seul store partagé (`createJsonStore`) avec quatre garanties :
1. **Cache mémoire** après la première lecture (les lectures suivantes ne
   touchent plus le disque).
2. **Chaîne d'écriture sérialisée** : chaque `mutate` s'enchaîne derrière la
   précédente.
3. **Écriture atomique** : fichier `.tmp` + `rename` (fallback écriture
   directe si le rename échoue).
4. **Fallback sur fichier corrompu** : valeur par défaut, jamais de bannière
   d'erreur ; validation par clé (une valeur invalide ne pourrit pas les autres).

La lecture initiale est dédupliquée (`readPromise`) pour éviter deux lectures
disque concurrentes avant mise en cache.

## Conséquences
- + Zéro duplication de logique de persistance, testée (`persistence-race.test.ts`).
- + Un crash mid-write ne laisse jamais un JSON à moitié écrit.
- − Un seul point de panne : mitigé par le fallback + les tests de race.

## Portée des chemins
Les lectures/écritures du webview restent confinées à `$APPCONFIG/*`
(capabilities). Les sondes d'existence passent par la commande Rust
`path_exists`, pas par `fs:exists`, et sont limitées à `$APPCONFIG`, aux
chemins média (recents/reprise) et aux sidecars/captures liés à la vidéo
courante ; aucun chemin arbitraire n'est accepté.
