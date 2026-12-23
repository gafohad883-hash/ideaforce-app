const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// יוצר תעודת TLS זמנית וקובצי key/cert לסביבת בדיקת SMTP מקומית ומחזירה cleanup להסרתם.
function createTestCertificate() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ideaforce-smtp-tls-'));
  const keyPath = path.join(directory, 'key.pem');
  const certPath = path.join(directory, 'cert.pem');
  const gitOpenSsl = 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe';
  const executable = process.env.IDEAFORCE_TEST_OPENSSL
    || (process.platform === 'win32' && fs.existsSync(gitOpenSsl) ? gitOpenSsl : 'openssl');
  const result = spawnSync(executable, [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
    '-keyout', keyPath, '-out', certPath, '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'
  ], { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw new Error('Unable to generate a temporary local SMTP test certificate; OpenSSL is required.');
  }
  return {
    certPath,
    cert: fs.readFileSync(certPath),
    key: fs.readFileSync(keyPath),
    cleanup: () => fs.rmSync(directory, { recursive: true, force: true })
  };
}

module.exports = { createTestCertificate };