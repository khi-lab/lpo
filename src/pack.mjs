// Empaquetage d'un dossier pour `lpo up` : archive tar.gz en pur Node, sans dépendance.
// L'archive est déterministe (entrées triées, dates, propriétaires et noms nuls, modes normalisés, gzip sans date) :
// un même dossier donne la même empreinte sha256, celle que le serveur rend comme `sha` de la construction.
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, readlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { gzipSync } from 'node:zlib';

/** Plafonds du serveur (`POST …/uploads`) : vérifiés avant l'envoi plutôt que d'envoyer 50 Mo pour un refus. */
export const LIMITS = { compressed: 50 * 1024 * 1024, uncompressed: 500 * 1024 * 1024, entries: 50_000 };

/** Erreur d'empaquetage, avec un code stable (`too_large`, `too_many_entries`, `empty`). */
export class PackError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// ---------------------------------------------------------------------------------------------------------------
// Motifs d'exclusion (.gitignore, .lpoignore à la racine)
// ---------------------------------------------------------------------------------------------------------------

/** Glob gitignore → expression régulière : `**`, `*`, `?`, classes `[…]`. */
function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        // « **/ » : zéro ou plusieurs dossiers ; « /** » final : tout ce qui est dessous ; « ** » seul : tout.
        if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '[') {
      const end = glob.indexOf(']', i + 2);
      if (end < 0) { re += '\\['; continue; }
      let body = glob.slice(i + 1, end).replace(/\\/g, '\\\\');
      if (body[0] === '!') body = `^${body.slice(1)}`;
      re += `[${body}]`;
      i = end;
    } else if (c === '\\' && i + 1 < glob.length) { re += glob[++i].replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'); }
    else re += c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  }
  return re;
}

/**
 * Lit les lignes d'un fichier d'exclusion : commentaires (#), lignes vides, négation (!), « / » en tête (ancré à la
 * racine) ou en fin (dossiers seulement). Un motif sans « / » intérieur vaut à toute profondeur, comme dans git.
 */
export function parseIgnore(text) {
  const rules = [];
  for (let line of text.split(/\r?\n/)) {
    line = line.replace(/(?<!\\)\s+$/, '');
    if (!line || line.startsWith('#')) continue;
    let negate = false;
    if (line.startsWith('!')) { negate = true; line = line.slice(1); }
    else if (line.startsWith('\\!') || line.startsWith('\\#')) line = line.slice(1);
    let dirOnly = false;
    if (line.endsWith('/')) { dirOnly = true; line = line.replace(/\/+$/, ''); }
    if (!line) continue;
    const anchored = line.includes('/');
    line = line.replace(/^\/+/, '');
    if (!line) continue;
    const body = globToRegExp(line);
    rules.push({ negate, dirOnly, anchored, re: new RegExp(`^${body}$`) });
  }
  return rules;
}

/** La dernière règle qui correspond l'emporte ; `undefined` si aucune ne correspond. */
function ruleVerdict(rules, path, isDir) {
  let verdict;
  const base = path.slice(path.lastIndexOf('/') + 1);
  for (const r of rules) {
    if (r.dirOnly && !isDir) continue;
    if (r.re.test(r.anchored ? path : base)) verdict = !r.negate;
  }
  return verdict;
}

/** Exclusions fixes, qu'aucun motif ne peut annuler : historique git, dépendances, fichiers d'environnement. */
export function alwaysExcluded(name, isDir) {
  if (isDir) return name === '.git' || name === 'node_modules';
  if (name === '.git') return true; // fichier .git d'un worktree ou d'un sous-module
  if (name === '.env.example') return false;
  return name === '.env' || name.startsWith('.env.');
}

// ---------------------------------------------------------------------------------------------------------------
// Parcours du dossier
// ---------------------------------------------------------------------------------------------------------------

