# Données embarquées de l'API

## `common-passwords.txt`

Liste hors ligne des mots de passe compromis (ADR-0024, section 7), chargée au démarrage après
contrôle de son empreinte SHA-256 (`COMMON_PASSWORDS_SHA256`, `src/auth/password/common-passwords.ts`).

- **Source** : [SecLists](https://github.com/danielmiessler/SecLists), fichier
  `Passwords/Common-Credentials/xato-net-10-million-passwords-1000000.txt` (1 000 000 lignes,
  SHA-256 `424a3e03a17df0a2bc2b3ca749d81b04e79d59cb7aeec8876a5a3f308d0caf51`, relevé le 2026-11-28).
- **Licence** : MIT, Copyright (c) 2018 Daniel Miessler (fichier `LICENSE` de SecLists, SHA-256
  `3dbdc93d5f8829de0941744841730a09c106d0732e5ae0e98ca1d77be7ded66c`).
- **Transformation** : chaque ligne normalisée NFKC puis mise en minuscules ; gardée si elle compte
  au moins 12 points de code (les plus courtes sont déjà refusées par la longueur minimale) et ne
  contient aucun caractère de contrôle ; dédoublonnée ; triée par unités de code ; une entrée par
  ligne, saut de ligne final.
- **Résultat** : 46 146 entrées, SHA-256
  `e1e5d002f1b7144d4826ff33ac03fa25ce5e1bb214ffde9c82da2245190716fb`.

Toute mise à jour change le fichier et la constante d'empreinte dans le même commit. La licence
de SecLists est reproduite telle quelle dans `common-passwords.LICENSE`, copiée dans l'image avec
la liste.
