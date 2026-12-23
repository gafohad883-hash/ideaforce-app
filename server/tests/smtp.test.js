const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { SMTPServer } = require('smtp-server');
const nodemailer = require('nodemailer');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { createTestCertificate } = require('./tls-test-utils');

const sourceUri = process.env.IDEAFORCE_TEST_MONGO_URI || '';
const uriMatch = sourceUri.match(/^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/([a-zA-Z0-9_]+_test)$/);
const testUri = uriMatch
  ? sourceUri.replace(`/${uriMatch[3]}`, `/ideaforce_smtp_${crypto.randomBytes(6).toString('hex')}_test`)
  : '';

test('local SMTP integration: manager notification, OTP and status mail', {
  skip: !sourceUri && 'Set IDEAFORCE_TEST_MONGO_URI to a local URI ending in _test.'
}, async (t) => {
  assert.ok(testUri, 'Refusing to connect: test MongoDB URI must be local and end in _test.');

  const certificate = createTestCertificate();
  t.after(() => certificate.cleanup());
  const messages = [];
  let rejectMessages = false;
  let failedDeliveries = 0;
  const smtp = new SMTPServer({
    key: certificate.key,
    cert: certificate.cert,
    onAuth(auth, session, callback) {
      if (session.secure && auth.username === 'sender@example.invalid' && auth.password === 'test-only-password') {
        return callback(null, { user: 'test' });
      }
      return callback(new Error('Invalid test credentials'));
    },
    onData(stream, session, callback) {
      let raw = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => { raw += chunk; });
      stream.on('end', () => {
        if (rejectMessages) {
          failedDeliveries += 1;
          const error = new Error('Simulated SMTP delivery failure');
          error.responseCode = 451;
          return callback(error);
        }
        messages.push({ recipients: session.envelope.rcptTo.map((entry) => entry.address), raw });
        return callback(null);
      });
    }
  });
  await new Promise((resolve, reject) => {
    smtp.once('error', reject);
    smtp.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => smtp.close(resolve)));

  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'local-smtp-test-secret-at-least-32-characters';
  process.env.MONGO_URI = testUri;
  process.env.MAIL_HOST = '127.0.0.1';
  process.env.MAIL_PORT = String(smtp.server.address().port);
  process.env.MAIL_SECURE = 'false';
  process.env.MAIL_SERVICE = '';
  process.env.MAIL_USER = 'sender@example.invalid';
  process.env.MAIL_PASSWORD = 'test-only-password';
  process.env.MANAGER_EMAIL = 'manager@example.invalid';
  process.env.KEEP_ALIVE_ENABLED = 'false';

  const originalCreateTransport = nodemailer.createTransport;
  nodemailer.createTransport = (options) => {
    assert.equal(options.host, '127.0.0.1');
    assert.equal(options.port, smtp.server.address().port);
    assert.equal(options.requireTLS, true);
    assert.equal(options.tls.rejectUnauthorized, true);
    return originalCreateTransport({ ...options, tls: { ...options.tls, ca: certificate.cert } });
  };
  t.after(() => { nodemailer.createTransport = originalCreateTransport; });

  const { app, Suggestion, SoldierOtp } = require('../server');
  await mongoose.connect(testUri, { serverSelectionTimeoutMS: 3000 });
  t.after(async () => mongoose.disconnect());

  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  let ipCounter = 1;
// עוזרת לבדיקת SMTP לשלוח בקשות JSON לשרת מקומי ולהחזיר תשובות.
  const request = (route, body, options = {}) => fetch(`${base}${route}`, {
    method: options.method || 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Forwarded-For': `127.0.1.${ipCounter++}`,
      ...options.headers
    },
    body: JSON.stringify(body)
  });
