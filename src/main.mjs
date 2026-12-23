// CLI logposeOps : un seul binaire `lpo`, sans dépendance, qui parle à
// l'API publique (/api/v1) avec un jeton d'API `lpo_…`. Le jeton vient de LPO_TOKEN (CI) ou de la configuration locale
// (~/.config/lpo/config.json, lisible par la seule personne). `lpo login` sans jeton passe par le navigateur (flux
// appareil) : la CLI affiche un code, la personne l'approuve dans la console où elle est connectée par le SSO.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pack, PackError } from './pack.mjs';

export const VERSION = '0.8.1';
export const DEFAULT_API = 'https://logposeops.com';
const TOKEN = /^lpo_[A-Za-z0-9_-]{43}$/;
/** Codes de sortie : 0 réussi, 1 erreur, 2 mauvais usage, 4 authentification (comme gh). */
export const EXIT = { ok: 0, error: 1, usage: 2, auth: 4 };
const LEVELS = { lecture: 'Lecture', exploitation: 'Exploitation', administration: 'Administration' };

const HELP = `lpo ${VERSION} — CLI de logposeOps

Usage : lpo <commande> [options]

Commandes :
  login     Se connecter : sans option, par le navigateur (code à approuver dans la console)
              --no-browser    afficher l'adresse sans ouvrir le navigateur (serveur, SSH)
              --token-stdin   enregistrer un jeton créé dans Réglages › Jetons, lu sur l'entrée standard
              --token <jeton> le passer en argument (reste dans l'historique du terminal)
              --api <adresse> instance logposeOps (défaut : ${DEFAULT_API})
  whoami    Personne, niveau et instance du jeton utilisé       [--json]
  logout    Oublier le jeton enregistré sur ce poste (il reste valable : révoquez-le dans la console)
  link      Relier ce dossier à un projet (identifiant ou nom) et un environnement : lpo link <projet> [--environment dev|prod]
              sans projet : liste les projets accessibles
  unlink    Défaire la liaison de ce dossier
  status    Projet relié à ce dossier : état, services et adresses   [--json]
  logs      Journaux du projet relié (dernière heure par défaut)
              -f, --follow    suivre en direct (Ctrl+C pour arrêter)
              --service <nom> un seul service ; --since 15m|2h|1d|<date ISO> ; --limit <1-1000> ; --json
  vars      Variables du projet relié ; les valeurs secrètes ne sont jamais affichées   [--service <nom>] [--json]
  vars set NOM=valeur   Ajouter ou modifier une variable (partagée, ou --service <nom>)
              --secret        valeur gardée au coffre ; avec « vars set NOM --secret », elle est lue sur l'entrée standard
  vars unset NOM        Supprimer une variable (partagée, ou --service <nom>)
  redeploy  Reconstruire et redéployer un service, puis suivre l'opération   [--service <nom>] [--detach]
  restart   Redémarrer un service sans changer de version                      [--service <nom>] [--detach]
  rollback  Revenir à l'image précédente d'un service (PR d'infra) : --service <nom> --reason "<motif>"
  domain    Domaines du projet relié, par service : adresse technique et domaines publics   [--service <nom>] [--json]
  domain add <hôte>     Ajouter un domaine personnalisé à un service   [--service <nom>] [--reason "<motif>"]
              l'enregistrement CNAME se crée ensuite chez le registraire, vers l'adresse technique du service
  journal   Dernières actions du journal (la plus récente en bas)   [--project <id>] [--since …] [--until …] [--failed] [--limit <1-100>] [--json]
  journal export        Fichier du journal (niveau administration) : --format csv|ndjson, -o <fichier> (sinon la sortie standard)
  run       Lancer une commande locale avec les variables du service, secrets compris : lpo run [--service <nom>] -- <commande> [args…]
              jeton de niveau administration ; chaque lecture est journalisée ; rien n'est écrit sur le disque
  up        Envoyer ce dossier, le construire puis le déployer : lpo up [--service <nom>] [--json] [--detach]   (lpo help up)
  (logs, status, vars, domain, run et up : --project <id> [--environment dev|prod] visent un projet sans liaison)

Variables : LPO_TOKEN (jeton, prioritaire, pour la CI), LPO_API (instance), LPO_CONFIG_DIR (dossier de configuration).
Options générales : --help, --version`;

/** Aide détaillée d'une commande : lpo help <commande>, ou lpo <commande> --help. */
const COMMAND_HELP = {
  up: `Usage : lpo up [--project <id>] [--service <nom>] [--json] [--detach]

Empaquette le dossier courant (archive tar.gz), l'envoie à logposeOps, affiche le journal de la construction en direct,
puis l'état du déploiement. Niveau exploitation.

  --project <id>    projet visé (sinon la liaison du dossier : lpo link)
  --service <nom>   service à construire (sinon le seul service du projet)
  --json            une seule sortie JSON à la fin (construction et déploiement), sans le journal
  --detach          rendre la main dès l'envoi accepté, sans suivre la construction ni le déploiement

Ce qui n'est jamais envoyé : .git/, node_modules/, .env et .env.* (sauf .env.example), ce qu'écartent .gitignore et
.lpoignore à la racine du dossier, les liens symboliques qui sortent du dossier, les fichiers spéciaux.
Plafonds : 50 Mo compressés, 500 Mo décompressés, 50 000 entrées.
Ctrl+C arrête le suivi ; la construction continue sur le serveur.
Jeton : LPO_TOKEN (prioritaire sur la configuration locale, pour la CI) ; instance : --api, LPO_API ou la configuration.
Code de sortie : 0 si l'image est construite et son déploiement demandé ou fait (ou, avec --detach, l'envoi accepté), 1 sinon.`,
};

class CliError extends Error { constructor(message, code = EXIT.error) { super(message); this.code = code; } }

/** Dossier de configuration : LPO_CONFIG_DIR, sinon $XDG_CONFIG_HOME/lpo, sinon ~/.config/lpo. */
export function configDir(env) {
  return env.LPO_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'lpo');
}

