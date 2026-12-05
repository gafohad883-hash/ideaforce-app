const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.JWT_SECRET = 'integration-test-secret-at-least-32-characters';
process.env.NODE_ENV = 'test';
process.env.MAIL_USER = '';
process.env.MAIL_PASSWORD = '';
process.env.MANAGER_EMAIL = '';

const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { app, Suggestion, setMailSender } = require('../server');

const sourceUri = process.env.IDEAFORCE_TEST_MONGO_URI || '';
const uriMatch = sourceUri.match(/^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/([a-zA-Z0-9_]+_test)$/);
const isLocalUri = Boolean(uriMatch);
const sourceDbName = uriMatch?.[3] || '';
const isExplicitTestDb = sourceDbName.endsWith('_test');
const testDbName = `ideaforce_api_${crypto.randomBytes(6).toString('hex')}_test`;
const testUri = isLocalUri && isExplicitTestDb
  ? sourceUri.replace(`/${sourceDbName}`, `/${testDbName}`)
  : '';
const SECRET = process.env.JWT_SECRET;
let server;
let base;
let createdSuggestionId;
let ipCounter = 0;

const payload = (overrides = {}) => ({
  classification: 'בלמ"ס',
  title: 'הצעת אינטגרציה לבדיקה',
  currentState: 'תיאור מצב קיים',
  proposal: 'תיאור הצעה',
  improvement: 'שיפור צפוי',
  domain: 'הדרכה',
  unit: 'תחזוקה',
  gaf: 'גף א',
  soldier: {
    fullName: 'חייל אינטגרציה',
    idNumber: '123456789',
    phone: '0501234567',
    email: 'integration@example.invalid',
    rank: 'סמל',
    serviceType: 'חובה'
  },
  ...overrides
});

const postJson = (route, body, options = {}) => fetch(`${base}${route}`, {
  method: options.method || 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-Forwarded-For': `127.0.0.${++ipCounter}`,
    ...(options.headers || {})
  },
  body: JSON.stringify(body)
});

test.after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
});

test('isolated MongoDB integration: validation, successful save, status/history, and mail-failure record', {
  skip: !sourceUri && 'Set IDEAFORCE_TEST_MONGO_URI to a local URI whose database name ends in _test.'
}, async (t) => {
  if (!isLocalUri || !isExplicitTestDb || !testUri) {
    throw new Error('Refusing database test: URI must point to localhost/127.0.0.1 and a database ending in _test.');
  }

  await mongoose.connect(testUri, { serverSelectionTimeoutMS: 3000 });
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  setMailSender(async () => ({ success: true, error: '' }));

  await t.test('reject invalid public proposal with 400 and no database write', async () => {
    const before = await Suggestion.countDocuments();
    const invalid = [
      payload({ title: '' }),
      payload({ classification: 'סודי' }),
      payload({ domain: 'not-allowed' }),
      payload({ unit: 'not-allowed' }),
      payload({ soldier: { ...payload().soldier, idNumber: '12345678' } }),
      payload({ soldier: { ...payload().soldier, phone: 'abc' } }),
      payload({ soldier: { ...payload().soldier, email: 'invalid' } })
    ];

    for (const body of invalid) {
      const response = await postJson('/api/suggestions', body);
      assert.equal(response.status, 400);
      assert.ok((await response.json()).error);
    }

    assert.equal(await Suggestion.countDocuments(), before);
  });

  await t.test('save valid proposal and duplicate without rejecting either', async () => {
    const firstResponse = await postJson('/api/suggestions', payload());
    assert.equal(firstResponse.status, 201);
    const first = await firstResponse.json();
    createdSuggestionId = first.id;
    assert.equal(first.status, 'בהמתנה');
    assert.equal(first.classification, 'בלמ"ס');
    assert.equal(first.soldier.idNumber, '123456789');
    assert.equal(first.history.length, 1);

    const secondResponse = await postJson('/api/suggestions', payload({
      soldier: { ...payload().soldier, idNumber: '987654321', phone: '0507654321', email: 'other@example.invalid' }
    }));
    assert.equal(secondResponse.status, 201);
    const second = await secondResponse.json();
    assert.equal(second.isDuplicate, true);
    assert.equal(second.duplicateReviewStatus, 'suspected');
    assert.equal(second.status, 'בהמתנה');
    assert.equal(await Suggestion.countDocuments(), 2);
  });

  await t.test('valid admin status change persists new status and history; mail failure is recorded', async () => {
    const token = jwt.sign({ id: 'test-admin', username: 'test-admin', role: 'admin' }, SECRET, { expiresIn: '5m' });
    const headers = {
      Cookie: `ideaForceToken=${token}; ideaForceCsrf=integration-csrf`,
      'X-CSRF-Token': 'integration-csrf'
    };
    const statusResponse = await postJson(`/api/admin/suggestions/${createdSuggestionId}/status`, {
      status: 'בטיפול', note: 'הערת אינטגרציה'
    }, { method: 'PATCH', headers });
    assert.equal(statusResponse.status, 200);
    assert.equal((await statusResponse.json()).emailSent, true);

    setMailSender(async () => ({ success: false, error: 'simulated mail outage' }));
    const failureResponse = await postJson(`/api/admin/suggestions/${createdSuggestionId}/status`, {
      status: 'מאושר', note: 'עדכון שני'
    }, { method: 'PATCH', headers });
    assert.equal(failureResponse.status, 200);
    const failureBody = await failureResponse.json();
    assert.equal(failureBody.emailSent, false);
    assert.equal(failureBody.emailError, 'לא ניתן היה לשלוח את הודעת הדוא״ל למגיש.');

    const persisted = await Suggestion.findOne({ id: createdSuggestionId }).lean();
    assert.equal(persisted.status, 'מאושר');
    assert.equal(persisted.history.length, 3);
    assert.equal(persisted.history[1].note, 'הערת אינטגרציה');
    assert.equal(persisted.history[1].emailSent, true);
    assert.equal(persisted.history[2].note, 'עדכון שני');
    assert.equal(persisted.history[2].emailSent, false);
    assert.equal(persisted.history[2].emailError, 'Email delivery failed');
    assert.ok(persisted.history[2].emailAttemptedAt);
    assert.equal(persisted.statusNotificationError, 'Email delivery failed');
    assert.ok(persisted.statusNotificationAttemptedAt);
  });

  await t.test('committee can be enabled before setting a date', async () => {
    const token = jwt.sign({ id: 'test-admin', username: 'test-admin', role: 'admin' }, SECRET, { expiresIn: '5m' });
    const response = await postJson(`/api/admin/suggestions/${createdSuggestionId}/committee`, {
      displayInCommittee: true, committeeDate: ''
    }, {
      method: 'PATCH',
      headers: { Cookie: `ideaForceToken=${token}; ideaForceCsrf=integration-csrf`, 'X-CSRF-Token': 'integration-csrf' }
    });
    assert.equal(response.status, 200);
    const saved = await Suggestion.findOne({ id: createdSuggestionId }).lean();
    assert.equal(saved.displayInCommittee, true);
    assert.equal(saved.committeeDate, '');
    assert.equal(saved.history.length, 4);
  });

});
