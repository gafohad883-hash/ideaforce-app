const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');
const { SMTPServer } = require('smtp-server');
const { createTestCertificate } = require('./tls-test-utils');

const serverPath = path.join(__dirname, '..', 'server.js');

// מריץ תהליך Node-בדיקה במצב child_process ומפיק את הגדרות ה-transport עבור בדיקת TLS.
function readTransportOptions(overrides) {
  const script = `
    const nodemailer = require('nodemailer');
    const options = [];
    nodemailer.createTransport = (config) => {
      options.push({ host: config.host, port: config.port, secure: config.secure,
        requireTLS: config.requireTLS, tls: config.tls, service: config.service });
      return {};
    };
    require(${JSON.stringify(serverPath)});
    console.log('TRANSPORT_OPTIONS=' + JSON.stringify(options));
  `;
  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: path.join(__dirname, '..'),
    encoding: 'utf8',
    env: {
      ...process.env,
      NODE_ENV: 'test',
      JWT_SECRET: 'smtp-test-secret-at-least-32-characters',
      MONGO_URI: 'mongodb://127.0.0.1:1/ideaforce_unused_test',
      MAIL_USER: 'sender@example.invalid',
      MAIL_PASSWORD: 'test-only-password',
      MANAGER_EMAIL: 'manager@example.invalid',
      MAIL_HOST: '127.0.0.1',
      MAIL_SERVICE: '',
      KEEP_ALIVE_ENABLED: 'false',
      ...overrides
    }
  });
  assert.equal(result.status, 0, 'SMTP options probe must start without connecting to MongoDB or SMTP.');
  const line = result.stdout.split(/\r?\n/).find((item) => item.startsWith('TRANSPORT_OPTIONS='));
  assert.ok(line, 'SMTP options must be captured.');
  return JSON.parse(line.slice('TRANSPORT_OPTIONS='.length));
}

test('SMTP port 587 requires STARTTLS and validates certificates', () => {
  const [options] = readTransportOptions({ MAIL_PORT: '587', MAIL_SECURE: 'false' });
  assert.equal(options.secure, false);
  assert.equal(options.requireTLS, true);
  assert.equal(options.tls.rejectUnauthorized, true);
});

test('SMTP implicit TLS on port 465 validates certificates', () => {
  const [options] = readTransportOptions({ MAIL_PORT: '465', MAIL_SECURE: 'true' });
  assert.equal(options.secure, true);
  assert.equal(options.tls.rejectUnauthorized, true);
});

test('SMTP nonstandard plaintext-start port also requires STARTTLS', () => {
  const [options] = readTransportOptions({ MAIL_PORT: '2525', MAIL_SECURE: 'false' });
  assert.equal(options.requireTLS, true);
  assert.equal(options.tls.rejectUnauthorized, true);
});

test('Gmail fallback transports validate certificates and require TLS', () => {
  const options = readTransportOptions({ MAIL_PORT: '587', MAIL_SECURE: 'false', MAIL_SERVICE: 'gmail' });
  assert.equal(options.length, 3);
  assert.ok(options.every((config) => config.tls.rejectUnauthorized === true));
  assert.equal(options[1].service, 'gmail');
  assert.equal(options[1].requireTLS, true);
  assert.equal(options[2].port, 587);
  assert.equal(options[2].requireTLS, true);
});