// בונה הצעת דמה עם זהות, דואר וטייטל עבור בדיקות SMTP מקומיות.
  const proposal = (idNumber, title) => ({
    classification: 'בלמ"ס',
    title,
    currentState: 'מצב קיים לבדיקה',
    proposal: 'הצעה לבדיקה',
    improvement: 'שיפור לבדיקה',
    domain: 'הדרכה',
    unit: 'תחזוקה',
    gaf: 'בדיקה',
    soldier: {
      fullName: 'מגיש בדיקה',
      idNumber,
      phone: '0501234567',
      email: `soldier${idNumber}@example.invalid`,
      rank: 'סמל',
      serviceType: 'חובה'
    }
  });

  const first = await request('/api/suggestions', proposal('111111111', 'הצעת SMTP ראשונה'));
  assert.equal(first.status, 201);
  const firstBody = await first.json();
  assert.equal(firstBody.emailSent, true);
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0].recipients, ['manager@example.invalid']);
  assert.ok(messages[0].raw.includes('Content-Type: multipart/alternative'));
  const savedFirst = await Suggestion.findOne({ id: firstBody.id }).lean();
  assert.ok(savedFirst.managerNotificationSentAt);
  assert.equal(savedFirst.managerNotificationError, '');

  rejectMessages = true;
  const failedManager = await request('/api/suggestions', proposal('222222222', 'הצעת SMTP שנייה'));
  assert.equal(failedManager.status, 201);
  const failedManagerBody = await failedManager.json();
  assert.equal(failedManagerBody.emailSent, false);
  assert.equal(failedManagerBody.emailError, 'לא ניתן לשלוח הודעת עדכון למנהל.');
  const savedFailedManager = await Suggestion.findOne({ id: failedManagerBody.id }).lean();
  assert.equal(savedFailedManager.managerNotificationSentAt, '');
  assert.ok(savedFailedManager.managerNotificationError);
  assert.ok(failedDeliveries >= 2);

  rejectMessages = false;
  const otp = await request('/api/suggestions/otp/request', { idNumber: '111111111' });
  assert.equal(otp.status, 200);
  assert.equal(messages.length, 2);
  assert.deepEqual(messages[1].recipients, ['soldier111111111@example.invalid']);
  const otpCodes = [...messages[1].raw.matchAll(/\b\d{6}\b/g)].map((match) => match[0]);
  const storedOtp = await SoldierOtp.findOne({ idNumber: '111111111' }).lean();
  const code = otpCodes.find((candidate) => crypto.createHmac('sha256', process.env.JWT_SECRET)
    .update(`111111111:soldier111111111@example.invalid:${candidate}`).digest('hex') === storedOtp.codeHash);
  assert.ok(code, 'The SMTP message must contain the code represented by the stored HMAC.');
  const otpVerification = await request('/api/suggestions/otp/verify', { idNumber: '111111111', code });
  assert.equal(otpVerification.status, 200);
  assert.deepEqual((await otpVerification.json()).map((item) => item.id), [firstBody.id]);

  rejectMessages = true;
  const otpFailure = await request('/api/suggestions/otp/request', { idNumber: '222222222' });
  assert.equal(otpFailure.status, 200);
  assert.equal(messages.length, 2);
  assert.ok(failedDeliveries >= 4);

  rejectMessages = false;
  const token = jwt.sign({ id: 'admin', username: 'admin', role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '5m' });
  const adminHeaders = {
    Cookie: `ideaForceToken=${token}; ideaForceCsrf=smtp-test-csrf`,
    'X-CSRF-Token': 'smtp-test-csrf'
  };
  const statusSuccess = await request(`/api/admin/suggestions/${firstBody.id}/status`, {
    status: 'בטיפול', note: 'עדכון ראשון'
  }, { method: 'PATCH', headers: adminHeaders });
  assert.equal(statusSuccess.status, 200);
  assert.equal((await statusSuccess.json()).emailSent, true);
  assert.equal(messages.length, 3);
  assert.deepEqual(messages[2].recipients, ['soldier111111111@example.invalid']);

  rejectMessages = false;
  const feasibility = await request(`/api/admin/suggestions/${firstBody.id}/feasibility`, {
    feasibility: 'feasible'
  }, { method: 'PATCH', headers: adminHeaders });
  assert.equal(feasibility.status, 200);

  rejectMessages = true;
  const statusFailure = await request(`/api/admin/suggestions/${firstBody.id}/status`, {
    status: 'מאושר', note: 'עדכון שני'
  }, { method: 'PATCH', headers: adminHeaders });
  assert.equal(statusFailure.status, 200);
  assert.equal((await statusFailure.json()).emailSent, false);
  const persisted = await Suggestion.findOne({ id: firstBody.id }).lean();
  assert.equal(persisted.status, 'מאושר');
  assert.equal(persisted.history.length, 4);
  assert.equal(persisted.history[1].emailSent, true);
  assert.equal(persisted.history[3].emailSent, false);
  assert.equal(persisted.history[3].emailError, 'Email delivery failed');
  assert.ok(persisted.history[3].emailAttemptedAt);

  rejectMessages = false;
  const committee = await request(`/api/admin/suggestions/${firstBody.id}/committee`, {
    displayInCommittee: true, committeeDate: '2027-01-15', committeeNote: 'שמירת הערת ועדה בלבד'
  }, { method: 'PATCH', headers: adminHeaders });
  assert.equal(committee.status, 200);
  const removedInvitation = await request(`/api/admin/suggestions/${firstBody.id}/committee-invitation`, {
    committeeDate: '2027-01-15', note: 'לא אמור לשלוח'
  }, { headers: adminHeaders });
  assert.equal(removedInvitation.status, 404);
  assert.equal(messages.length, 3);
});