# lpo — CLI de logposeOps

Piloter logposeOps depuis le terminal ou la CI, avec un jeton d'API `lpo_…`.

```sh
lpo login --api https://logposeops.com   # affiche un code et ouvre la console : approuvez-le, c'est tout
lpo login --no-browser                        # sur un serveur ou en SSH : ouvrez l'adresse affichée vous-même
# Ou avec un jeton créé dans la console (Réglages › Jetons) :
lpo login --token-stdin --api https://logposeops.com < jeton.txt
lpo whoami
lpo logout          # oublie le jeton sur ce poste ; révoquez-le dans la console s'il a pu fuir
```

Relier un dossier à un projet :

```sh
cd ~/code/mon-app
lpo link                       # liste les projets accessibles
lpo link mon-app                 # relie ce dossier à mon-app, environnement de l'instance
lpo link "Mon App"               # le nom affiché marche aussi, sans casse ni accents ; plusieurs projets possibles : liste
lpo link mon-app --environment prod
lpo status                     # état, services, répliques prêtes et adresses publiques ; --json pour un script
lpo unlink
```

La liaison est gardée dans la configuration de la personne (`links`, par dossier absolu), jamais dans le dépôt : aucun
fichier à ignorer. Un sous-dossier hérite de la liaison de son parent. `lpo logout` oublie le jeton et garde les liaisons.

Journaux et variables du projet relié (ou de `--project <id>`) :

```sh
lpo logs                          # dernière heure, tous les services
lpo logs -f --service api         # en direct, un seul service (Ctrl+C pour arrêter)
lpo logs --since 2h --limit 500   # --since : 15m, 2h, 1d ou une date ISO ; Loki garde 7 jours
lpo vars                          # variables partagées et par service ; un secret s'affiche « (secret, gardé au coffre) »
lpo vars --service api --json
```

`lpo logs -f` relit les journaux toutes les 2 s depuis la dernière ligne vue, sans la répéter : l'API ne pousse rien
(pas de flux), ce qui garde le même jeton et la même limite de débit que les autres appels. Les valeurs secrètes ne
sortent jamais de l'API ; la CLI ne peut donc pas les afficher.