export async function readConfig(env) {
  const file = join(configDir(env), 'config.json');
  let text;
  try { text = await readFile(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { file, config: {} }; throw e; }
  // Un fichier lisible par d'autres est refusé plutôt que d'exposer un jeton (même règle que ssh).
  if (process.platform !== 'win32' && ((await stat(file)).mode & 0o077))
    throw new CliError(`${file} est lisible par d'autres comptes : chmod 600 ${file}`, EXIT.auth);
  try { return { file, config: JSON.parse(text) }; } catch { throw new CliError(`${file} illisible : supprimez-le puis relancez lpo login.`); }
}

async function writeConfig(env, config) {
  const dir = configDir(env), file = join(dir, 'config.json');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await chmod(file, 0o600);
  return file;
}

/** Adresse d'API : https seulement, sauf localhost pour essayer une instance locale. */
export function normalizeApi(raw) {
  let url;
  try { url = new URL(raw); } catch { throw new CliError(`Adresse d'instance invalide : ${raw}`, EXIT.usage); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw new CliError('Adresse https attendue (http seulement pour localhost).', EXIT.usage);
  if (url.username || url.password || url.search || url.hash) throw new CliError("L'adresse ne porte ni identifiant, ni paramètre.", EXIT.usage);
  return url.origin;
}

/** Appel de l'API avec le jeton ; les erreurs gardent le message de l'API (en français) et son code stable. */
export async function call(fetchImpl, api, token, method, path, body, headers = {}) {
  let res;
  try {
    res = await fetchImpl(`${api}${path}`, {
      method,
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}`, 'User-Agent': `lpo/${VERSION}`, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch { throw new CliError(`Instance injoignable : ${api}`); }
  let data;
  try { data = res.status === 204 ? null : await res.json(); } catch { data = undefined; }
  if (!res.ok) {
    const code = data?.error ?? `http_${res.status}`;
    const message = data?.message ?? `Réponse ${res.status}.`;
    throw new CliError(`${message} (${code}${data?.requestId ? `, requête ${data.requestId}` : ''})`, res.status === 401 ? EXIT.auth : EXIT.error);
  }
  return data;
}

/** Fichier rendu par l'API (export du journal) : le texte tel quel ; une erreur garde le message et le code de l'API. */
async function download(fetchImpl, api, token, path) {
  let res;
  try {
    res = await fetchImpl(`${api}${path}`, { method: 'GET', headers: { Authorization: `Bearer ${token}`, 'User-Agent': `lpo/${VERSION}` } });
  } catch { throw new CliError(`Instance injoignable : ${api}`); }
  // Octets tels quels : res.text() retirerait le BOM que les tableurs attendent dans un CSV.
  if (res.ok) return Buffer.from(await res.arrayBuffer());
  let data;
  try { data = await res.json(); } catch { data = undefined; }
  throw new CliError(`${data?.message ?? `Réponse ${res.status}.`} (${data?.error ?? `http_${res.status}`}${data?.requestId ? `, requête ${data.requestId}` : ''})`, res.status === 401 ? EXIT.auth : EXIT.error);
}

function parse(argv) {
  const args = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    // Tout ce qui suit « -- » est la commande de lpo run, transmise telle quelle.
    if (a === '--') { flags.command = argv.slice(i + 1); break; }
    if (a === '-f') { flags.follow = true; continue; }
    if (a === '-o') { if (argv[i + 1] === undefined) throw new CliError('-o attend un nom de fichier.', EXIT.usage); flags.output = argv[++i]; continue; }
    if (!a.startsWith('--')) { args.push(a); continue; }
    const [name, inline] = a.slice(2).split(/=(.*)/s);
    if (['json', 'help', 'version', 'token-stdin', 'no-browser', 'follow', 'secret', 'detach', 'failed'].includes(name)) flags[name] = true;
    else if (['token', 'api', 'environment', 'project', 'service', 'since', 'until', 'limit', 'reason', 'format', 'output'].includes(name)) {
      const v = inline ?? argv[++i];
      if (v === undefined) throw new CliError(`--${name} attend une valeur.`, EXIT.usage);
      flags[name] = v;
    } else throw new CliError(`Option inconnue : --${name}. Voir lpo --help.`, EXIT.usage);
  }
  return { args, flags };
}

async function readStdin(stdin) {
  let text = '';
  for await (const chunk of stdin) text += chunk;
  return text.trim();
}

/** Jeton et instance en usage : LPO_TOKEN et LPO_API passent avant la configuration enregistrée. */
async function credentials(env, flags, linkedApi) {
  const { config } = await readConfig(env);
  const api = normalizeApi(linkedApi || flags.api || env.LPO_API || config.api || DEFAULT_API);
  const token = env.LPO_TOKEN || (config.api === api ? config.token : undefined);
  if (!token) throw new CliError(`Aucun jeton pour ${api}. Lancez lpo login, ou définissez LPO_TOKEN.`, EXIT.auth);
  if (!TOKEN.test(token)) throw new CliError('Jeton mal formé : il commence par lpo_ suivi de 43 caractères.', EXIT.auth);
  return { api, token, fromEnv: Boolean(env.LPO_TOKEN) };
}

/** Appel public du flux appareil (sans jeton) ; rend le corps, ou l'erreur stable de l'API (`authorization_pending`…). */
async function devicePost(fetchImpl, api, path, body) {
  let res;
  try {
    res = await fetchImpl(`${api}${path}`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': `lpo/${VERSION}` },
      body: JSON.stringify(body),
    });
  } catch { throw new CliError(`Instance injoignable : ${api}`); }
  let data;
  try { data = await res.json(); } catch { data = undefined; }
  if (res.ok) return { data };
  return { error: data?.error ?? `http_${res.status}`, message: data?.message ?? `Réponse ${res.status}.`, status: res.status };
}

/** Ouvre une adresse dans le navigateur du poste ; un échec est silencieux (l'adresse est déjà affichée). */
export function openBrowser(url) {
  const command = browserCommand(url);
  if (!command) return;
  try { spawn(command[0], command[1], { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { /* adresse affichée */ }
}

/** Commande d'ouverture : http(s) seulement, et jamais par un interpréteur (sous Windows, `cmd` lirait `&` et `|`). */
export function browserCommand(url, platform = process.platform) {
  let parsed;
  try { parsed = new URL(url); } catch { return undefined; }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
  const href = parsed.href;
  return platform === 'darwin' ? ['open', [href]]
    : platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', href]] : ['xdg-open', [href]];
}

/** Texte venu du serveur ou d'une application : sans caractère de contrôle (séquences du terminal) ; tabulation et saut de ligne gardés. */
export const safeText = (s) => String(s).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');

/** Nom du poste montré dans la console (« CLI <poste> ») ; l'API le nettoie de toute façon. */
const clientName = () => (hostname().replace(/[^\p{L}\p{N} ._()@-]/gu, '').slice(0, 60) || 'lpo');

/**
 * Flux appareil (RFC 8628) : demande un code, l'affiche, ouvre la console, interroge au rythme demandé par l'instance
 * jusqu'à l'approbation, au refus ou à l'expiration. Rend le jeton, jamais affiché.
 */
async function deviceLogin({ api, flags, env, out, fetchImpl, sleep, open }) {
  const started = await devicePost(fetchImpl, api, '/api/auth/device', { clientName: clientName() });
  if (started.error) throw new CliError(`${started.message} (${started.error})`, started.status === 503 ? EXIT.error : EXIT.auth);
  const { deviceCode, userCode, verificationUri, verificationUriComplete, expiresIn, interval } = started.data;
  // L'adresse à ouvrir doit être celle de l'instance visée : jamais un site désigné par une réponse inattendue.
  let target;
  try { target = new URL(verificationUriComplete); } catch { target = undefined; }
  const sameInstance = target && target.origin === api;
  out(`Code de connexion : ${userCode}\nApprouvez-le dans la console : ${sameInstance ? verificationUriComplete : `${api}/#device`}`);
  if (!sameInstance) out(`(L'instance annonce une autre adresse, ${verificationUri} : elle n'est pas ouverte.)`);
  if (sameInstance && !flags['no-browser'] && !env.CI && !env.SSH_CONNECTION) open(verificationUriComplete);
  out('En attente de l\'approbation… (Ctrl+C pour annuler)');
  let wait = Math.max(1, Number(interval) || 5) * 1000;
  const deadline = Date.now() + Math.max(1, Number(expiresIn) || 600) * 1000;
  for (;;) {
    await sleep(wait);
    const r = await devicePost(fetchImpl, api, '/api/auth/device/token', { deviceCode });
    if (r.data?.token) return r.data.token;
    if (r.error === 'authorization_pending') { if (Date.now() < deadline) continue; }
    else if (r.error === 'slow_down') { wait += 5000; continue; }
    else if (r.error === 'access_denied') throw new CliError('Connexion refusée dans la console.', EXIT.auth);
    else if (r.error !== 'expired_token') throw new CliError(`${r.message} (${r.error})`, r.status === 429 ? EXIT.error : EXIT.auth);
    throw new CliError('Code expiré : relancez lpo login.', EXIT.auth);
  }
}


/**
 * Liaison d'un dossier : gardée dans la configuration de la personne, jamais dans
 * le dépôt (aucun fichier à ignorer, rien de commité par erreur). Un sous-dossier hérite de la liaison de son parent.
 */
export function linkOf(config, cwd) {
  const links = config.links ?? {};
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (links[dir]) return { dir, ...links[dir] };
    if (dirname(dir) === dir) return undefined;
  }
}

const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const replicasText = (r) => (r ? `${r.ready}/${r.desired} prêt${r.desired > 1 ? 's' : ''}` : 'inconnu');
const stateText = (deployed) => (deployed === true ? 'Déployé' : deployed === false ? 'Pas encore déployé' : 'Inconnu (cluster injoignable)');

/** Environnement demandé, sinon celui de l'instance elle-même ; refusé s'il n'existe pas sur cette instance. */
async function environmentFor(fetchImpl, api, token, wanted) {
  const { items } = await call(fetchImpl, api, token, 'GET', '/api/v1/environments');
  const env = wanted ? items.find((e) => e.name === wanted) : (items.find((e) => e.access === 'local') ?? items[0]);
  if (!env) throw new CliError(`Environnement inconnu sur ${api} : ${wanted}. Possibles : ${items.map((e) => e.name).join(', ')}.`, EXIT.usage);
  return env;
}

/** Projet visé : --project (avec --environment), sinon la liaison du dossier. */
async function targetOf(env, flags, cwd, fetchImpl) {
  if (flags.project) {
    if (!PROJECT_ID.test(flags.project)) throw new CliError(`Identifiant de projet invalide : ${flags.project}.`, EXIT.usage);
    const { api, token } = await credentials(env, flags);
    const environment = (await environmentFor(fetchImpl, api, token, flags.environment)).name;
    return { api, token, projectId: flags.project, environment };
  }
  const { config } = await readConfig(env);
  const link = linkOf(config, cwd);
  if (!link) throw new CliError('Aucun projet relié à ce dossier : lpo link <projet>, ou --project <id>.', EXIT.usage);
  const { api, token } = await credentials(env, flags, link.api);
  // L'environnement d'une liaison est vérifié à la liaison ; celui de la ligne de commande l'est ici.
  const environment = flags.environment ? (await environmentFor(fetchImpl, api, token, flags.environment)).name : link.environment;
  return { api, token, projectId: link.projectId, environment };
}

const ENV_LABEL = { dev: 'Développement', prod: 'Production' };
const envLabel = (name) => ENV_LABEL[name] ?? name;
/** Chemin d'API avec l'environnement visé, toujours explicite : sans lui, l'instance agit sur le sien. */
const inEnv = (t, path) => `${path}${path.includes('?') ? '&' : '?'}environment=${encodeURIComponent(t.environment)}`;
/** Garde-fou : une réponse qui nomme un autre environnement que celui demandé est une erreur, jamais un succès. */
function sameEnv(t, data) {
  const got = typeof data?.environment === 'string' ? data.environment : undefined;
  if (got && got !== t.environment)
    throw new CliError(`L'instance a répondu pour ${envLabel(got)} au lieu de ${envLabel(t.environment)} : vérifiez ${envLabel(got)} dans la console.`);
  return data;
}
/** Commandes dont l'API ne sait viser qu'un environnement : refus net pour un autre, jamais de repli silencieux. */
function onlyIn(t, name, what) {
  if (t.environment !== name)
    throw new CliError(`${what} : seulement pour ${envLabel(name)} sur ${t.api}, pas pour ${envLabel(t.environment)} ; rien n'a été fait. Visez-le avec --environment ${name}, ou passez par la console.`, EXIT.usage);
}

const SERVICE = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** --since : durée relative (15m, 2h, 1d) ou date ISO 8601 avec fuseau ; Loki garde 7 jours. */
export function sinceOf(raw, now = Date.now(), flag = '--since') {
  const rel = /^(\d{1,4})([mhd])$/.exec(raw);
  if (rel) return new Date(now - Number(rel[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[rel[2]]).toISOString();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.test(raw) && Number.isFinite(Date.parse(raw))) return raw;
  throw new CliError(`${flag} : 15m, 2h, 1d ou une date ISO 8601 avec fuseau, pas ${raw}.`, EXIT.usage);
}
const logLine = (e) => `${safeText(e.timestamp.replace('T', ' ').slice(0, 19))}  ${safeText(e.component)}  ${safeText(e.level.toUpperCase().padEnd(5))}  ${safeText(e.message)}`;
const entryKey = (e) => `${e.timestamp}|${e.pod}|${e.container}|${e.message}`;

/** Écriture : une clé d'idempotence par commande ; rejouée telle quelle, l'API ne refait rien deux fois. */
const write = (fetchImpl, t, method, path, body) => call(fetchImpl, t.api, t.token, method, path, body, { 'Idempotency-Key': randomUUID() });
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** Même règle que l'API (`public_address`) : nom d'hôte en minuscules, au moins un point. */
const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const RESULT_MARK = { succeeded: 'ok', accepted: 'reçue', failed: 'échec' };
const ADDRESS_STATE = { active: 'actif', decided: 'en préparation', proposed: 'proposé' };

/** Service visé : --service, sinon le seul service du projet ; plusieurs services : à préciser. */
async function serviceOf(fetchImpl, t, flags) {
  if (flags.service) {
    if (!SERVICE.test(flags.service)) throw new CliError(`Nom de service invalide : ${flags.service}.`, EXIT.usage);
    return flags.service;
  }
  const p = await call(fetchImpl, t.api, t.token, 'GET', `/api/v1/projects/${t.projectId}?environment=${encodeURIComponent(t.environment)}`);
  if (p.services.length === 1) return p.services[0].name;
  throw new CliError(`Précisez le service avec --service : ${p.services.map((s) => s.name).join(', ') || 'aucun service'}.`, EXIT.usage);
}

const OPERATION_TIMEOUT_MS = 15 * 60_000;
/** Suit une opération acceptée (202) jusqu'à son terme ; échec : code 1 avec la raison donnée par l'API. */
async function follow(fetchImpl, t, op, { out, sleep }) {
  const deadline = Date.now() + OPERATION_TIMEOUT_MS;
  let last = op.status;
  for (;;) {
    if (op.status === 'succeeded') return out('Terminé.');
    if (op.status === 'failed') throw new CliError(`Opération en échec : ${op.error ?? 'raison inconnue'} (opération ${op.id}).`);
    if (Date.now() > deadline) throw new CliError(`Toujours en cours après 15 minutes ; suivez-la dans la console (opération ${op.id}).`);
    await sleep(2000);
    op = await call(fetchImpl, t.api, t.token, 'GET', `/api/v1/operations/${op.id}`);
    if (op.status !== last && op.status === 'running') out('En cours…');
    last = op.status;
  }
}

const COMMANDS = {
  async login({ flags, env, out, stdin, fetchImpl, sleep, open }) {
    if (flags['token-stdin'] && flags.token) throw new CliError('--token ou --token-stdin, pas les deux.', EXIT.usage);
    const { config } = await readConfig(env);
    const api = normalizeApi(flags.api || env.LPO_API || config.api || DEFAULT_API);
    const byBrowser = !flags['token-stdin'] && flags.token === undefined;
    const token = byBrowser ? await deviceLogin({ api, flags, env, out, fetchImpl, sleep, open })
      : flags['token-stdin'] ? await readStdin(stdin) : flags.token;
    if (!token) throw new CliError('Aucun jeton lu sur l\'entrée standard.', EXIT.usage);
    if (!TOKEN.test(token)) throw new CliError('Jeton mal formé : il commence par lpo_ suivi de 43 caractères.', EXIT.usage);
    // Vérifié avant d'être enregistré : un jeton refusé n'est jamais écrit sur le disque.
    const session = await call(fetchImpl, api, token, 'GET', '/api/v1/session');
    const file = await writeConfig(env, { ...config, api, token });
    out(`Connecté à ${api} : ${session.person.displayName} (${LEVELS[session.level] || session.level}).\nJeton enregistré dans ${file}.`);
  },

  async whoami({ flags, env, out, fetchImpl }) {
    const { api, token, fromEnv } = await credentials(env, flags);
    const s = await call(fetchImpl, api, token, 'GET', '/api/v1/session');
    if (flags.json) return out(JSON.stringify({ api, person: s.person, level: s.level, tokenSource: fromEnv ? 'env' : 'config' }));
    out(`${s.person.displayName}${s.person.email ? ` <${s.person.email}>` : ''}\nNiveau : ${LEVELS[s.level] || s.level}\nInstance : ${api}\nJeton : ${token.slice(0, 12)}… (${fromEnv ? 'LPO_TOKEN' : 'configuration locale'})`);
  },

  async logout({ env, out }) {
    const { file, config } = await readConfig(env);
    if (!config.token) return out('Aucun jeton enregistré sur ce poste.');
    // Les dossiers reliés (lpo link) restent : seul le jeton est oublié.
    const { token: _forgotten, api: _api, ...rest } = config;
    if (rest.links && Object.keys(rest.links).length) await writeConfig(env, rest); else await rm(file, { force: true });
    out(`Jeton oublié sur ce poste (${file}). Il reste valable : révoquez-le dans Réglages › Jetons s'il a pu fuir.`);
  },

  async link({ args, flags, env, out, fetchImpl, cwd }) {
    const [projectId] = args;
    const { api, token } = await credentials(env, flags);
    const environment = await environmentFor(fetchImpl, api, token, flags.environment);
    // L'API rend 50 projets au plus par page : toutes les pages sont lues.
    const allProjects = async () => {
      const items = [];
      for (let page = 1; ; page++) {
        const list = await call(fetchImpl, api, token, 'GET', `/api/v1/projects?pageSize=50&page=${page}`);
        items.push(...list.items);
        if (!list.items.length || items.length >= list.page.total) break;
      }
      return items;
    };
    if (!projectId) {
      const items = await allProjects();
      out(items.length ? `Projets accessibles sur ${api} :\n${items.map((p) => `  ${p.id.padEnd(24)} ${p.name}`).join('\n')}` : `Aucun projet accessible sur ${api}.`);
      throw new CliError('Précisez le projet : lpo link <projet>.', EXIT.usage);
    }
    if (/[/\\]|\.\./.test(projectId) || projectId.length > 120) throw new CliError(`Identifiant de projet invalide : ${projectId}.`, EXIT.usage);
    const missing = () => new CliError(`Projet ${projectId} introuvable, ou hors de la portée de ce jeton.`, EXIT.error);
    const fetchProject = async (id) => {
      try {
        return await call(fetchImpl, api, token, 'GET', `/api/v1/projects/${id}?environment=${encodeURIComponent(environment.name)}`);
      } catch (e) {
        if (e instanceof CliError && /\((not_found|token_scope)/.test(e.message)) return undefined;
        throw e;
      }
    };
    // Identifiant exact d'abord ; sinon le nom affiché par « lpo link » (« Atlas fictif », ou un de ses mots : « atlas »),
    // sans casse ni accents. Plusieurs projets possibles : la liste, sans choisir à la place de la personne.
    let project = PROJECT_ID.test(projectId) ? await fetchProject(projectId) : undefined;
    if (!project) {
      const norm = (x) => String(x).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
      const q = norm(projectId);
      const items = await allProjects();
      const exact = items.filter((p) => norm(p.id) === q || norm(p.name) === q);
      const words = items.filter((p) => norm(p.name).split(/[\s-]+/).includes(q) || norm(p.id).split('-').includes(q));
      const found = exact.length ? exact : words;
      if (found.length > 1) throw new CliError(`Plusieurs projets correspondent à ${projectId} : ${found.map((p) => `${p.id} (${p.name})`).join(', ')}. Précisez l'identifiant.`, EXIT.usage);
      if (!found.length) throw missing();
      project = await fetchProject(found[0].id);
      if (!project) throw missing();
    }
    const { config } = await readConfig(env);
    const dir = resolve(cwd);
    await writeConfig(env, { ...config, links: { ...(config.links ?? {}), [dir]: { api, projectId: project.id, environment: environment.name } } });
    out(`Dossier ${dir} relié à ${project.name} (${project.id}), environnement ${environment.name}, sur ${api}.`);
  },

  async unlink({ env, out, cwd }) {
    const { config } = await readConfig(env);
    const link = linkOf(config, cwd);
    if (!link) return out('Ce dossier n\'est relié à aucun projet.');
    const { [link.dir]: _removed, ...links } = config.links;
    await writeConfig(env, { ...config, links });
    out(`Liaison de ${link.dir} à ${link.projectId} défaite.`);
  },

  async logs({ flags, env, out, fetchImpl, cwd, sleep, signal }) {
    if (flags.service && !SERVICE.test(flags.service)) throw new CliError(`Nom de service invalide : ${flags.service}.`, EXIT.usage);
    if (flags.limit !== undefined && !(/^\d{1,4}$/.test(flags.limit) && +flags.limit >= 1 && +flags.limit <= 1000)) throw new CliError('--limit : entier de 1 à 1000.', EXIT.usage);
    const t = await targetOf(env, flags, cwd, fetchImpl);
    onlyIn(t, (await environmentFor(fetchImpl, t.api, t.token)).name, 'Journaux');
    const read = (since) => {
      const q = new URLSearchParams();
      if (flags.service) q.set('component', flags.service);
      if (since) q.set('since', since);
      if (flags.limit) q.set('limit', flags.limit);
      const query = q.toString();
      return call(fetchImpl, t.api, t.token, 'GET', `/api/v1/projects/${t.projectId}/logs${query ? `?${query}` : ''}`);
    };
    const print = (items) => items.forEach((e) => out(flags.json ? JSON.stringify(e) : logLine(e)));
    let page = await read(flags.since ? sinceOf(flags.since) : undefined);
    if (!page.available) throw new CliError('Journaux à connecter : Loki n\'est pas branché sur cette instance.');
    print(page.items);
    if (!flags.follow) return;
    signal ??= interrupted();
    // Suivi : l'API ne pousse rien, la CLI relit toutes les 2 s depuis la dernière ligne vue, sans la répéter.
    let last = page.items.at(-1)?.timestamp ?? page.range.until;
    let seen = new Set(page.items.filter((e) => e.timestamp === last).map(entryKey));
    while (!signal.aborted) {
      await sleep(2000);
      if (signal.aborted) break;
      page = await read(last);
      const fresh = page.items.filter((e) => !seen.has(entryKey(e)));
      print(fresh);
      if (fresh.length) {
        const newest = fresh.at(-1).timestamp;
        if (newest !== last) { last = newest; seen = new Set(); }
        fresh.filter((e) => e.timestamp === last).forEach((e) => seen.add(entryKey(e)));
      }
    }
  },

  async vars({ args, flags, env, out, fetchImpl, cwd, stdin }) {
    if (flags.service && !SERVICE.test(flags.service)) throw new CliError(`Nom de service invalide : ${flags.service}.`, EXIT.usage);
    const [sub, assignment] = args;
    if (sub === 'set' || sub === 'unset') {
      if (!assignment) throw new CliError(`Usage : lpo vars ${sub === 'set' ? 'set NOM=valeur' : 'unset NOM'} [--service <nom>].`, EXIT.usage);
      const eq = assignment.indexOf('=');
      const name = sub === 'set' && eq > 0 ? assignment.slice(0, eq) : assignment;
      if (!VARIABLE.test(name)) throw new CliError(`Nom de variable invalide : ${name} (lettres, chiffres et _, sans commencer par un chiffre).`, EXIT.usage);
      const t = await targetOf(env, flags, cwd, fetchImpl);
      const scope = flags.service ?? null, where = `${scope ? `service ${scope}` : 'variables partagées'}, ${envLabel(t.environment)}`;
      if (sub === 'unset') {
        sameEnv(t, await write(fetchImpl, t, 'DELETE', inEnv(t, `/api/v1/projects/${t.projectId}/variables/${name}`), { serviceName: scope }));
        return out(`Variable ${name} supprimée (${t.projectId}, ${where}).`);
      }
      let value;
      if (eq > 0) value = assignment.slice(eq + 1);
      else if (flags.secret) value = await readStdin(stdin);
      else throw new CliError('Usage : lpo vars set NOM=valeur, ou lpo vars set NOM --secret avec la valeur sur l\'entrée standard.', EXIT.usage);
      if (!value) throw new CliError('Valeur vide.', EXIT.usage);
      sameEnv(t, await write(fetchImpl, t, 'PUT', inEnv(t, `/api/v1/projects/${t.projectId}/variables/${name}`), { serviceName: scope, value, sensitive: Boolean(flags.secret) }));
      // La valeur n'est jamais répétée en sortie, secrète ou non : elle peut finir dans un journal de CI.
      return out(`Variable ${name} enregistrée (${t.projectId}, ${where}${flags.secret ? ', secrète' : ''}). Redéployez pour l'appliquer.`);
    }
    if (sub) throw new CliError(`Sous-commande inconnue : vars ${sub}. Voir lpo --help.`, EXIT.usage);
    const t = await targetOf(env, flags, cwd, fetchImpl);
    const v = sameEnv(t, await call(fetchImpl, t.api, t.token, 'GET', inEnv(t, `/api/v1/projects/${t.projectId}/variables`)));
    if (!v.available) throw new CliError(`Variables de ${envLabel(t.environment)} non lisibles sur cette instance${v.message ? ` : ${v.message}` : '.'}`);
    const services = flags.service ? v.services.filter((s) => s.serviceName === flags.service) : v.services;
    if (flags.service && !services.length) throw new CliError(`Service inconnu dans ${t.projectId} : ${flags.service}.`);
    // Une valeur secrète n'est jamais rendue par l'API ; la CLI le dit au lieu d'afficher un vide.
    if (flags.json) return out(JSON.stringify({ projectId: v.projectId, environment: t.environment, shared: v.shared, services }));
    const block = (title, group) => {
      const vars = group?.variables ?? [];
      const width = Math.max(4, ...vars.map((x) => x.name.length));
      return [title, ...(vars.length ? vars.map((x) => `  ${x.name.padEnd(width)}  ${x.sensitive ? '(secret, gardé au coffre)' : x.value}`) : ['  (aucune)'])].join('\n');
    };
    out([block('Variables partagées', v.shared), ...services.map((s) => block(s.serviceName, s))].join('\n\n'));
  },

  async redeploy(ctx) { return serviceOperation(ctx, 'redeploy', 'Redéploiement'); },
  async restart(ctx) { return serviceOperation(ctx, 'restart', 'Redémarrage'); },
  async up(ctx) { return upCommand(ctx); },

  async rollback({ flags, env, out, fetchImpl, cwd }) {
    if (!flags.service) throw new CliError('Précisez le service : lpo rollback --service <nom> --reason "<motif>".', EXIT.usage);
    if (!SERVICE.test(flags.service)) throw new CliError(`Nom de service invalide : ${flags.service}.`, EXIT.usage);
    const reason = (flags.reason ?? '').trim();
    if (reason.length < 3 || reason.length > 500) throw new CliError('--reason : motif de 3 à 500 caractères, inscrit au journal et dans la PR.', EXIT.usage);
    const t = await targetOf(env, flags, cwd, fetchImpl);
    // L'API n'ouvre de retour arrière que sur le développement ; la production passe par la console.
    onlyIn(t, 'dev', 'Retour arrière');
    const d = await call(fetchImpl, t.api, t.token, 'GET', `/api/v1/projects/${t.projectId}/deployments`);
    const svc = d.services.find((s) => s.serviceName === flags.service);
    if (!svc) throw new CliError(`Service inconnu dans ${t.projectId} : ${flags.service}.`);
    if (!svc.previousDigest || !svc.currentDigest) throw new CliError('Pas d\'image précédente : ce service n\'a pas encore été livré deux fois.');
    const change = await write(fetchImpl, t, 'POST', `/api/v1/projects/${t.projectId}/services/${flags.service}/rollback`, { expectedCurrentDigest: svc.currentDigest, reason });
    out(`Retour arrière de ${t.projectId}/${flags.service} vers ${svc.previousDigest.slice(0, 19)}… demandé (${envLabel(t.environment)}).`);
    out(change.pullRequest?.url ? `PR d'infra : ${change.pullRequest.url}` : `PR d'infra en préparation (changement ${change.id}) ; elle apparaît dans la console.`);
  },

  /**
   * lpo domain : domaines publics du projet relié, par service ; `domain add` en ajoute un
   * par la même route que la console (changement `public_address`). L'enregistrement DNS reste à créer chez le registraire.
   */
  async domain({ args, flags, env, out, fetchImpl, cwd }) {
    const [sub, host, extra] = args;
    if (sub && sub !== 'add') throw new CliError(`Sous-commande inconnue : domain ${sub}. Voir lpo --help.`, EXIT.usage);
    if (sub === 'add') {
      if (!host || extra) throw new CliError('Usage : lpo domain add <hôte> [--service <nom>] [--reason "<motif>"].', EXIT.usage);
      const hostname = host.toLowerCase().replace(/\.$/, '');
      if (!HOSTNAME.test(hostname)) throw new CliError(`Nom d'hôte invalide : ${host} (par exemple app.exemple.com).`, EXIT.usage);
      const reason = (flags.reason ?? `Domaine ${hostname} ajouté depuis lpo`).trim();
      if (reason.length < 3 || reason.length > 500) throw new CliError('--reason : motif de 3 à 500 caractères.', EXIT.usage);
      const t = await targetOf(env, flags, cwd, fetchImpl);
      const service = await serviceOf(fetchImpl, t, flags);
      const p = await call(fetchImpl, t.api, t.token, 'GET', `/api/v1/projects/${t.projectId}?environment=${encodeURIComponent(t.environment)}`);
      const svc = p.services.find((s) => s.name === service);
      if (!svc) throw new CliError(`Service inconnu dans ${t.projectId} : ${service}.`);
      if ((svc.publicAddresses ?? []).some((a) => a.hostname === hostname) || svc.technicalAddress === hostname)
        throw new CliError(`${hostname} est déjà une adresse de ${t.projectId}/${service}.`);
      const change = await write(fetchImpl, t, 'POST', inEnv(t, '/api/v1/config-changes'),
        { target: { type: 'project', projectId: t.projectId, serviceName: service }, kind: 'public_address', value: hostname, reason });
      out(`Domaine ${hostname} demandé pour ${t.projectId}/${service} (${envLabel(t.environment)}).`);
      // Un client ne reçoit pas de PR : la modification suit son cours dans la console.
      out(change.pullRequest?.url ? `PR d'infra : ${change.pullRequest.url}` : `Modification enregistrée (${change.id}) ; son état se suit dans la console.`);
      return out(`Créez ensuite chez votre registraire un enregistrement CNAME de ${hostname} vers ${svc.technicalAddress ?? "l'adresse technique du service"}.`);
    }
    if (host) throw new CliError('Usage : lpo domain [--service <nom>] [--json], ou lpo domain add <hôte>.', EXIT.usage);
    if (flags.service && !SERVICE.test(flags.service)) throw new CliError(`Nom de service invalide : ${flags.service}.`, EXIT.usage);
    const t = await targetOf(env, flags, cwd, fetchImpl);
    const p = await call(fetchImpl, t.api, t.token, 'GET', `/api/v1/projects/${t.projectId}?environment=${encodeURIComponent(t.environment)}`);
    const services = (flags.service ? p.services.filter((s) => s.name === flags.service) : p.services)
      .map((s) => ({ name: s.name, technicalAddress: s.technicalAddress ?? null, publicAddresses: s.publicAddresses ?? [] }));
    if (flags.service && !services.length) throw new CliError(`Service inconnu dans ${t.projectId} : ${flags.service}.`);
    if (flags.json) return out(JSON.stringify({ projectId: p.id, environment: t.environment, services }));
    // Sans adresse technique ni domaine, le service n'est joignable que dans le projet.
    out(services.map((s) => [s.name,
      ...(s.technicalAddress ? [`  ${s.technicalAddress.padEnd(40)}  adresse technique`] : []),
      ...s.publicAddresses.map((a) => `  ${a.hostname.padEnd(40)}  ${ADDRESS_STATE[a.status] ?? a.status}`),
      ...(!s.technicalAddress && !s.publicAddresses.length ? ['  (service interne, sans adresse publique)'] : [])].join('\n')).join('\n\n') || 'Aucun service.');
  },

  /**
   * lpo journal : les dernières actions inscrites au journal de logposeOps, filtrées par projet, période ou
   * échec ; `lpo journal export` rend le fichier CSV ou NDJSON de l'API (niveau administration, export journalisé).
   */
  async journal({ args, flags, env, out, fetchImpl, stdout }) {
    const [sub, extra] = args;
    if ((sub && sub !== 'export') || extra) throw new CliError('Usage : lpo journal [export] [--project <id>] [--since …] [--until …] [--failed].', EXIT.usage);
    if (flags.project && !PROJECT_ID.test(flags.project)) throw new CliError(`Identifiant de projet invalide : ${flags.project}.`, EXIT.usage);
    const q = new URLSearchParams();
    if (flags.project) q.set('projectId', flags.project);
    if (flags.failed) q.set('result', 'failed');
    if (flags.since) q.set('since', sinceOf(flags.since));
    if (flags.until) q.set('until', sinceOf(flags.until, Date.now(), '--until'));
    const { api, token } = await credentials(env, flags);
    if (sub === 'export') {
      const format = flags.format ?? 'csv';
      if (format !== 'csv' && format !== 'ndjson') throw new CliError('--format : csv ou ndjson.', EXIT.usage);
      if (flags.limit || flags.json) throw new CliError('lpo journal export : ni --limit ni --json (le fichier contient tout le journal gardé).', EXIT.usage);
      q.set('format', format);
      // Le BOM sert aux tableurs : retiré sur la sortie standard, gardé dans un fichier.
      const bytes = await download(fetchImpl, api, token, `/api/v1/journal/export?${q}`);
      const bom = bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
      if (!flags.output) return stdout.write(bom ? bytes.subarray(3) : bytes);
      await writeFile(resolve(flags.output), bytes);
      // Une entrée par ligne en NDJSON ; en CSV, une cellule peut tenir sur plusieurs lignes : on compte les fins CRLF.
      const text = bytes.toString('utf8');
      const lines = format === 'csv' ? text.split('\r\n').filter(Boolean).length - 1 : text.split('\n').filter(Boolean).length;
      return out(`${lines} entrée(s) exportée(s) dans ${resolve(flags.output)} (${format.toUpperCase()}) ; l'export est inscrit au journal.`);
    }
    if (flags.format || flags.output) throw new CliError('--format et -o vont avec lpo journal export.', EXIT.usage);
    if (flags.limit !== undefined && !(/^\d{1,3}$/.test(flags.limit) && +flags.limit >= 1 && +flags.limit <= 100)) throw new CliError('--limit : entier de 1 à 100.', EXIT.usage);
    q.set('limit', flags.limit ?? '50');
    const page = await call(fetchImpl, api, token, 'GET', `/api/v1/journal?${q}`);
    if (flags.json) return page.items.forEach((e) => out(JSON.stringify(e)));
    if (!page.items.length) return out('Aucune entrée ne correspond.');
    // Du plus ancien au plus récent, comme un terminal : la dernière action est en bas.
    out([...page.items].reverse().map((e) => `${e.occurredAt.replace('T', ' ').slice(0, 19)}  ${(RESULT_MARK[e.result] ?? '·').padEnd(6)}  ${e.actor.displayName}  ${e.action}${e.target?.projectId ? `  ${e.target.projectId}${e.target.serviceName ? `/${e.target.serviceName}` : ''}` : ''}\n    ${e.detail}`).join('\n'));
    if (page.nextCursor) out('(entrées plus anciennes : --since, --until ou lpo journal export)');
  },

  /**
   * lpo run : les variables du service (partagées, puis celles du service) s'ajoutent à
   * l'environnement local et l'emportent sur lui. Les valeurs restent en mémoire, passées à la commande seulement :
   * jamais écrites sur le disque, jamais affichées. Réservé aux jetons de niveau administration.
   */
  async run({ flags, env, err, fetchImpl, cwd, spawnImpl }) {
    const command = flags.command ?? [];
    if (!command.length) throw new CliError('Usage : lpo run [--service <nom>] -- <commande> [args…].', EXIT.usage);
    const t = await targetOf(env, flags, cwd, fetchImpl);
    const service = await serviceOf(fetchImpl, t, flags);
    let data;
    try {
      data = sameEnv(t, await call(fetchImpl, t.api, t.token, 'GET', inEnv(t, `/api/v1/projects/${t.projectId}/services/${service}/environment`)));
    } catch (e) {
      if (!(e instanceof CliError)) throw e;
      if (/\(token_required/.test(e.message)) throw new CliError('Les valeurs ne se lisent que par un jeton d\'API : lpo login, ou LPO_TOKEN.', EXIT.auth);
      if (/\((role_required)/.test(e.message)) throw new CliError(`lpo run demande un jeton de niveau administration (les secrets du service en sortent) : ${e.message}`, EXIT.auth);
      if (/\(variables_unavailable/.test(e.message)) throw new CliError('Variables pas encore lisibles sur cette instance : rien n\'a été lancé.');
      throw e;
    }
    const vars = Object.fromEntries(data.variables.filter((v) => typeof v.value === 'string').map((v) => [v.name, v.value]));
    const secrets = data.variables.filter((v) => v.sensitive).length;
    // Sur la sortie d'erreur, pour ne pas se mêler à celle de la commande ; des noms et un nombre, jamais une valeur.
    err(`${Object.keys(vars).length} variable(s) de ${t.projectId}/${service} (${t.environment}), dont ${secrets} secrète(s) ; lecture inscrite au journal.`);
    return runChild(command, { ...env, ...vars }, cwd, spawnImpl);
  },

  async status({ flags, env, out, fetchImpl, cwd }) {
    const link = await targetOf(env, flags, cwd, fetchImpl), { api, token } = link;
    const p = await call(fetchImpl, api, token, 'GET', `/api/v1/projects/${link.projectId}?environment=${encodeURIComponent(link.environment)}`);
    const services = p.services.map((s) => ({ name: s.name, replicas: s.replicas ?? null,
      addresses: (s.publicAddresses ?? []).filter((a) => a.status === 'active').map((a) => `https://${a.hostname}`) }));
    if (flags.json) return out(JSON.stringify({ api, projectId: p.id, name: p.name, environment: link.environment, deployed: p.deployed ?? null, services }));
    const width = Math.max(8, ...services.map((s) => s.name.length));
    out([`Projet : ${p.name} (${p.id})`, `Environnement : ${p.environment?.label ?? link.environment}`, `Instance : ${api}`,
      `État : ${stateText(p.deployed)}`, services.length ? 'Services :' : 'Aucun service.',
      ...services.map((s) => `  ${s.name.padEnd(width)}  ${replicasText(s.replicas).padEnd(12)}  ${s.addresses.join(' ')}`.trimEnd())].join('\n'));
  },
};

/** Signaux transmis à la commande lancée par lpo run ; lpo attend sa fin pour rendre son code. */
const FORWARDED = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };

/** Lance la commande avec l'environnement donné ; rend son code de sortie (128 + n si un signal l'a arrêtée). */
function runChild(command, env, cwd, spawnImpl) {
  return new Promise((done, reject) => {
    const child = spawnImpl(command[0], command.slice(1), { stdio: 'inherit', env, cwd });
    const forward = (sig) => { try { child.kill(sig); } catch { /* déjà arrêtée */ } };
    const handlers = FORWARDED.map((sig) => { const h = () => forward(sig); process.on(sig, h); return [sig, h]; });
    const cleanup = () => handlers.forEach(([sig, h]) => process.off(sig, h));
    child.once('error', (e) => {
      cleanup();
      reject(new CliError(e.code === 'ENOENT' ? `Commande introuvable : ${command[0]}.` : `Lancement impossible de ${command[0]} : ${e.message}.`, 127));
    });
    child.once('exit', (code, signal) => { cleanup(); done(code ?? 128 + (SIGNALS[signal] ?? 1)); });
  });
}

/** Redéploiement ou redémarrage d'un service : opération acceptée (202), suivie sauf --detach. */
async function serviceOperation({ flags, env, out, fetchImpl, cwd, sleep }, verb, label) {
  const t = await targetOf(env, flags, cwd, fetchImpl);
  const service = await serviceOf(fetchImpl, t, flags);
  const op = await write(fetchImpl, t, 'POST', inEnv(t, `/api/v1/projects/${t.projectId}/services/${service}/${verb}`));
  out(`${label} de ${t.projectId}/${service} demandé (${envLabel(t.environment)}, opération ${op.id}).`);
  if (flags.detach) return;
  await follow(fetchImpl, t, op, { out, sleep });
}

const IDEMPOTENCY = /^[A-Za-z0-9_-]{8,128}$/;
const BUILD_PATH = /^\/api\/v1\/builds\/[0-9a-f-]{36}$/;
const UPLOAD_RETRIES = 2;
const BUILD_POLL_MS = 2000, DEPLOY_POLL_MS = 3000, DEPLOY_WAIT_MS = 60_000;
const DEPLOY_REASON = {
  build_failed: 'construction en échec',
  build_timed_out: 'construction interrompue (délai dépassé)',
  infra_bot_unavailable: "robot d'infra non relié sur cette instance",
  invalid_image: 'image refusée',
  infra_bot_error: "erreur du robot d'infra",
  pull_request_closed: 'PR de déploiement fermée sans fusion',
};
const mo = (n) => `${(n / 1024 / 1024).toFixed(1)} Mo`;

/**
 * Envoi de l'archive (`POST …/uploads`) : une clé d'idempotence pour toute la commande, gardée pour les nouveaux essais.
 * Erreur réseau ou 5xx : deux nouveaux essais au plus, sauf `503 builds_unavailable` (l'instance ne construit pas).
 */
async function uploadArchive(fetchImpl, t, service, archive, { sleep, key = randomUUID().replaceAll('-', '') }) {
  if (!IDEMPOTENCY.test(key)) throw new Error('clé d\'idempotence invalide');
  const url = `${t.api}/api/v1/projects/${t.projectId}/services/${service}/uploads`;
  for (let attempt = 0; ; attempt++) {
    let res, data;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { Accept: 'application/json', Authorization: `Bearer ${t.token}`, 'User-Agent': `lpo/${VERSION}`,
          'Content-Type': 'application/gzip', 'Idempotency-Key': key },
        body: archive,
      });
    } catch {
      if (attempt < UPLOAD_RETRIES) { await sleep(1000 * (attempt + 1)); continue; }
      throw new CliError(`Instance injoignable : ${t.api} (${attempt + 1} essais).`);
    }
    try { data = await res.json(); } catch { data = undefined; }
    if (res.ok) return { build: data, location: res.headers.get('location') };
    const code = data?.error ?? `http_${res.status}`;
    if (res.status >= 500 && code !== 'builds_unavailable' && attempt < UPLOAD_RETRIES) { await sleep(1000 * (attempt + 1)); continue; }
    const message = data?.message ?? `Réponse ${res.status}.`;
    const hint = {
      payload_too_large: ' Écartez ce qui ne sert pas à la construction avec un fichier .lpoignore.',
      build_in_progress: ' Une construction de ce service est déjà en cours : attendez sa fin.',
      builds_unavailable: ' Cette instance ne construit pas d\'images.',
      forbidden: ' Il faut un jeton de niveau exploitation.',
    }[code] ?? '';
    throw new CliError(`Envoi refusé : ${message} (${code}${data?.requestId ? `, requête ${data.requestId}` : ''}).${hint}`, res.status === 401 ? EXIT.auth : EXIT.error);
  }
}

/** Attente interrompue par Ctrl+C : rend `true` si le signal est tombé. */
function pause(sleep, ms, signal) {
  if (signal.aborted) return Promise.resolve(true);
  return new Promise((done) => {
    const stop = () => done(true);
    signal.addEventListener('abort', stop, { once: true });
    Promise.resolve(sleep(ms)).then(() => { signal.removeEventListener('abort', stop); done(signal.aborted); });
  });
}

/** Lecture de suivi : une coupure réseau passagère n'arrête pas le suivi (trois essais d'affilée au plus). */
async function readBuild(fetchImpl, t, path, sleep, signal) {
  for (let failures = 0; ; failures++) {
    try { return await call(fetchImpl, t.api, t.token, 'GET', path); } catch (e) {
      if (!(e instanceof CliError) || !/^Instance injoignable/.test(e.message) || failures >= 2) throw e;
      if (await pause(sleep, BUILD_POLL_MS, signal)) return undefined;
    }
  }
}

/** Déploiement : `null` ou `requested` relus toutes les 3 s pendant 60 s au plus. */
async function followDeployment(fetchImpl, t, buildPath, build, { sleep, signal, now }) {
  const deadline = now() + DEPLOY_WAIT_MS;
  let deployment = build.deployment ?? null;
  while ((!deployment || deployment.status === 'requested') && now() < deadline) {
    if (await pause(sleep, DEPLOY_POLL_MS, signal)) return { deployment, interrupted: true };
    const b = await readBuild(fetchImpl, t, `${buildPath}?since=0`, sleep, signal);
    if (!b) return { deployment, interrupted: true };
    deployment = b.deployment ?? null;
  }
  return { deployment, interrupted: false };
}

/**
 * lpo up : empaquette le dossier courant, l'envoie (`POST …/uploads`), suit la
 * construction (`GET /api/v1/builds/{id}?since=n`, toutes les 2 s) puis le déploiement demandé après réussite.
 */
async function upCommand({ flags, env, out, err, fetchImpl, cwd, sleep, signal, now = Date.now }) {
  const json = Boolean(flags.json);
  const say = json ? () => {} : out;
  const t = await targetOf(env, flags, cwd, fetchImpl);
  // Une image envoyée se déploie toujours en développement : un autre environnement demandé est refusé avant l'envoi.
  if (flags.environment) onlyIn(t, 'dev', 'Envoi et déploiement');
  const service = await serviceOf(fetchImpl, t, flags);
  const root = resolve(cwd);
  say(`Empaquetage de ${root}…`);
  let packed;
  try { packed = await pack(root, { warn: (m) => err(`attention : ${m}`) }); } catch (e) {
    if (e instanceof PackError) throw new CliError(e.message);
    throw e;
  }
  say(`Archive : ${packed.files} fichier(s), ${mo(packed.size)} (${mo(packed.archive.length)} compressés), empreinte ${packed.sha256.slice(0, 12)}.`);
  say(`Envoi vers ${t.projectId}/${service}…`);
  const { build: accepted, location } = await uploadArchive(fetchImpl, t, service, packed.archive, { sleep });
  if (!accepted?.id) throw new CliError('Réponse inattendue de l\'instance : construction sans identifiant.');
  const buildPath = location && BUILD_PATH.test(location) ? location : `/api/v1/builds/${encodeURIComponent(accepted.id)}`;
  say(`Construction ${accepted.id} acceptée (${accepted.status === 'queued' ? 'en file' : accepted.status}).`);
  // --detach : ni journal ni attente ; la construction puis le déploiement suivent leur cours sur le serveur.
  if (flags.detach) {
    if (json) out(JSON.stringify({ build: accepted, deployment: accepted.deployment ?? null }));
    say(`Suivi non demandé (--detach) : retrouvez la construction ${accepted.id} dans la console.`);
    return EXIT.ok;
  }

  signal ??= interrupted();
  const stopped = (b) => {
    err(`Suivi arrêté : la construction continue sur le serveur (construction ${b.id}, ${b.status}). Retrouvez-la dans la console.`);
    return EXIT.error;
  };
  // Journal : relu depuis la dernière ligne vue (`next`), sans la répéter.
  let build = accepted, since = 0;
  for (;;) {
    const b = await readBuild(fetchImpl, t, `${buildPath}?since=${since}`, sleep, signal);
    if (!b) return stopped(build);
    build = b;
    if (b.logs) {
      if (!json) b.logs.lines.forEach((l) => out(safeText(l)));
      since = Math.max(since, Number(b.logs.next) || 0);
    }
    if (b.status !== 'queued' && b.status !== 'running') break;
    if (await pause(sleep, BUILD_POLL_MS, signal)) return stopped(build);
  }
  const { logs: _logs, ...final } = build;
  if (final.sha && final.sha !== packed.sha256) err(`attention : empreinte reçue par le serveur (${final.sha.slice(0, 12)}) différente de celle de l'archive envoyée.`);

  if (final.status !== 'succeeded') {
    if (json) out(JSON.stringify({ build: final, deployment: final.deployment ?? null }));
    const what = final.status === 'timed_out' ? 'interrompue (délai dépassé)' : 'en échec';
    throw new CliError(`Construction ${what} : ${final.error ?? 'raison inconnue'} (construction ${final.id}).`);
  }
  say(`Construction réussie${final.durationMs != null ? ` en ${Math.round(final.durationMs / 1000)} s` : ''}.`);
  say(`Image : ${final.imageRef}${final.digest ? `\nEmpreinte : ${final.digest}` : ''}`);

  const { deployment, interrupted: cut } = await followDeployment(fetchImpl, t, buildPath, final, { sleep, signal, now });
  if (json) out(JSON.stringify({ build: { ...final, deployment }, deployment }));
  if (cut) {
    err(`Suivi arrêté : l'image est construite, son déploiement suit son cours sur le serveur (construction ${final.id}).`);
    return EXIT.error;
  }
  const pr = deployment?.pullRequest?.url ? ` : ${deployment.pullRequest.url}` : '';
  const reason = deployment?.reason ? DEPLOY_REASON[deployment.reason] ?? deployment.reason : 'raison inconnue';
  switch (deployment?.status) {
    case 'deployed': say(`Déployé${pr}.`); return EXIT.ok;
    case 'requested': say(`Déploiement demandé${pr} ; toujours en cours après ${DEPLOY_WAIT_MS / 1000} s : suivez-le dans la console.`); return EXIT.ok;
    case 'skipped':
      if (deployment.reason === 'infra_bot_unavailable') { err(`attention : image prête mais pas déployée (${reason}).`); return EXIT.ok; }
      throw new CliError(`Déploiement écarté : ${reason} (construction ${final.id}).`);
    case 'failed': throw new CliError(`Déploiement en échec : ${reason}${pr} (construction ${final.id}).`);
    default: throw new CliError(`Image construite, mais aucune demande de déploiement n'est apparue en ${DEPLOY_WAIT_MS / 1000} s (construction ${final.id}).`);
  }
}

/** Signal levé par Ctrl+C : `lpo logs -f` s'arrête proprement (code 0). */
function interrupted() {
  const c = new AbortController();
  process.once('SIGINT', () => c.abort());
  return c.signal;
}

/**
 * Exécute une commande ; rend le code de sortie. `io` : env, stdout, stderr, stdin, fetch, sleep, open (injectés pour les tests).
 * Le jeton n'est jamais écrit sur la sortie, en entier.
 */
export async function main(argv, io) {
  const out = (t) => io.stdout.write(`${t}\n`), fail = (t) => io.stderr.write(`lpo : ${t}\n`);
  try {
    const { args, flags } = parse(argv);
    if (flags.version) { out(VERSION); return EXIT.ok; }
    const [name] = args;
    if (!name || flags.help || name === 'help') {
      const topic = name === 'help' ? args[1] : name;
      out(COMMAND_HELP[topic] ?? HELP);
      return name || flags.help ? EXIT.ok : EXIT.usage;
    }
    const run = COMMANDS[name];
    if (!run) throw new CliError(`Commande inconnue : ${name}. Voir lpo --help.`, EXIT.usage);
    const code = await run({ args: args.slice(1), flags, env: io.env, out, stdout: io.stdout, err: (t) => io.stderr.write(`lpo : ${t}\n`), stdin: io.stdin,
      fetchImpl: io.fetch ?? fetch, cwd: io.cwd ?? process.cwd(), spawnImpl: io.spawn ?? spawn,
      sleep: io.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))), open: io.open ?? openBrowser, signal: io.signal, now: io.now });
    // lpo run rend le code de la commande lancée ; les autres commandes, 0.
    return typeof code === 'number' ? code : EXIT.ok;
  } catch (e) {
    if (e instanceof CliError) { fail(e.message); return e.code; }
    fail(`erreur inattendue : ${e?.message ?? e}`);
    return EXIT.error;
  }
}
