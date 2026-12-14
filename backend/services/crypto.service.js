/**
 * Secret encryption at rest (AES-256-GCM).
 *
 * Key resolution (first match wins):
 *   1. TOPOFORGE_SECRET_KEY            env, 32 bytes as base64 or 64 hex chars
 *   2. <config dir>/secret.key         file (created 0600 on first start if missing)
 *
 * Config dir: TOPOFORGE_CONFIG_DIR env, else /etc/topoforge if writable, else ~/.config/topoforge.
 * The key is deliberately kept OUTSIDE the app folder, so copying backend/ (DB included)
 * never carries the key with it.
 *
 * Ciphertext format: "enc:v1:<iv b64>:<tag b64>:<data b64>"
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PREFIX = 'enc:v1:';

function isWritableDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch (_) {
    return false;
  }
}

function resolveConfigDir() {
  if (process.env.TOPOFORGE_CONFIG_DIR) return process.env.TOPOFORGE_CONFIG_DIR;
  if (fs.existsSync('/etc/topoforge') && isWritableDir('/etc/topoforge')) return '/etc/topoforge';
  return path.join(os.homedir(), '.config', 'topoforge');
}

function parseKey(raw) {
  const s = String(raw || '').trim();
  if (/^[0-9a-fA-F]{64}$/.test(s)) return Buffer.from(s, 'hex');
  const b = Buffer.from(s, 'base64');
  return b.length === 32 ? b : null;
}

let cachedKey = null;
let keySource = '';

function loadKey() {
  if (cachedKey) return cachedKey;

  if (process.env.TOPOFORGE_SECRET_KEY) {
    const k = parseKey(process.env.TOPOFORGE_SECRET_KEY);
    if (!k) throw new Error('TOPOFORGE_SECRET_KEY must be 32 bytes (base64) or 64 hex chars');
    cachedKey = k;
    keySource = 'env:TOPOFORGE_SECRET_KEY';
    return cachedKey;
  }

  const dir = resolveConfigDir();
  const file = path.join(dir, 'secret.key');
  if (fs.existsSync(file)) {
    const k = parseKey(fs.readFileSync(file, 'utf8'));
    if (!k) throw new Error(`Invalid secret key file: ${file}`);
    cachedKey = k;
  } else {
    if (!isWritableDir(dir)) throw new Error(`Cannot create secret key directory: ${dir}`);
    cachedKey = crypto.randomBytes(32);
    fs.writeFileSync(file, cachedKey.toString('base64') + '\n', { mode: 0o600 });
    console.warn(`[Crypto] Generated new secret key at ${file} - back it up; without it, stored secrets cannot be decrypted.`);
  }
  keySource = file;
  return cachedKey;
}

const isEncrypted = (value) => typeof value === 'string' && value.startsWith(PREFIX);

function encrypt(plaintext) {
  if (plaintext === null || plaintext === undefined || plaintext === '') return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', loadKey(), iv);
  const data = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${data.toString('base64')}`;
}

/** Returns plaintext; throws if the value was encrypted with a different key or tampered. */
function decrypt(value) {
  if (!isEncrypted(value)) return value || '';
  const [ivB64, tagB64, dataB64] = value.slice(PREFIX.length).split(':');
  const decipher = crypto.createDecipheriv('aes-256-gcm', loadKey(), Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
}

const encryptJson = (obj) => encrypt(JSON.stringify(obj || {}));
const decryptJson = (value) => {
  const s = decrypt(value);
  return s ? JSON.parse(s) : {};
};

/** Read a small secret file from the config dir, creating it with random content if missing. */
function getOrCreateConfigSecret(fileName, bytes = 32) {
  const dir = resolveConfigDir();
  const file = path.join(dir, fileName);
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  if (!isWritableDir(dir)) throw new Error(`Cannot create ${file}`);
  const value = crypto.randomBytes(bytes).toString('base64url');
  fs.writeFileSync(file, value + '\n', { mode: 0o600 });
  return value;
}

module.exports = {
  encrypt,
  decrypt,
  encryptJson,
  decryptJson,
  isEncrypted,
  resolveConfigDir,
  getOrCreateConfigSecret,
  getKeySource: () => {
    loadKey();
    return keySource;
  }
};