Écritures (niveau exploitation ; chaque commande envoie sa propre clé d'idempotence) :

```sh
lpo vars set NIVEAU_JOURNAL=debug                    # variable partagée
lpo vars set PORT=8080 --service api                 # variable d'un service
printf %s "$CLE" | lpo vars set CLE_API --secret     # secret lu sur l'entrée standard, jamais dans l'historique
lpo vars unset NIVEAU_JOURNAL
lpo redeploy --service api                           # suit l'opération jusqu'au bout ; --detach pour rendre la main
lpo restart --service api
lpo rollback --service api --reason "régression du tri"   # ouvre une PR d'infra vers l'image précédente
```

La valeur d'une variable n'est jamais répétée en sortie, même non secrète : elle peut finir dans un journal de CI.

Environnement visé : `--environment dev|prod`, sinon celui de la liaison, sinon celui de l'instance. Il est envoyé à chaque
appel de `vars`, `run`, `redeploy`, `restart` et `domain`, et nommé dans la confirmation. `logs` ne lit que l'environnement
de l'instance ; `rollback` et `up` n'agissent que sur le développement. Une autre cible est refusée, sans rien changer.

Sans `--service`, `redeploy` et `restart` visent le seul service du projet, ou demandent lequel.

Envoyer un dossier et le déployer, sans commit ni dépôt relié :

```sh
lpo up --service api                                 # empaquette, envoie, journal en direct, puis déploiement
lpo up --project mon-app --service api --json          # une seule sortie JSON à la fin (construction et déploiement)
lpo up --service api --detach                        # rend la main dès l'envoi accepté (construction suivie ailleurs)
lpo help up                                          # aide détaillée
```

En CI (GitHub Actions par exemple), lancez `lpo up --json` avec le jeton du projet rangé dans les secrets du dépôt :
la sortie JSON donne la construction, l'image et l'état du déploiement.

`lpo up` empaquette le dossier courant en tar.gz (fichiers à la racine de l'archive) et l'envoie à
`POST /api/v1/projects/{p}/services/{s}/uploads` avec une clé d'idempotence, gardée pour les deux nouveaux essais
au plus (erreur réseau ou 5xx, sauf `503 builds_unavailable`). Puis il relit `GET /api/v1/builds/{id}?since=n`
toutes les 2 s et affiche le journal au fil de l'eau ; après réussite : image, empreinte, puis le déploiement, relu
toutes les 3 s pendant 60 s au plus tant qu'il est demandé. Ctrl+C arrête le suivi ; la construction continue.

- Jamais envoyés : `.git/`, `node_modules/`, `.env` et `.env.*` (sauf `.env.example`), ce qu'écartent `.gitignore` et
  `.lpoignore` à la racine (`*`, `**`, `?`, `[…]`, `/` en tête ou en fin, `!`, commentaires), les liens symboliques
  qui sortent du dossier (avertissement), les tubes, sockets et périphériques. Un lien n'est jamais suivi.
- Archive déterministe (entrées triées, dates et propriétaires à zéro, modes 0644/0755, gzip sans date) : le même
  dossier donne la même empreinte sha256, celle que le serveur rend comme `sha` de la construction.
- Plafonds du serveur vérifiés avant l'envoi : 50 Mo compressés, 500 Mo décompressés, 50 000 entrées ; le refus cite
  les plus gros dossiers, à écarter avec `.lpoignore`.
- Code de sortie `0` si l'image est construite et son déploiement demandé, fait, ou écarté faute de robot d'infra
  (avertissement) ; `1` sinon (construction en échec, déploiement écarté ou en échec, suivi interrompu).

Code : [`src/pack.mjs`](src/pack.mjs) (parcours, exclusions, écriture tar) et la commande `up` de
[`src/main.mjs`](src/main.mjs). Tests : `tests/cli-up.test.ts`.

Domaines :

```sh
lpo domain                                           # adresse technique et domaines publics, par service ; --json
lpo domain add app.exemple.com --service web         # domaine personnalisé ; --reason "<motif>" facultatif
```

`lpo domain add` passe par la même demande que la console (`POST /api/v1/config-changes`, type `public_address`) et
rappelle l'enregistrement CNAME à créer chez le registraire, vers l'adresse technique du service.

Journal des actions :

```sh
lpo journal                                          # 50 dernières actions, la plus récente en bas
lpo journal --project mon-app --since 1d --failed      # refusées ou en échec, sur un jour
lpo journal export --since 30d -o journal.csv        # CSV pour un tableur (niveau administration) ; --format ndjson
```

L'export contient tout le journal gardé qui répond aux filtres ; il est lui-même inscrit au journal.

Commande locale avec les variables du service :

```sh
lpo run --service api -- npm run dev                 # variables partagées puis celles du service, secrets compris
lpo run --project mon-app --service api -- node scripts/migrate.mjs
```

Les variables du service s'ajoutent à l'environnement local et l'emportent sur lui. La commande garde le terminal
(entrée, sortie, Ctrl+C) et `lpo run` rend son code de sortie. Les valeurs restent en mémoire : jamais écrites sur le
disque, jamais affichées ; `lpo` n'écrit sur la sortie d'erreur que le nombre de variables lues. Il faut un jeton de
niveau administration ; chaque lecture est inscrite au journal de logposeOps, sans les valeurs.

En CI, sans fichier : `LPO_TOKEN` (secret de la CI) et `LPO_API`.

- Configuration : `~/.config/lpo/config.json` (ou `$XDG_CONFIG_HOME/lpo`, ou `LPO_CONFIG_DIR`), en `0600`. Un fichier
  lisible par d'autres comptes est refusé.
- Un jeton est vérifié auprès de l'instance avant d'être enregistré ; il n'est jamais affiché en entier.
- Codes de sortie : `0` réussi, `1` erreur, `2` mauvais usage, `4` authentification.
- Connexion par le navigateur (flux appareil, comme `gh auth login`) : aucun mot de passe ne passe par la CLI ; le jeton
  reçu est un jeton de compte au niveau de la personne, valable 90 jours, nommé « CLI <poste> » dans Réglages › Jetons.
  Seule l'adresse de l'instance visée est ouverte ; rien n'est ouvert avec `--no-browser`, en CI (`CI`) ou en SSH.
- Aucune dépendance ; Node 22 ou plus.

## Licence

MIT, voir `LICENSE`. La CLI est libre ; le service logposeOps reste un service payant.