const toPosix = (p) => (sep === '/' ? p : p.split(sep).join('/'));
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Liste ce qui part dans l'archive, dossier avant son contenu, noms triés : `{ path, type: 'dir'|'file'|'symlink',
 * size, executable, target }`. Les liens symboliques ne sont jamais suivis : gardés tels quels s'ils restent dans le
 * dossier, écartés sinon (avertissement). Fichiers spéciaux (tubes, sockets, périphériques) : écartés.
 */
export async function collect(root, { warn = () => {} } = {}) {
  const rules = [];
  for (const file of ['.gitignore', '.lpoignore']) {
    try { rules.push(...parseIgnore(await readFile(join(root, file), 'utf8'))); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  const entries = [];
  async function walk(dirAbs, dirRel) {
    const names = (await readdir(dirAbs)).sort(compare);
    for (const name of names) {
      const abs = join(dirAbs, name), rel = dirRel ? `${dirRel}/${name}` : name;
      const st = await lstat(abs);
      const isDir = st.isDirectory();
      if (alwaysExcluded(name, isDir) || ruleVerdict(rules, rel, isDir) === true) continue;
      if (isDir) {
        entries.push({ path: rel, type: 'dir', size: 0 });
        await walk(abs, rel);
      } else if (st.isFile()) {
        entries.push({ path: rel, type: 'file', size: st.size, executable: Boolean(st.mode & 0o111) });
      } else if (st.isSymbolicLink()) {
        const target = await readlink(abs);
        const resolved = join(dirname(abs), target);
        const inside = relative(root, resolved);
        if (isAbsolute(target) || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
          warn(`lien symbolique ${rel} → ${target} ignoré : il sort du dossier envoyé.`);
          continue;
        }
        entries.push({ path: rel, type: 'symlink', size: 0, target: toPosix(target) });
      } else {
        warn(`${rel} ignoré : ni fichier, ni dossier, ni lien (tube, socket ou périphérique).`);
      }
    }
  }
  await walk(root, '');
  return entries;
}

// ---------------------------------------------------------------------------------------------------------------
// Écriture tar (ustar, en-têtes pax locaux pour les noms trop longs)
// ---------------------------------------------------------------------------------------------------------------

const BLOCK = 512;

function octal(buf, offset, length, value) {
  // length - 1 chiffres octaux, puis un NUL.
  const s = value.toString(8).padStart(length - 1, '0');
  if (s.length > length - 1) throw new PackError('too_large', `Valeur trop grande pour un en-tête tar : ${value}.`);
  buf.write(s, offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

/** En-tête ustar de 512 octets ; `name` et `prefix` déjà découpés, en octets. */
function header({ name, prefix = Buffer.alloc(0), mode, size, type, linkname = Buffer.alloc(0) }) {
  const h = Buffer.alloc(BLOCK);
  name.copy(h, 0, 0, Math.min(name.length, 100));
  octal(h, 100, 8, mode);
  octal(h, 108, 8, 0); // uid
  octal(h, 116, 8, 0); // gid
  octal(h, 124, 12, size);
  octal(h, 136, 12, 0); // mtime
  h.fill(0x20, 148, 156); // somme de contrôle : des espaces pendant le calcul
  h.write(type, 156, 1, 'ascii');
  linkname.copy(h, 157, 0, Math.min(linkname.length, 100));
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  // uname et gname vides ; devmajor et devminor à zéro.
  octal(h, 329, 8, 0);
  octal(h, 337, 8, 0);
  prefix.copy(h, 345, 0, Math.min(prefix.length, 155));
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return h;
}

/** Découpe un chemin en `prefix` (155 octets) et `name` (100 octets) au niveau d'un « / » ; `undefined` sinon. */
export function splitUstar(path) {
  const bytes = Buffer.from(path, 'utf8');
  if (bytes.length <= 100) return { name: bytes, prefix: Buffer.alloc(0) };
  for (let i = bytes.length - 1; i > 0; i--) {
    if (bytes[i] !== 0x2f) continue;
    const prefix = bytes.subarray(0, i), name = bytes.subarray(i + 1);
    if (name.length > 100) return undefined;
    if (prefix.length <= 155 && name.length > 0) return { name, prefix };
  }
  return undefined;
}

/** Enregistrement pax « <longueur> <clé>=<valeur>\n », la longueur comptant ses propres chiffres. */
function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  const bodyLength = Buffer.byteLength(body);
  let len = bodyLength + String(bodyLength).length;
  if (String(len).length !== String(bodyLength).length) len = bodyLength + String(len).length;
  return Buffer.from(`${len}${body}`, 'utf8');
}

const pad = (n) => Buffer.alloc((BLOCK - (n % BLOCK)) % BLOCK);

/** Blocs tar d'une entrée : en-tête pax local `x` si besoin (jamais `g`), en-tête ustar, contenu complété à 512. */
export function tarEntry({ path, type, mode, data = Buffer.alloc(0), target }) {
  const full = type === 'dir' ? `${path}/` : path;
  const blocks = [];
  const records = [];
  let split = splitUstar(full);
  if (!split) {
    records.push(paxRecord('path', full));
    // Nom de repli lisible par un lecteur sans pax : les 100 derniers octets sûrs (ASCII), sans effet pour les autres.
    split = { name: Buffer.from(full.replace(/[^\x20-\x7e]/g, '_').slice(-100), 'ascii'), prefix: Buffer.alloc(0) };
  }
  const linkname = target === undefined ? Buffer.alloc(0) : Buffer.from(target, 'utf8');
  if (linkname.length > 100) records.push(paxRecord('linkpath', target));
  if (records.length) {
    const pax = Buffer.concat(records);
    const paxName = Buffer.from(`PaxHeader/${split.name.toString('latin1').replace(/[^\x20-\x7e]/g, '_')}`.slice(0, 100), 'ascii');
    blocks.push(header({ name: paxName, mode: 0o644, size: pax.length, type: 'x' }), pax, pad(pax.length));
  }
  const typeflag = type === 'dir' ? '5' : type === 'symlink' ? '2' : '0';
  const size = type === 'file' ? data.length : 0;
  blocks.push(header({ name: split.name, prefix: split.prefix, mode, size, type: typeflag, linkname: linkname.length > 100 ? Buffer.alloc(0) : linkname }));
  if (size) blocks.push(data, pad(size));
  return Buffer.concat(blocks);
}

const MB = (n) => `${(n / 1024 / 1024).toFixed(1)} Mo`;

/** Les plus gros dossiers (premier niveau), pour dire quoi ajouter à `.lpoignore`. */
export function biggestDirectories(entries, count = 5) {
  const sizes = new Map();
  for (const e of entries) {
    if (e.type !== 'file') continue;
    const slash = e.path.indexOf('/');
    const key = slash < 0 ? '(fichiers à la racine)' : `${e.path.slice(0, slash)}/`;
    sizes.set(key, (sizes.get(key) ?? 0) + e.size);
  }
  return [...sizes].sort((a, b) => b[1] - a[1] || compare(a[0], b[0])).slice(0, count).map(([path, size]) => ({ path, size }));
}

const tooLarge = (entries, what) => new PackError('too_large',
  `${what}. Plus gros dossiers : ${biggestDirectories(entries).map((d) => `${d.path} (${MB(d.size)})`).join(', ')}. ` +
  'Écartez ce qui ne sert pas à la construction avec un fichier .lpoignore (même syntaxe que .gitignore).');

/**
 * Empaquette `root` : rend `{ archive, sha256, entries, files, size }`. Refuse avant l'envoi une archive au-delà des
 * plafonds du serveur, en citant les plus gros dossiers.
 * @param {string} root
 * @param {{ warn?: (message: string) => void, limits?: typeof LIMITS }} [options]
 */
export async function pack(root, { warn = () => {}, limits = LIMITS } = {}) {
  const entries = await collect(root, { warn });
  if (!entries.some((e) => e.type === 'file')) throw new PackError('empty', 'Dossier vide : rien à envoyer (après les exclusions).');
  if (entries.length > limits.entries)
    throw new PackError('too_many_entries', `${entries.length} entrées : le serveur en accepte ${limits.entries} au plus. Écartez des dossiers avec .lpoignore.`);
  const declared = entries.reduce((n, e) => n + e.size, 0);
  if (declared > limits.uncompressed) throw tooLarge(entries, `Dossier de ${MB(declared)} : ${MB(limits.uncompressed)} au plus avant compression`);
  const parts = [];
  let size = 0;
  for (const e of entries) {
    let data;
    if (e.type === 'file') {
      data = await readFile(join(root, ...e.path.split('/')));
      e.size = data.length; // taille relue : le fichier a pu changer depuis le parcours
    }
    const mode = e.type === 'dir' || e.type === 'symlink' ? (e.type === 'dir' ? 0o755 : 0o777) : e.executable ? 0o755 : 0o644;
    const block = tarEntry({ path: e.path, type: e.type, mode, data, target: e.target });
    size += block.length;
    if (size > limits.uncompressed) throw tooLarge(entries, `Archive de plus de ${MB(limits.uncompressed)} avant compression`);
    parts.push(block);
  }
  parts.push(Buffer.alloc(BLOCK * 2)); // fin d'archive : deux blocs nuls
  const archive = gzipSync(Buffer.concat(parts), { level: 9 });
  // En-tête gzip : date à zéro (déjà le cas) et système fixé à « Unix », pour la même empreinte d'un poste à l'autre.
  archive[4] = archive[5] = archive[6] = archive[7] = 0;
  archive[9] = 3;
  if (archive.length > limits.compressed) throw tooLarge(entries, `Archive compressée de ${MB(archive.length)} : ${MB(limits.compressed)} au plus`);
  return {
    archive,
    sha256: createHash('sha256').update(archive).digest('hex'),
    entries,
    files: entries.filter((e) => e.type === 'file').length,
    size: entries.reduce((n, e) => n + e.size, 0),
  };
}
