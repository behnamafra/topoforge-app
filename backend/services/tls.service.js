/**
 * 9.6.0: TLS certificate checks for NetBox and Zabbix (roadmap 10.6).
 *
 *   netbox_verify_tls  '1' = check the NetBox certificate (default '0': as before, not checked)
 *   tls_ca_file        a PEM file on the server with your own CA(s); used for NetBox and for Zabbix
 *                      whenever their certificate is checked (Zabbix: "Ignore TLS errors" off)
 */
const fs = require('fs');
const { getSetting, setSetting } = require('./settings.service');

let cache = { path: '', mtimeMs: 0, pem: null };

function readCa(path) {
  const st = fs.statSync(path);
  if (!st.isFile()) throw new Error(`${path} is not a file`);
  if (st.size > 1024 * 1024) throw new Error(`${path} is larger than 1 MB`);
  const pem = fs.readFileSync(path, 'utf8');
  if (!/-----BEGIN CERTIFICATE-----/.test(pem)) throw new Error(`${path} holds no PEM certificate (-----BEGIN CERTIFICATE-----)`);
  if (/PRIVATE KEY-----/.test(pem)) throw new Error(`${path} contains a private key: use a file with the CA certificate(s) only`);
  return { pem, mtimeMs: st.mtimeMs };
}

/** the CA file's content (cached until the file changes), or null when none is set */
function caPem() {
  const path = getSetting('tls_ca_file', '').trim();
  if (!path) return null;
  try {
    const st = fs.statSync(path);
    if (cache.path === path && cache.mtimeMs === st.mtimeMs) return cache.pem;
    const { pem, mtimeMs } = readCa(path);
    cache = { path, mtimeMs, pem };
    return pem;
  } catch (err) {
    console.error(`[TLS] CA file ${path}: ${err.message}`);
    return null;
  }
}

const caOptions = () => {
  const ca = caPem();
  return ca ? { ca } : {};
};

const netboxVerify = () => getSetting('netbox_verify_tls', '0') === '1';

/** options for https.request towards NetBox */
const netboxTlsOptions = () => (netboxVerify() ? { rejectUnauthorized: true, ...caOptions() } : { rejectUnauthorized: false });

function getTlsSettings() {
  return { verifyTls: netboxVerify(), caFile: getSetting('tls_ca_file', '').trim() };
}

/** validates before saving: a CA path that cannot be read is refused */
function setTlsSettings({ verifyTls, caFile } = {}) {
  if (caFile !== undefined) {
    const path = String(caFile || '').trim();
    if (path) {
      if (!path.startsWith('/')) throw new Error('CA file: give the absolute path on the server, e.g. /etc/topoforge/ca.pem');
      try {
        readCa(path);
      } catch (err) {
        throw new Error(`CA file: ${err.code === 'ENOENT' ? `${path} not found` : err.code === 'EACCES' ? `${path} is not readable by the TopoForge service user` : err.message}`);
      }
    }
    setSetting('tls_ca_file', path);
    cache = { path: '', mtimeMs: 0, pem: null };
  }
  if (verifyTls !== undefined) setSetting('netbox_verify_tls', verifyTls ? '1' : '0');
  return getTlsSettings();
}

const TLS_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_GET_ISSUER_CERT', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_UNTRUSTED'
]);

/** a readable hint for certificate errors, or '' */
function tlsHint(err, where) {
  if (!err || !TLS_CODES.has(err.code)) return '';
  if (err.code === 'ERR_TLS_CERT_ALTNAME_INVALID') return ` — the certificate is not for this host name; use the name it was issued for in the ${where} URL`;
  if (err.code === 'CERT_HAS_EXPIRED' || err.code === 'CERT_NOT_YET_VALID') return ' — the certificate is expired or not valid yet';
  return ` — certificate not trusted: add your CA file in NetBox > Connection settings, or turn off the certificate check for ${where}`;
}

module.exports = { caPem, caOptions, netboxTlsOptions, getTlsSettings, setTlsSettings, tlsHint, readCa };
