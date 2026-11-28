# ADR-0024 — Authentification des CRM : connexion, TOTP, liens d'activation (CRM 3, lot 4)

- **Statut** : acceptée (conception écrite avant le code du lot 4)
- **Date** : 2026-11-28

## Contexte

L'ADR-0023 fixe les principes (cookies `__Host-`, CSRF à trois contrôles, durées de session, codes de secours, `reset-mfa`, liens d'activation à usage unique) et renvoie au lot 4 une série de choix précis : étapes intermédiaires de session et leur délai, ré-authentification récente, jeton pré-session, limiteurs, schémas `details` des nouveaux événements, interfaces de `reset-mfa` et `create-admin`, copie hors ligne des codes de secours, service d'activation. Cette ADR tranche ces choix. Elle **précise** l'ADR-0023 sans en changer les principes, sauf trois corrections signalées (route d'activation, colonnes de blocage, lecture du journal par `amg_app`) ; en cas d'écart, la présente ADR fait foi pour le lot 4.

Décisions prises par l'humain avant cette conception, non rediscutées ici : TOTP par application (pas de SMS), obligatoire pour l'admin et facultatif pour les clients ; 10 codes de secours et `reset-mfa` en dernier recours ; lien d'activation à usage unique, 7 jours (72 h au renvoi), jeton haché, sans mot de passe provisoire ; Argon2id ; emails par le worker au lot 5 ; hôtes et préfixes `/api/admin/*` sur `admin.`, `/api/client/*` sur `espace.` ; durées de session admin 30 min / 12 h, client 24 h / 14 j ; groupage IPv6 des limiteurs traité dans ce lot ; `SELECT` du journal retiré à `amg_app`.

Vérifié le 2026-11-28 (`npm view`, Context7) : `@node-rs/argon2` 2.2.2 (octobre 2026, binaires précompilés N-API, sans `node-gyp`, `parseOptions` pour la ré-empreinte) ; `argon2` 0.45.2 (liaison C, `node-gyp-build`) ; `otplib` 13.6.0 (six sous-paquets dont `@noble/hashes` et `@scure/base`, vérification avec `afterTimeStep`) ; `otpauth` 9.6.0 (`@noble/hashes`) ; `qrcode` 1.5.4 (dépend de `yargs`, dernière publication en 2025).

## Options envisagées

1. **TOTP par `otplib` 13.6.0** : complet, mais six paquets et deux bibliothèques cryptographiques tierces pour un calcul de 40 lignes sur `node:crypto` ; son anti-rejeu (`afterTimeStep`) n'est pas atomique, il faut de toute façon l'`UPDATE` conditionnel de l'ADR-0023. Écarté.
2. **`otpauth` 9.6.0** : plus léger, même objection. Écarté.
3. **TOTP maison (RFC 6238 sur HMAC-SHA-1 de `node:crypto`)**, éprouvé par les vecteurs de l'annexe B de la RFC 6238 et ceux de la RFC 4648 pour le base32 : **retenu**.
4. **QR code généré par l'API (`qrcode`)** : une dépendance vieillissante qui tire un analyseur de ligne de commande. Écarté : l'API rend l'URI `otpauth://`, l'application Angular dessine le QR localement (choix de la bibliothèque au lot `frontend`, sans service externe).
5. **`argon2` (liaison C)** : compilation ou binaires `node-gyp-build`. Écarté au profit de `@node-rs/argon2` (binaires N-API par plateforme, déjà prévu par l'ADR-0023).
6. **Vérification des mots de passe compromis par l'API HIBP** (k-anonymat) : impossible, l'API ne parle jamais à Internet (ADR-0023). **Liste hors ligne** embarquée : retenue.
7. **Blocage du compte par un compteur en base (`users.failed_login_count`, `locked_until`)** : il ne s'applique qu'aux comptes existants (un compte inconnu ne se bloque jamais : oracle d'énumération) et il permet de bloquer un compte à distance. Écarté : compteurs dans Redis, appliqués à l'identique aux adresses inconnues, et témoin d'appareil (OWASP, « device cookies ») pour ne pas bloquer le titulaire.
8. **Étape intermédiaire stockée hors du magasin de sessions** (clé Redis à part, second cookie) : deux mécanismes d'expiration et de révocation. Écarté : les étapes intermédiaires sont des sessions du même magasin, à délais propres, hors de la limite de sessions simultanées.
9. **Jeton pré-session stocké dans Redis** : inutile, le cookie `__Host-` ne peut pas être posé par un sous-domaine voisin et le jeton se dérive du cookie comme celui des sessions. Écarté.

## Décision

### 1. Étapes de session et délais propres

Étapes (`SessionStage`) : `MFA_REQUIRED` (mot de passe vérifié, TOTP attendu), `MFA_ENROLL` (mot de passe vérifié, TOTP à enrôler), `AUTHENTICATED`. Il n'existe pas d'étape « mot de passe vérifié » sans suite : la vérification du mot de passe produit directement l'une des trois.

| Étape           |                Inactivité |           Durée absolue | Index                         | Compte dans la limite (3 / 5) |
| --------------- | ------------------------: | ----------------------: | ----------------------------- | ----------------------------- |
| `MFA_REQUIRED`  |                     5 min |                  10 min | `sess-pend:<audience>:<uuid>` | non (3 en attente au plus)    |
| `MFA_ENROLL`    |                    10 min |                  20 min | `sess-pend:<audience>:<uuid>` | non (3 en attente au plus)    |
| `AUTHENTICATED` | admin 30 min, client 24 h | admin 12 h, client 14 j | `sess-idx:<audience>:<uuid>`  | oui                           |

- Une session en attente a son propre `it` et son propre `ae` : ses requêtes ne la prolongent que dans ces bornes, jamais dans celles de la session complète (consigne de l'ADR-0023).
- **Index des sessions en attente** séparé : une session en attente ne révoque jamais une session complète (quelqu'un qui connaît le mot de passe sans le second facteur ne peut pas déconnecter le titulaire). Au-delà de 3 sessions en attente par compte, la plus ancienne est supprimée, sans événement.
- **Promotion** (`MFA_REQUIRED` ou `MFA_ENROLL` → `AUTHENTICATED`) : nouveau script Lua `PROMOTE`, qui vérifie la session en attente (vivante, audience, étape attendue, génération), crée **une nouvelle session** (nouveau jeton, nouvel identifiant public, `ca` = `aa` = maintenant, `ae` et `it` de la politique de l'audience), applique la limite de sessions simultanées (révocations rendues pour `SESSION_REVOKED`, motif `limit`), puis supprime la session en attente. C'est une création et non une rotation : la durée absolue part de l'authentification complète, ce que la durée de vie bornée de l'étape en attente rend sans risque (une session en attente ne se prolonge pas au-delà de 10 ou 20 minutes).
- **Rotation à chaque changement d'étape et de droits** : connexion (jeton neuf ; la session présentée dans le cookie de l'audience, quelle qu'elle soit, est révoquée avant), promotion, ré-authentification, changement de mot de passe, changement ou retrait du TOTP, « fermer toutes les autres sessions » ; le nouveau jeton CSRF est rendu dans la réponse.
- **Génération par compte** : clé `amg:<env>:gen:<audience>:<uuid>` (entier, sans expiration ; absente = `0`). Chaque session porte la génération lue **avant** la lecture du compte en base ; `VALIDATE`, `ROTATE` et `PROMOTE` refusent (et suppriment) une session dont la génération diffère de la clé. « Tout révoquer » commence par `INCR` de la génération : une connexion en cours, qui a lu l'ancienne empreinte du mot de passe, produit une session aussitôt invalide. Les opérations qui changent un secret (changement de mot de passe, activation, enrôlement, `reset-mfa`) font `INCR` **avant** la transaction (Redis injoignable : 503, rien n'est modifié) **et après** (révocation proprement dite).
- **Format de session v2** (`v = '2'`), champs ajoutés : `gen` (génération), `fa` (échecs dans cette session : codes TOTP en attente, ré-authentifications), `enr` (`'1'` : enrôlement préautorisé par un code d'enrôlement déjà consommé). Étape `stg` ∈ les trois valeurs ci-dessus. Un enregistrement v1 est illisible, donc absent : le déploiement du lot 4 déconnecte tout le monde (aucun utilisateur réel à cette date).
- **Gardes** : décorateur `@AllowStages(...)` (défaut : `AUTHENTICATED` seule) ; `POST …/session/logout` admet aussi les étapes en attente (abandon d'une connexion). Une session en attente présentée à une route `AUTHENTICATED` : 401 générique, sans journal.
- **Scripts nouveaux ou modifiés** : `CREATE` (étape et index selon l'étape), `VALIDATE` (génération), `PROMOTE`, `REVOKE_ALL` (`INCR` de la génération, deux index), `REVOKE_OTHERS_AND_ROTATE` (`INCR`, suppression de toutes les sessions du compte sauf la courante, dans les deux index, puis rotation de la courante sous la nouvelle génération, `aa` remis à maintenant si demandé), `RECORD_FAILURE` (incrémente `fa` ; au seuil, supprime la session et rend `revoked`). Toutes les commandes sont déjà dans l'ACL de l'utilisateur Redis de l'API (`hget`, `hset`, `hmget`, `incr`, `get`, `zadd`, `zrange`, `zrem`, `zcard`, `del`, `pexpireat`…) : **aucun changement d'ACL**.

### 2. Connexion par mot de passe

`POST /api/<audience>/auth/login` (`/api/admin/…` sur `admin.`, `/api/client/…` sur `espace.`), `@Public()`, `@PreSession()`. Corps `z.strictObject({ email: emailSchema, password: z.string().min(1).max(256) })` ; au-delà : 400 (indépendant du compte).

Déroulement, **identique quel que soit le compte** jusqu'à l'étape 8 :

1. gardes : limitation globale, hôte, CSRF (jeton pré-session, `Sec-Fetch-Site`, `Origin`) ;
2. validation Zod ; mot de passe normalisé **NFKC** (même normalisation à l'enregistrement et à la vérification) ;
3. limiteurs `login-ip`, `login-net` et `login-ip-account` (section 4) : dépassement → 429 + `Retry-After` ;
4. lecture du témoin d'appareil (section 4) s'il est présent : `uuid` du compte associé, ou rien ;
5. lecture du compte par email (`findUnique`, index unique) ; compte d'un **autre rôle que l'audience de l'hôte** (admin sur `espace.`, client sur `admin.`) : traité comme inconnu ;
6. lecture de la génération (`GET` ; compte inconnu : `GET` d'une clé fixe, pour le même nombre d'allers-retours) ;
7. **réservation d'une tentative** (script `ATTEMPT`, section 4) sur le compteur du témoin d'appareil s'il désigne ce compte, sinon sur celui du compte (empreinte de l'email, comptes inconnus compris) ; bloqué → 429 + `Retry-After`, **sans vérification** (l'état de blocage dépend des seules tentatives, pas de l'existence du compte) ;
8. **une vérification Argon2id, toujours** : contre l'empreinte du compte, ou contre une **empreinte factice** calculée au démarrage avec les paramètres courants pour un compte inconnu, d'un autre rôle, sans mot de passe (`INVITED`, après `reset-mfa`) ou `DISABLED` ;
9. échec (y compris compte `DISABLED` avec le bon mot de passe) : **401 générique** (« Identifiants incorrects »), `LOGIN_FAILED` ;
10. succès : compteur remis à zéro ; ré-empreinte si `parseOptions` montre des paramètres périmés (`UPDATE password_hash` seul : ni `password_changed_at`, ni révocation, ni événement) ; étape suivante :
    - admin sans facteur TOTP confirmé → `MFA_ENROLL` (`enr = '0'` : un code d'enrôlement sera exigé à la confirmation, section 3) ;
    - admin avec facteur, ou client avec facteur → `MFA_REQUIRED` ;
    - client sans facteur → `AUTHENTICATED` directement (promotion immédiate, `LOGIN_SUCCEEDED`, `last_login_at`, témoin d'appareil renouvelé).
11. réponse 200 `{ stage, csrfToken }` (`csrfToken` dérivé du nouveau jeton), cookie de session posé, cookie pré-session effacé.

Second facteur à l'étape `MFA_REQUIRED` :

- `POST …/auth/mfa/verify` `{ code: /^\d{6}$/ }` : limiteur `mfa-ip`, réservation sur le compteur TOTP du compte, vérification (section 3), anti-rejeu en base, puis promotion. Échec : 401 (« Code incorrect »), `fa` incrémenté ; à 5 échecs la session en attente est supprimée (cookie effacé ; l'application recommence à la saisie du mot de passe).
- `POST …/auth/mfa/recovery` `{ code }` (format des codes de secours, section 3) : même schéma, compteur des codes de secours. Le blocage du compteur TOTP **n'empêche pas** l'usage d'un code de secours (compteurs distincts) : celui qui connaît le mot de passe et martèle le TOTP ne prive pas le titulaire de ses codes.
- `GET …/auth/status` (`@AllowStages('MFA_REQUIRED', 'MFA_ENROLL')`) : `{ stage, csrfToken, expiresAt, enrollmentCodeRequired }`.

**Temps constant** : le chemin d'un compte inconnu, d'un autre rôle, invité ou désactivé fait les mêmes opérations que celui d'un mauvais mot de passe : une requête indexée, deux ou trois commandes Redis, **une** vérification Argon2id, un `INSERT` au journal (`LOGIN_FAILED`), la même réponse (corps, en-têtes, aucun cookie posé). Seul le succès suit un autre chemin, qui suppose le bon mot de passe.

### 3. TOTP, codes de secours et codes d'enrôlement

**Algorithme** (RFC 6238, implémentation maison `apps/api/src/auth/totp.ts`) : HMAC-SHA-1, **6 chiffres, pas de 30 s**, origine Unix (compatibilité avec toutes les applications d'authentification courantes). Secret de **160 bits** (`crypto.randomBytes(20)`, recommandation de la RFC 4226). Pas `T = floor(maintenant / 30 s)`, horloge de l'API (injectable).

- **Fenêtre** : pas `T − 1`, `T`, `T + 1` (dérive d'horloge et délai de saisie). Les trois codes candidats sont calculés et **tous comparés** par `timingSafeEqual` (sans sortie anticipée) ; le pas retenu est le plus grand qui concorde.
- **Anti-rejeu** (ADR-0023) : `UPDATE public.totp_factors SET last_used_step = $pas WHERE user_id = $1 AND confirmed_at IS NOT NULL AND (last_used_step IS NULL OR last_used_step < $pas)` ; 0 ligne → refus, `MFA_FAILED` motif `replay`. Un code d'un pas antérieur au dernier accepté est donc aussi refusé.
- **Compteur du compte** (section 4) : 5 tentatives, puis blocage de 15 min doublé à chaque tentative suivante, plafond 24 h. Avec 3 codes admis par essai, la probabilité de deviner reste sous 1 sur 50 par an et par compte, pour un attaquant qui connaît déjà le mot de passe (qui est alerté au lot 5).

**Secret chiffré au repos** : AES-256-GCM, IV de 96 bits aléatoire par chiffrement, étiquette de 128 bits, **AAD = `user_id` (16 octets) ‖ `key_version` (4 octets, gros-boutiste)** (ADR-0023).

- **Clés** : secret Docker `TOTP_KEYS_FILE` (nom corrigé : le commentaire de `schema.prisma` disait `TOTP_KEY_FILE`), une ligne `1:<clé>[,2:<clé>…]` (pas de saut de ligne : `loadEnv` refuse les caractères de contrôle), chaque clé de 32 octets en base64url sans remplissage (43 caractères, `openssl rand 32 | basenc --base64url | tr -d =`), versions entières ≥ 1, uniques, 8 au plus ; **la plus haute est la clé courante** (chiffrement), les autres ne servent qu'au déchiffrement. Format invalide : refus de démarrer.
- **Séparation des usages** : chaque clé maîtresse n'est jamais utilisée directement ; HKDF-SHA-256 (`crypto.hkdfSync`, sel vide) en dérive la clé des secrets (`info = "amg-totp-secret-v1"`) et celle des tickets d'enrôlement (`info = "amg-totp-enroll-ticket-v1"`).
- **Rotation** : ajouter une version, redéployer (les nouveaux secrets sont chiffrés avec elle), lancer `rotate-totp-key` (section 6 : déchiffre et rechiffre chaque facteur, un `UPDATE … WHERE user_id = $1 AND key_version = $ancienne`, une transaction par compte), vérifier qu'aucun facteur n'a plus l'ancienne version (la commande le compte), retirer l'ancienne version et redéployer. Clé compromise : même procédure, puis `reset-mfa` des comptes concernés si la base a fuité avec la clé.

**Enrôlement** (`MFA_ENROLL`, ou `AUTHENTICATED` avec ré-authentification récente pour remplacer un facteur) :

1. `POST …/auth/mfa/enrollment` : l'API tire un secret et rend `{ otpauthUri, secret, ticket, expiresAt }` ; **rien n'est stocké**. `otpauthUri` = `otpauth://totp/<émetteur>:<email>?secret=<base32>&issuer=<émetteur>&algorithm=SHA1&digits=6&period=30` (composants encodés ; émetteur `AMG Atelier` ou `AMG Espace client`) ; `secret` en base32 RFC 4648 sans remplissage, groupé par 4 pour la saisie manuelle. `ticket` = base64url(version de clé ‖ IV ‖ AES-256-GCM(secret ‖ échéance) ‖ étiquette), AAD = `"enroll"` ‖ `user_id` ‖ identifiant public de la session, échéance 10 min : le secret ne peut être confirmé que par cette session, pour ce compte, pendant 10 minutes. L'application dessine le QR localement depuis `otpauthUri` (jamais de service externe, jamais de stockage local, jamais de journal).
2. `POST …/auth/mfa/enrollment/confirm` `{ ticket, code, enrollmentCode? }` : ticket déchiffré et contrôlé, code TOTP vérifié contre le secret du ticket (fenêtre ci-dessus), puis **dans une transaction** : consommation du code d'enrôlement s'il est exigé ; insertion ou remplacement du facteur (`confirmed_at = now()`, `last_used_step` = pas du code, qui ne peut donc pas resservir) ; suppression des codes de secours et insertion de 10 nouveaux. Après validation : `INCR` de génération, promotion (`MFA_ENROLL`) ou `REVOKE_OTHERS_AND_ROTATE` (remplacement). Réponse `{ stage, csrfToken, recoveryCodes }` : codes montrés **une seule fois**.
3. **Code d'enrôlement exigé** : pour un admin à l'étape `MFA_ENROLL` avec `enr = '0'` (connexion d'un admin sans facteur). Il ne l'est pas après une activation admin (code déjà consommé avec le lien : `enr = '1'`), ni pour un remplacement depuis une session complète (ré-authentification récente avec l'ancien facteur ou un code de secours), ni pour un client (TOTP facultatif). Un facteur est toujours inséré confirmé : une ligne `confirmed_at IS NULL` (qui ne devrait jamais exister) est traitée comme absente.
4. Retrait : `DELETE /api/client/auth/mfa` (client seulement, ré-authentification récente ; la route n'existe pas sous `/api/admin/`, l'admin ne peut que remplacer son facteur) : facteur et codes de secours supprimés, `REVOKE_OTHERS_AND_ROTATE`, `MFA_RESET` (`by: 'self'`).

**Codes de secours** : 10 codes de 80 bits (`crypto.randomBytes(10)`), en **base32 de Crockford** (16 caractères, sans `I`, `L`, `O`, `U`), affichés `XXXX-XXXX-XXXX-XXXX`. Saisie normalisée avant validation : espaces et tirets retirés, majuscules, `O` → `0`, `I` et `L` → `1`, puis `/^[0-9A-HJKMNP-TV-Z]{16}$/`. Empreinte = **HMAC-SHA-256** (clé `RECOVERY_PEPPER_FILE`, 32 octets en base64url) de `"amg-recovery-v1" ‖ 0x00 ‖ user_id ‖ 0x00 ‖ code` : le même code n'a pas la même empreinte sur deux comptes. Vérification : lecture des empreintes non consommées du compte (10 au plus), comparaison de **toutes** par `timingSafeEqual`, puis `UPDATE public.recovery_codes SET consumed_at = now() WHERE id = $1 AND consumed_at IS NULL` (0 ligne : déjà consommé par une requête concurrente, refus). Régénération : `POST …/auth/recovery-codes` (ré-authentification récente, facteur présent), suppression des anciens et insertion de 10 nouveaux dans une transaction. Rotation du poivre : seulement en cas de compromission, elle invalide tous les codes de secours et d'enrôlement (régénération par chaque titulaire, codes d'enrôlement réémis).

**Codes d'enrôlement** : même format, même poivre, étiquette `"amg-enrollment-v1"`, 30 minutes, un seul vivant par compte (index existant), consommation par le motif conditionnel de l'ADR-0023 dans la transaction qui s'en sert.

### 4. Limitation de débit, blocage progressif et témoin d'appareil

**Groupage des adresses** : la limite globale reste à 300 requêtes par minute et par IP, IPv6 groupées par **/64** (même groupage que le `ipv6Subnet=64` du limiteur Traefik). Les limiteurs d'authentification groupent les IPv4 par /32 et les IPv6 par **/56** (allocation résidentielle courante), plus un limiteur IPv6 par **/48** (allocation d'entreprise) à seuil quadruple. `ipKey` reçoit la longueur de préfixe en paramètre (`normalizeIP` de `@fastify/rate-limit`).

**Limiteurs à fenêtre fixe** (`createKeyedLimiter`, espace `amg:<env>:rl:`, toute requête comptée) :

| Nom                | Clé                                  | Max | Fenêtre | Routes                                       |
| ------------------ | ------------------------------------ | --: | ------: | -------------------------------------------- |
| `login-ip`         | IP (/32, /56)                        |  30 |  15 min | `auth/login`                                 |
| `login-net`        | IPv6 /48 seulement                   | 120 |  15 min | `auth/login`                                 |
| `login-ip-account` | IP (/32, /56) + empreinte de l'email |  10 |  15 min | `auth/login`                                 |
| `mfa-ip`           | IP (/32, /56)                        |  30 |  15 min | `auth/mfa/*`, `auth/reauth`, `auth/password` |
| `activation-ip`    | IP (/32, /56)                        |  10 |  15 min | `auth/activation`, `auth/activation/inspect` |
| `activation-net`   | IPv6 /48 seulement                   |  40 |  15 min | idem                                         |

Dépassement : 429 générique + `Retry-After`, `RATE_LIMITED` une fois par clé et par 10 minutes (anti-répétition existante). Ces compteurs ne dépendent pas de l'existence du compte.

**Limite par compte seul = blocage progressif** : un compteur à fenêtre fixe par compte serait un levier de déni de service (un réseau d'IP bloquerait le titulaire). Le « compte seul » est donc couvert par un compteur de tentatives à blocage progressif, **contourné par le témoin d'appareil du titulaire**. Script Lua `ATTEMPT` (atomique) : si `maintenant < fin du blocage`, refus sans compter ; sinon `n ← n + 1`, et si `n ≥ seuil`, `fin ← maintenant + min(base × 2^(n − seuil), plafond)` ; la tentative courante est admise (réserver avant de vérifier : aucune rafale concurrente ne dépasse le seuil). Succès : compteur supprimé. Entrée dans un blocage : `ACCOUNT_LOCKED`.

| Compteur                         | Clé                                          | Seuil |                                                 Base | Plafond | Vie de la clé          |
| -------------------------------- | -------------------------------------------- | ----: | ---------------------------------------------------: | ------: | ---------------------- |
| mot de passe, sans témoin        | `lock:pwd:<audience>:<empreinte de l'email>` |     5 |                                                1 min |  15 min | 24 h après la dernière |
| mot de passe, avec témoin        | champ `fa` du témoin                         |     5 | — (témoin supprimé : retour au compteur sans témoin) |       — | celle du témoin        |
| TOTP                             | `lock:totp:<audience>:<uuid>`                |     5 |                                               15 min |    24 h | 48 h après la dernière |
| code de secours                  | `lock:rec:<audience>:<uuid>`                 |     5 |                                               15 min |    24 h | 48 h après la dernière |
| code d'enrôlement à l'activation | `lock:enr:<empreinte du lien>`               |     5 |                                     — (lien révoqué) |       — | échéance du lien       |

Le compteur sans témoin s'applique aussi aux adresses inconnues (même clé dérivée de l'email haché) : aucun oracle d'existence. Un succès depuis un appareil à témoin ne remet pas à zéro le compteur sans témoin (l'attaquant n'en profite pas).

**Témoin d'appareil** (OWASP, « device cookies ») : cookie `__Host-amg_admin_dev` / `__Host-amg_client_dev` (`Secure`, `HttpOnly`, `SameSite=Strict`, `Path=/`, `Max-Age` de 90 jours), jeton de 256 bits ; Redis `amg:<env>:dev:<audience>:<SHA-256 du jeton>` (hachage `{v, uid, fa, ca}`, expiration à 90 jours). Émis à chaque authentification complète (connexion, activation), l'ancien supprimé : un jeton neuf à chaque connexion. Il **ne dispense d'aucun facteur et ne prolonge aucune session** (l'ADR-0023 « aucun appareil de confiance » reste vraie) : il sert seulement à appliquer au titulaire, sur un navigateur où il s'est déjà connecté, un compteur propre au lieu du compteur du compte. Le champ `knownDevice` de `LOGIN_SUCCEEDED` en dérive (alerte de nouvelle connexion au lot 5). Cookie strictement nécessaire à la sécurité de l'authentification : exempté de consentement, à inscrire dans `docs/CONFORMITE.md`.

**Coût d'Argon2id borné** : au plus 2 calculs simultanés, file de 16 ; file pleine → 503 + `Retry-After: 5` (aucune vérification, réponse identique pour tous les comptes).

### 5. Jeton pré-session et CSRF des routes publiques

- `GET /api/<audience>/auth/pre-session` (`@Public()`, limite globale) : pose `__Host-amg_admin_pre` / `__Host-amg_client_pre` (256 bits, `Secure`, `HttpOnly`, `SameSite=Strict`, `Path=/`, cookie de session) et rend `{ csrfToken }` = base64url(HMAC-SHA-256(clé = 32 octets du cookie, `"amg-csrf-pre-v1"`)). Rien n'est stocké : le préfixe `__Host-` empêche `espace.`, `admin.` ou le site public de poser ce cookie à la place de l'hôte, et le cookie est illisible par un script.
- Routes `@PreSession()` (`auth/login`, `auth/activation`, `auth/activation/inspect`) : la garde CSRF exige **les trois contrôles** de l'ADR-0023, le jeton étant dérivé du cookie pré-session au lieu du cookie de session (comparaison en temps constant). Une route `@Public()` non `GET` sans `@PreSession()` est refusée par la garde (aucune aujourd'hui).
- Le cookie pré-session est effacé à la création d'une session ; il n'en devient jamais le jeton (aucune fixation : le jeton de session est toujours tiré par le serveur).
- Routes des étapes en attente : session existante, jeton CSRF dérivé de la session (rendu par `login`, `activation` et `auth/status`).

### 6. Ré-authentification récente

- `POST …/auth/reauth` (`AUTHENTICATED`) `{ password, totpCode?, recoveryCode? }` : mot de passe (Argon2id), puis second facteur **obligatoire pour l'admin** et pour un client qui en a un (un seul des deux champs). Succès : rotation avec `aa` = maintenant, réponse `{ csrfToken, recentAuthUntil }` ; échec : 401, `fa` de la session incrémenté, **5 échecs → session révoquée** (`SESSION_REVOKED`, motif `reauth-failures`), compteurs TOTP et codes de secours du compte appliqués.
- **Récente** = `maintenant − aa < 5 min` ; `aa` vaut l'heure de l'authentification complète ou de la dernière ré-authentification. `GET …/session` rend `recentAuthUntil` en plus.
- Décorateur `@RecentAuth()` et 4e garde globale (après hôte, session, CSRF) : refus **403** à corps fixe `{ statusCode: 403, error: 'Forbidden', message: 'Ré-authentification requise', code: 'REAUTH_REQUIRED' }`.
- Routes du lot 4 qui l'exigent : `POST …/auth/password`, `POST …/sessions/revoke-others`, `POST …/auth/mfa/enrollment` et `…/confirm` depuis `AUTHENTICATED`, `DELETE /api/client/auth/mfa`, `POST …/auth/recovery-codes`. Aux lots suivants : changement d'email, émission d'un lien à un client, export, suppression, révocation des sessions d'un client par l'admin.
- **Changement de mot de passe** `POST …/auth/password` `{ currentPassword, newPassword }` (ASVS 6.2.3 : l'actuel est exigé en plus de la ré-authentification) : politique (section 7, nouveau ≠ actuel), `INCR`, `UPDATE public.users SET password_hash = $nouveau, password_changed_at = now() WHERE id = $1 AND password_hash = $ancien` (0 ligne : changement concurrent, 409 générique), `REVOKE_OTHERS_AND_ROTATE`. Échec de l'actuel : 401, compté comme une ré-authentification manquée.
- **Fermer toutes les autres sessions** `POST …/sessions/revoke-others` : `REVOKE_OTHERS_AND_ROTATE`, réponse `{ revoked, csrfToken }`, `SESSIONS_REVOKED_ALL` motif `others`.

### 7. Service d'activation et politique de mot de passe

**Correction de l'ADR-0023** : la route n'est pas `POST /api/auth/activation` (hors préfixe d'audience, introuvable par la garde d'hôte) mais **`POST /api/<audience>/auth/activation`**, sur l'hôte du compte ; le lien reste `https://<hôte du CRM>/activation#<jeton>`.

- `POST …/auth/activation/inspect` `{ token }` (`@Public()`, `@PreSession()`, ne consomme rien) : `{ enrollmentCodeRequired, passwordMinLength }`, ou la réponse générique. Permet d'afficher le bon formulaire ; aucun `GET` ne lit ni ne consomme un jeton.
- `POST …/auth/activation` `{ token, password, enrollmentCode? }`, `token` en base64url strict de 43 caractères validé par Zod avant tout calcul.
  1. limiteurs `activation-ip`, `activation-net` ;
  2. lecture non verrouillante du lien vivant et de son compte (`token_hash` = SHA-256, rôle = audience de l'hôte, statut ≠ `DISABLED`) ; absent : **400 générique** à corps fixe (« Lien d'activation invalide ou expiré »), identique pour un jeton inconnu, expiré, révoqué, consommé, d'une autre audience ou d'un compte désactivé ; `ACCESS_DENIED` motif `activation-token` une fois par IP et par 10 minutes ;
  3. politique du mot de passe (ci-dessous) : 422 avec les motifs ; le lien n'est pas consommé ;
  4. code d'enrôlement **exigé** si le compte est admin (tout usage) ou si l'usage est `MFA_RESET` (les deux audiences : le lien seul ne reprend pas un compte qui avait un TOTP) ; absent : 422 motif `enrollment_code_required` ;
  5. empreinte Argon2id calculée **avant** la transaction ;
  6. `INCR` de génération ; **transaction** (`ReadCommitted`, 5 s) : `UPDATE public.activation_tokens t SET consumed_at = now() FROM public.users u WHERE t.token_hash = $1 AND t.consumed_at IS NULL AND t.revoked_at IS NULL AND t.expires_at > statement_timestamp() AND u.id = t.user_id AND u.role = CAST($2 AS public.user_role) AND u.status <> 'DISABLED' RETURNING …` (0 ligne : annulation, réponse générique) ; consommation du code d'enrôlement (empreintes comparées en temps constant puis `UPDATE` conditionnel ; échec : annulation, **le lien reste intact**, 401 « Code d'enrôlement incorrect », compteur `lock:enr` ; 5 échecs : lien révoqué) ; `UPDATE public.users SET password_hash = $3, password_changed_at = now(), status = 'ACTIVE' WHERE id = $4 AND status <> 'DISABLED'` (0 ligne : désactivé entre-temps, annulation, réponse générique) ; révocation des codes d'enrôlement encore vivants ;
  7. après validation : `REVOKE_ALL` du compte, puis session : client sans facteur → `AUTHENTICATED` ; client avec facteur (`PASSWORD_RESET`) → `MFA_REQUIRED` ; admin → `MFA_ENROLL` avec `enr = '1'` ; réponse 200 `{ stage, csrfToken }`, témoin d'appareil si `AUTHENTICATED` ; événements `ACTIVATION_LINK_CONSUMED`, `PASSWORD_CHANGED` (`via: 'activation'`), `SESSIONS_REVOKED_ALL` (`activation`), puis `LOGIN_SUCCEEDED` si `AUTHENTICATED`.
- **Pas d'exigence de temps constant** sur l'activation : le jeton est un aléa de 256 bits, l'existence d'un lien ne se devine pas ; les quatre cas d'échec du jeton restent indiscernables (corps et code).

**Politique de mot de passe** (ASVS 5.0 §6.2, NIST SP 800-63B rév. 4), fonction pure partagée (`@amg/shared-schemas` pour les règles, l'API pour la liste) :

- normalisation **NFKC**, longueur comptée en points de code : **12 au moins pour un client, 15 pour l'admin** (ASVS recommande 15 ; les clients sont des particuliers, l'admin a un gestionnaire de mots de passe et un compte à fort enjeu), **128 au plus** et 512 octets UTF-8 au plus (borne du coût d'Argon2) ;
- tout caractère imprimable admis, espaces compris ; caractères de contrôle (C0, C1) refusés ; **aucune règle de composition**, aucune expiration périodique ;
- refusé s'il figure dans la **liste hors ligne** (comparaison en minuscules) : `apps/api/assets/common-passwords.txt`, extraite de la liste de mots de passe fuités la plus fréquents de SecLists (`Passwords/Common-Credentials/xato-net-10-million-passwords-1000000.txt`, licence MIT ; chemin, licence et empreinte SHA-256 de la source revérifiés et cités dans l'en-tête du commit), **réduite aux entrées d'au moins 12 points de code** après NFKC (les plus courtes sont déjà refusées par la longueur), en minuscules, dédoublonnée, triée ; chargée au démarrage dans un `Set` après contrôle de son empreinte (constante du code) : fichier absent ou altéré, refus de démarrer ;
- refusé si, réduit à ses seules lettres en minuscules, il égale la partie locale de l'email, le nom affiché ou un mot du contexte (`amg`, `amgdecoration`, `amgdecorationdinterieur`, `decoration`, `atelier`, `espaceclient`) ;
- au changement : refusé s'il égale l'actuel ;
- 422 `{ statusCode: 422, error: 'Unprocessable Entity', message: 'Mot de passe refusé', code: 'PASSWORD_POLICY', reasons }`, `reasons` ⊂ `too_short`, `too_long`, `control_characters`, `common`, `identity`, `unchanged`, `enrollment_code_required`.

**Argon2id** (`@node-rs/argon2`, paramètres OWASP) : `memoryCost` 19 456 Kio, `timeCost` 2, `parallelism` 1, sortie 32 octets, sel de 16 octets tiré par la bibliothèque, algorithme et version 0x13 explicites ; chaîne PHC (`$argon2id$`, contrainte CHECK existante). 2 calculs simultanés : 38 Mio au plus, dans le budget de 256 Mio.

**Traduction des violations d'unicité (`23505`)** : par le **nom de la contrainte**, jamais par le message. Erreurs de Prisma 7 sous l'adaptateur `pg` : `P2002` (requêtes du client) ou `P2010` (`$queryRaw`) portant le code `23505` et le nom de contrainte ; la forme exacte est relevée à l'implémentation (Context7) et éprouvée par un test d'intégration qui provoque chaque conflit. `activation_tokens_one_live_per_user_key` et `enrollment_codes_one_live_per_user_key` (deux émissions simultanées) → `ConcurrentIssuanceError` : commande serveur en code de sortie 75 (« émission concurrente, réessayez »), future route HTTP en 409 générique ; `users_email_key` → `create-admin` en code 3 (« adresse déjà utilisée », message pour l'exploitant seul) ; `totp_factors_pkey` (deux confirmations simultanées) → 409 générique ; `recovery_codes_user_id_code_hmac_key` → nouveau tirage, une fois. Toute autre `23505` : 500 générique, journal applicatif sans donnée personnelle.

### 8. Commandes serveur

Point d'entrée `node dist/cli.js <commande> [options]` dans l'image `amg-api` (distroless, sans shell), même chargement de configuration et mêmes secrets que l'API. Lancement par un nouveau script `deploy/bin/account.sh <env> <commande> …`, réservé au compte d'administration de l'exploitant (jamais à la clé de déploiement, dont la commande forcée ne change pas) : conteneur ponctuel `amg_run` rôle `cli`, réseau de données, secrets de l'API en lecture seule, utilisateur 65532, racine en lecture seule, aucune capacité, **pilote de journal `none`** (rien de la sortie n'est conservé par Docker), `-it`. La commande **refuse de tourner sans terminal** (`process.stdin.isTTY` et `process.stdout.isTTY`) : lien et code ne s'écrivent que sur le terminal, jamais dans un journal. Chaque commande demande de retaper l'email du compte pour confirmer, journalise son action (`actorId` null, `by` dans `details`) et sort en 0 (fait), 2 (arguments invalides), 3 (refus métier), 75 (émission concurrente), 1 (autre erreur).

| Commande                | Options                                     | Effet                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `create-admin`          | `--email`, `--name`                         | refuse s'il existe un admin non `DISABLED` (un seul admin) ; crée le compte `ADMIN` `INVITED` ; émet un lien `INVITATION` (7 j, `https://<ADMIN_ORIGIN>/activation#…`) et un **code d'enrôlement** (30 min) ; les affiche une fois. Usage prévu : en présence d'Amandine, qui active aussitôt.                                                                                                                                                                                 |
| `reset-mfa`             | `--email`, `--verified in-person\|callback` | après vérification d'identité (ADR-0023 : en personne, ou rappel sur un numéro déjà connu ; l'option la consigne dans `details`) : `INCR` de génération ; transaction : facteur et codes de secours supprimés, `password_hash` à NULL, liens et codes d'enrôlement vivants révoqués, lien `MFA_RESET` (72 h) et code d'enrôlement (30 min) émis ; puis `REVOKE_ALL` ; affiche lien et code (au lot 5, le lien part par email et le code reste remis en personne ou au rappel). |
| `issue-enrollment-code` | `--email`                                   | pour un admin sans facteur confirmé ou un compte dont le lien `MFA_RESET` est vivant : révoque le code vivant et en émet un nouveau (30 min). Couvre le code expiré avant usage, sans toucher au mot de passe.                                                                                                                                                                                                                                                                 |
| `revoke-sessions`       | `--email`                                   | `REVOKE_ALL` (incident).                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `rotate-totp-key`       | aucune                                      | rechiffre sous la clé courante tout facteur d'une autre version (section 3) ; affiche le nombre restant par version.                                                                                                                                                                                                                                                                                                                                                           |

Avant le lot 5, `create-admin` et `reset-mfa` sont les seuls émetteurs de liens, en terminal ; aucune route HTTP n'en émet (l'invitation d'un client par Amandine arrive avec les emails, au lot 5).

### 9. Journal de sécurité : nouveaux événements et `details`

Champs communs inchangés (`userId`, `actorId`, `ip`, `device`). `audience` ∈ `ADMIN`, `CLIENT` dans tous les `details`. Aucune valeur ajoutée à l'énumération `security_event_type` : les 22 valeurs existantes suffisent. Schémas Zod stricts (`libs/api/db/src/journal.ts`), ajoutés dans le commit de la fonctionnalité qui les écrit :

| Type                         | `details` (objet strict)                                                                                                                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LOGIN_SUCCEEDED`            | `sessionId`, `via: 'password' \| 'activation'`, `secondFactor: 'none' \| 'totp' \| 'recovery' \| 'enrollment'`, `knownDevice: boolean`                                                      |
| `LOGIN_FAILED`               | `reason: 'unknown-account' \| 'wrong-password' \| 'no-password' \| 'disabled' \| 'wrong-audience' \| 'locked'`, `knownDevice: boolean` (`locked` : une fois par compteur et par 10 minutes) |
| `ACCOUNT_LOCKED`             | `factor: 'password' \| 'totp' \| 'recovery' \| 'enrollment'`, `scope: 'account' \| 'device' \| 'link'`, `attempts: 1..10 000`, `lockSeconds: 0..86 400`                                     |
| `MFA_SUCCEEDED`              | `method: 'totp' \| 'recovery'`, `context: 'login' \| 'reauth' \| 'enrollment'`                                                                                                              |
| `MFA_FAILED`                 | `method: 'totp' \| 'recovery' \| 'enrollment'`, `context: 'login' \| 'reauth' \| 'enrollment' \| 'activation'`, `reason: 'invalid' \| 'replay' \| 'locked'`                                 |
| `MFA_ENROLLED`               | `replaced: boolean`, `context: 'login' \| 'activation' \| 'settings'`                                                                                                                       |
| `MFA_RESET`                  | `by: 'operator' \| 'self'`, `verified: 'in-person' \| 'callback' \| null` (null pour `self`)                                                                                                |
| `RECOVERY_CODE_USED`         | `remaining: 0..10`, `context: 'login' \| 'reauth'`                                                                                                                                          |
| `RECOVERY_CODES_REGENERATED` | `count: 10`, `reason: 'enrollment' \| 'regenerate'`                                                                                                                                         |
| `ENROLLMENT_CODE_ISSUED`     | `by: 'create-admin' \| 'reset-mfa' \| 'issue-enrollment-code'`, `expiresInMinutes: 1..30`                                                                                                   |
| `ACTIVATION_LINK_ISSUED`     | `purpose: ActivationPurpose`, `by: 'create-admin' \| 'reset-mfa' \| 'admin'`, `expiresInHours: 1..168`                                                                                      |
| `ACTIVATION_LINK_CONSUMED`   | `purpose: ActivationPurpose`, `enrollmentCode: boolean`                                                                                                                                     |
| `PASSWORD_CHANGED`           | `via: 'settings' \| 'activation'`                                                                                                                                                           |
| `SESSIONS_REVOKED_ALL`       | `reason: 'others' \| 'password' \| 'activation' \| 'mfa' \| 'operator'`, `count: 0..20`, `keptSessionId: identifiant public \| null`                                                        |
| `RATE_LIMITED`               | `limiter: 'login-ip' \| 'login-net' \| 'login-ip-account' \| 'mfa-ip' \| 'activation-ip' \| 'activation-net'`                                                                               |
| `SESSION_REVOKED` (étendu)   | `reason` : ajout de `reauth-failures`                                                                                                                                                       |
| `ACCESS_DENIED` (étendu)     | `reason` : ajout de `activation-token`                                                                                                                                                      |

Jamais de jeton, de code, de secret, d'email ni d'empreinte d'email dans `details`. `EMAIL_CHANGED`, `ACCOUNT_DISABLED` et `NEW_DEVICE_ALERT` restent sans schéma (lots suivants ; l'alerte part du worker au lot 5, à partir de `knownDevice`).

### 10. Lecture du journal retirée à `amg_app`

- **`roles.sql` d'abord** (installé et rejoué avant la migration, comme au lot 3) : nouveau marqueur `amg_guard.journal_reader_split`. Dans `security_events_violation()`, une fois `journal_writer_split` posé : `amg_app` avec `SELECT` seul **ou sans aucun droit** admis tant que le nouveau marqueur est absent ; après, **aucun droit** seulement (lui rendre `SELECT` devient un écart). Le rejeu qui constate `amg_app` sans droit pose le marqueur. `security_events_settled_violation()` : état sans droit atteint sans marqueur → écart (« cliquet de lecture non posé »).
- **Migration** `…_journal_app_read_revoke` : `REVOKE SELECT ON TABLE "security_events" FROM "amg_app"`.
- **API** : le contrôle de connexion du pool principal refuse un `amg_app` qui a **un droit quelconque** sur le journal ; celui du pool du journal exige `INSERT` et `SELECT` (lecture future du journal par l'atelier).
- **`deploy/bin/restore-test.sh`** : l'empreinte du journal (nombre, dernier identifiant, md5 de `format('%s', e)`) se prend **sous `amg_journal`** dès que la migration `20261127120000_journal_role` figure dans la base restaurée (`amg_journal` y a `SELECT` et ne touche que le journal), sous `amg_app` pour une sauvegarde plus ancienne. Le libellé du journal du script et la procédure de fenêtre du journal (`docs/EXPLOITATION.md` §11 : empreintes avant et après « sous `amg_journal` ») changent dans le même commit ; `deploy/ci/test-scripts.sh` éprouve les deux branches.

### 11. Migrations Prisma et dépendances

Horodatages postérieurs à `20261127120000`, fixés au commit, une migration par changement :

1. `…_account_column_privileges` : `UPDATE` d'`amg_app` restreint par colonnes. `users` : `password_hash`, `password_changed_at`, `status`, `last_login_at`, `updated_at` (email et nom affiché aux lots suivants, par une nouvelle migration) ; `totp_factors` : toutes sauf `user_id` et `created_at` ; `recovery_codes` : `consumed_at` seule.
2. `…_recovery_code_and_totp_guards` : déclencheur des codes de secours (`created_at` forcé à `now()`, `consumed_at` de NULL à `now()` une seule fois, définitif, autres colonnes figées, CHECK `consumed_at >= created_at`) ; déclencheur de `totp_factors` (`last_used_step` ne décroît jamais ni ne redevient NULL, sauf dans le même `UPDATE` qu'un changement de `secret_ciphertext` ; `created_at` figé).
3. `…_drop_login_lock_columns` : suppression de `users.failed_login_count` et `users.locked_until` (blocage dans Redis, section 4) et de la contrainte `users_failed_login_count_check` ; `schema.prisma` mis à jour (contraction : aucun code ne les lit).
4. `…_journal_app_read_revoke` (section 10).

Chacune met à jour `privileges.test.ts` ou `constraints.test.ts`. Retour arrière : nouvelle migration (expansion/contraction).

Dépendances nouvelles :

- **`@node-rs/argon2` 2.2.2** (exacte, production) : Argon2id en binaire N-API précompilé, sans chaîne de compilation, choisi par l'ADR-0023 ; `check-deps.mjs` et Trivy couvrent son binaire de plateforme.
- **Liste de mots de passe** `apps/api/assets/common-passwords.txt` : donnée (SecLists, MIT), pas un paquet npm ; copiée dans l'image avec `dist/`.

Aucune autre : TOTP, base32, HKDF, AES-GCM et HMAC viennent de `node:crypto`.

### 12. Découpage en commits et tests

Chaque commit passe `npm run verify` ; les tests d'intégration (Postgres et Redis réels) tournent en CI.

1. `feat(db): droits d'UPDATE de l'API restreints par colonnes` : migration 1 ; `privileges.test.ts` (droits exacts par colonne, `UPDATE` d'une autre colonne refusé sous `amg_app`).
2. `feat(db): codes de secours et facteur TOTP gardés par la base` : migration 2 ; intégration (consommation définitive, `last_used_step` décroissant refusé, remplacement du secret admis, dates forcées).
3. `refactor(db): colonnes de blocage retirées de users` : migration 3, `schema.prisma`, dérive nulle.
4. `feat(db): lecture du journal retirée à amg_app` : `roles.sql` (cliquet), migration 4, contrôle de rôle des deux pools, `restore-test.sh`, `EXPLOITATION.md` §11 ; `roles-replay.test.ts` (état intermédiaire admis avant le marqueur, refusé après, `GRANT SELECT` rendu refusé), `privileges.test.ts`, test du refus de démarrage, `test-scripts.sh`.
5. `feat(api): secrets TOTP_KEYS et RECOVERY_PEPPER` : `secrets.ts`, analyse des versions, HKDF ; unitaires (formats refusés, version courante, rien dans les messages d'erreur).
6. `feat(api): Argon2id borné et politique de mot de passe` : dépendance, sémaphore, empreinte factice, ré-empreinte, politique, liste ; unitaires (chaque motif de refus, NFKC, empreinte de la liste, file pleine → 503).
7. `feat(api): TOTP RFC 6238 et chiffrement du secret` : unitaires (vecteurs de l'annexe B de la RFC 6238 et de la RFC 4648, fenêtre, comparaison sans sortie anticipée, AAD d'un autre compte ou d'une autre version refusée, ticket expiré ou d'une autre session refusé).
8. `feat(api): sessions v2 (étapes, génération, sessions en attente)` : scripts ; intégration Redis (délais propres, promotion, limite non touchée par les sessions en attente, génération : session créée pendant un « tout révoquer » invalide, `REVOKE_OTHERS_AND_ROTATE`, v1 illisible) ; **concurrence** : deux promotions simultanées de la même session, une seule réussit.
9. `feat(api): blocage progressif et témoin d'appareil` : script `ATTEMPT`, cookie ; unitaires et intégration (progression 1, 2, 4… plafond, **50 tentatives concurrentes : exactement 5 admises**, compte inconnu bloqué comme un connu, témoin qui contourne le blocage du compte, témoin supprimé après 5 échecs).
10. `feat(api): jeton pré-session, étapes de route et ré-authentification récente` : `@PreSession()`, `@AllowStages()`, `@RecentAuth()` ; HTTP (route publique sans jeton, jeton d'un autre cookie, 403 `REAUTH_REQUIRED` à 5 min pile, session en attente sur une route complète).
11. `feat(schemas): schémas des routes d'authentification` : `libs/shared/schemas/src/auth.ts` (corps stricts, réponses, corps d'erreur à `code`) ; unitaires (champ inconnu, bornes, normalisation des codes).
12. `feat(api): connexion et second facteur` : `login`, `mfa/verify`, `mfa/recovery`, `auth/status`, événements ; HTTP et intégration : accès croisé (admin sur `espace.`, client sur `admin.`, cookie d'une audience à l'autre), énumération (corps, en-têtes et cookies identiques pour inconnu, mauvais mot de passe, invité, désactivé, autre rôle), **temps constant** (unitaire : exactement une vérification Argon2id par chemin, empreinte factice pour l'inconnu ; intégration : médianes de 30 essais par cas dans un rapport de 0,8 à 1,25), anti-rejeu (même code deux fois, et deux requêtes **simultanées** avec le même code : une seule réussit), code de secours consommé une fois sous concurrence, 5 échecs TOTP → session en attente supprimée, limites 429 et `Retry-After`.
13. `feat(api): enrôlement TOTP et codes de secours` : HTTP et intégration (code d'enrôlement exigé pour l'admin `enr = '0'`, ticket d'une autre session, codes montrés une fois et régénérés, confirmations simultanées).
14. `feat(api): service d'activation` : `inspect`, `activation` ; intégration (cinq cas d'échec indiscernables, jeton d'admin sur `espace.`, politique avant consommation, code d'enrôlement faux qui laisse le lien intact puis révocation au 5e, désactivation concurrente, deux activations simultanées : une seule réussit, sessions antérieures révoquées).
15. `feat(api): ré-authentification, mot de passe, autres sessions, retrait du TOTP client` : HTTP et intégration (5 échecs → session révoquée, autres sessions révoquées, session courante gardée sous un nouveau jeton, route de retrait introuvable sur `admin.`).
16. `feat(api): commandes serveur de comptes` : `cli.ts`, `deploy/bin/account.sh`, service `cli` d'`amg_run` (avec `devops`) ; intégration (`create-admin` refusé s'il existe un admin, `reset-mfa` atomique, refus sans terminal, codes de sortie, `23505` d'émission concurrente → 75).
17. `docs: exploitation, conformité et feuille de route du lot 4` : `docs/EXPLOITATION.md` (commandes, secrets `TOTP_KEYS_FILE` et `RECOVERY_PEPPER_FILE` et leur rotation, ordre d'installation de `roles.sql`, **copie hors ligne des codes de secours de l'admin** : à l'enrôlement, l'exploitant recopie les 10 codes dans une enveloppe scellée datée ou une entrée dédiée de son gestionnaire de mots de passe, distincte de la copie d'Amandine, jamais en photo ni dans un message ; à chaque régénération ou `reset-mfa`, l'ancienne copie est détruite ; contrôle de l'enveloppe à chaque audit), `docs/CONFORMITE.md` (témoin d'appareil, cookie pré-session), `docs/ROADMAP.md`, `CHANGELOG.md`.

## Conséquences

- L'ADR-0023 est précisée et corrigée sur trois points : route d'activation sous le préfixe d'audience, colonnes de blocage de `users` retirées (blocage dans Redis), `amg_app` sans aucun droit sur le journal.
- Côté serveur (`devops`) : deux nouveaux secrets (`TOTP_KEYS_FILE`, `RECOVERY_PEPPER_FILE`, 640, groupe 65532) ; `roles.sql` de ce commit installé et rejoué **avant** le déploiement (sinon la migration 4 est refusée par le déclencheur d'événement) ; service `cli` d'`amg_run` à pilote de journal `none` ; `account.sh` hors de la commande forcée de la clé de déploiement.
- Le déploiement du lot 4 ferme toutes les sessions (format v2).
- Un admin qui perd sa session d'enrôlement après activation n'est pas bloqué : `issue-enrollment-code` lui rend un code sans toucher au mot de passe.
- Limites assumées : la liste hors ligne de mots de passe compromis est bien plus petite que la base HIBP ; un attaquant réparti peut maintenir le blocage d'un compte **pour les appareils sans témoin** (15 minutes renouvelées), sans toucher le titulaire sur ses appareils habituels ; un réseau de machines peut grossir le journal (`LOGIN_FAILED` à chaque tentative, plafonné par les limiteurs par IP).
- À vérifier à l'implémentation : forme exacte des erreurs d'unicité de Prisma 7 sous l'adaptateur `pg`, chemin et licence du fichier SecLists, comportement de `@node-rs/argon2` dans l'image distroless (binaire glibc).