test('local SMTP handshakes enforce TLS and certificate trust', async (t) => {
  const certificate = createTestCertificate();
  t.after(() => certificate.cleanup());

  const scenarios = [
    { name: 'STARTTLS with trusted certificate succeeds', port: '587', secure: false, trusted: true, expected: 201 },
    { name: 'missing STARTTLS fails before credentials or mail', port: '587', secure: false, noStarttls: true, trusted: true, expected: 500 },
    { name: 'STARTTLS with untrusted certificate fails', port: '587', secure: false, trusted: false, expected: 500 },
    { name: 'implicit TLS with trusted certificate succeeds', port: '465', secure: true, trusted: true, expected: 201 },
    { name: 'implicit TLS with untrusted certificate fails', port: '465', secure: true, trusted: false, expected: 500 }
  ];

  for (const scenario of scenarios) {
    await t.test(scenario.name, async () => {
      let insecureAuth = 0;
      let authenticated = 0;
      let acceptedMessages = 0;
      const smtp = new SMTPServer({
        secure: scenario.secure,
        key: certificate.key,
        cert: certificate.cert,
        disabledCommands: scenario.noStarttls ? ['STARTTLS'] : [],
        onAuth(auth, session, callback) {
          if (!session.secure) {
            insecureAuth += 1;
            return callback(new Error('Refusing unencrypted authentication'));
          }
          authenticated += 1;
          return callback(null, { user: 'test' });
        },
        onData(stream, session, callback) {
          if (!session.secure) {
            return callback(new Error('Refusing unencrypted mail'));
          }
          stream.resume();
          stream.on('end', () => {
            acceptedMessages += 1;
            callback(null);
          });
        }
      });
      smtp.on('error', () => {});

      await new Promise((resolve, reject) => {
        smtp.once('error', reject);
        smtp.listen(0, '127.0.0.1', resolve);
      });

      try {
        const script = `
          const nodemailer = require('nodemailer');
          const createTransport = nodemailer.createTransport;
          nodemailer.createTransport = (options) => {
            if (options.host !== '127.0.0.1' || String(options.port) !== process.env.MAIL_PORT) {
              throw new Error('Refusing non-local SMTP configuration');
            }
            return createTransport({ ...options, port: Number(process.env.LOCAL_SMTP_PORT) });
          };
          const { app } = require(${JSON.stringify(serverPath)});
          const server = app.listen(0, '127.0.0.1', async () => {
            try {
              const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/contact-manager', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ fullName: 'Test', phone: '0501234567', squadron: 'Test', notes: 'Test' })
              });
              console.log('TEST_STATUS=' + response.status);
              server.close(() => process.exit(0));
            } catch (error) {
              console.log('TEST_ERROR=' + error.name);
              server.close(() => process.exit(1));
            }
          });
        `;

        const output = await new Promise((resolve, reject) => {
          const child = spawn(process.execPath, ['-e', script], {
            cwd: path.join(__dirname, '..'),
            env: {
              ...process.env,
              NODE_ENV: 'test',
              NODE_OPTIONS: '',
              NODE_TLS_REJECT_UNAUTHORIZED: '1',
              NODE_EXTRA_CA_CERTS: scenario.trusted ? certificate.certPath : '',
              JWT_SECRET: 'smtp-test-secret-at-least-32-characters',
              MONGO_URI: 'mongodb://127.0.0.1:1/ideaforce_unused_test',
              MAIL_USER: 'sender@example.invalid',
              MAIL_PASSWORD: 'test-only-password',
              MANAGER_EMAIL: 'manager@example.invalid',
              MAIL_HOST: '127.0.0.1',
              MAIL_PORT: scenario.port,
              MAIL_SECURE: String(scenario.secure),
              MAIL_SERVICE: '',
              KEEP_ALIVE_ENABLED: 'false',
              LOCAL_SMTP_PORT: String(smtp.server.address().port)
            },
            windowsHide: true
          });
          let stdout = '';
          child.stdout.on('data', (chunk) => { stdout += chunk; });
          child.stderr.resume();
          child.once('error', reject);
          child.once('close', (code) => code === 0 ? resolve(stdout) : reject(new Error('SMTP test subprocess failed')));
        });

        assert.ok(output.includes(`TEST_STATUS=${scenario.expected}`));
        assert.equal(insecureAuth, 0);
        assert.equal(acceptedMessages, scenario.expected === 201 ? 1 : 0);
        assert.equal(authenticated > 0, scenario.expected === 201);
      } finally {
        await new Promise((resolve) => smtp.close(resolve));
      }
    });
  }
});