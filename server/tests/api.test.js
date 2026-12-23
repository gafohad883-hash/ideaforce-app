process.env.JWT_SECRET = 'test-secret-that-is-at-least-32-characters-long';
process.env.NODE_ENV = 'test';
// Prevent any real SMTP setup from the developer's .env during tests.
process.env.MAIL_USER = '';
process.env.MAIL_PASSWORD = '';
process.env.MANAGER_EMAIL = 'manager@example.invalid';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const jwt = require('jsonwebtoken');

const { app, Suggestion, Admin, SoldierOtp, setMailSender } = require('../server');
const { hashPassword } = require('../auth');
const suggestionNumbers = require('../suggestion-numbers');

const SECRET = process.env.JWT_SECRET;
const CSRF = 'csrf-token-for-tests';

const DATA = [
  { id: '2026-001', title: 'A', soldier: { idNumber: '111111111', phone: '0501111111', email: 'a@example.invalid' } },
  { id: '2026-002', title: 'B', soldier: { idNumber: '222222222', phone: '0502222222', email: 'b@example.invalid' } },
  { id: '2026-003', title: 'C (same ID, other email)', soldier: { idNumber: '111111111', phone: '0501111111', email: 'other@example.invalid' } },
  { id: '2025-004', title: 'Legacy no email', soldier: { idNumber: '333333333', phone: '0503333333' } },
  { id: '2025-005', title: 'Legacy bad email', soldier: { idNumber: '555555555', phone: '0505555555', email: 'not-an-email' } }
];

// Stub DB access; the stub honours the exact-match query so cross-user leaks would be visible.
Suggestion.find = (query = {}) => {
  const rows = DATA.filter((row) => Object.entries(query).every(([key, value]) => {
    const actual = key.split('.').reduce((obj, part) => obj?.[part], row);
    return actual === value;
  }));
  return { sort: async () => rows, then: (resolve) => resolve(rows) };
};
Suggestion.findOne = async () => null;

// In-memory stand-in for the OTP collection (real collection is exercised in the isolated E2E run).
let otpStore = [];
// עוזרת לבדיקות לאמת שהפריטים מקבילים לשאילתה, כולל גיבורים вложים ו-$gte.
const matches = (item, query) => Object.entries(query).every(([key, cond]) => {
  if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
    if ('$gte' in cond) return item[key] >= cond.$gte;
    if ('$gt' in cond) return item[key] > cond.$gt;
  }
  return item[key] === cond;
});
SoldierOtp.find = async (query) => otpStore.filter((item) => matches(item, query));
SoldierOtp.updateMany = async (query, update) => {
  otpStore.filter((item) => matches(item, query)).forEach((item) => Object.assign(item, update.$set));
};
SoldierOtp.create = async (doc) => {
  const item = { attempts: 0, usedAt: null, createdAt: new Date(), ...doc, save: async () => {} };
  otpStore.push(item);
  return item;
};

let sentMail = [];
let mailShouldFail = false;
setMailSender(async (mail) => {
  if (mailShouldFail) return { success: false, error: 'smtp down' };
  sentMail.push(mail);
  return { success: true, error: '' };
});

// מאפסת מערכי בדיקה של OTP ומייל לפני כל תרחיש, ללא מסד אמיתי.
const resetOtpState = () => {
  otpStore = [];
  sentMail = [];
  mailShouldFail = false;
};
// מוצאת את הקוד בן שש ספרות מהודעת המייל האחרונה באוסף הבדיקה.
const lastCode = () => sentMail[sentMail.length - 1].text.match(/\b\d{6}\b/)[0];

let ipCounter = 0;
// מריצה בקשת POST JSON לשרת בדיקה ומחזירה Response. מקבלת נתיב, גוף וכותרות אופציונליות.
const postJson = (route, body, headers = {}) => fetch(`${base}${route}`, {
  method: 'POST',
  // Distinct client IP per call keeps the per-IP rate limiters out of the way (trust proxy is on).
  headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.0.0.${++ipCounter}`, ...headers },
  body: JSON.stringify(body)
});

let server;
let base;

test.before(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => server.close());

// בונה JWT בדיקה עם payload מנהל/תפקיד לפי פרמטרים. אינה משתמשת בסיסמה או במסד.
const adminToken = (overrides = {}, options = { expiresIn: '1h' }) => jwt.sign(
  { id: '1', username: 'admin', role: 'admin', ...overrides }, SECRET, options
);

// מייצרת מחרוזת Cookie משולבת לאישור התחברות ו-CSRF לבדיקות HTTP.
const authCookie = (token) => `ideaForceToken=${token}; ideaForceCsrf=${CSRF}`;

test('admin list without login returns 401', async () => {
  const res = await fetch(`${base}/api/admin/suggestions`);
  assert.equal(res.status, 401);
});

test('logged-in non-admin role returns 403', async () => {
  const res = await fetch(`${base}/api/admin/suggestions`, {
    headers: { Cookie: authCookie(adminToken({ role: 'viewer' })) }
  });
  assert.equal(res.status, 403);
});

test('expired JWT returns 401', async () => {
  const res = await fetch(`${base}/api/admin/suggestions`, {
    headers: { Cookie: authCookie(adminToken({}, { expiresIn: -10 })) }
  });
  assert.equal(res.status, 401);
});

test('JWT signed with another secret returns 401', async () => {
  const forged = jwt.sign({ id: '1', username: 'admin', role: 'admin' }, 'other-secret-other-secret-other-secret');
  const res = await fetch(`${base}/api/admin/suggestions`, { headers: { Cookie: authCookie(forged) } });
  assert.equal(res.status, 401);
});

test('valid admin can list suggestions', async () => {
  const res = await fetch(`${base}/api/admin/suggestions`, {
    headers: { Cookie: authCookie(adminToken()) }
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).length, DATA.length);
});

// מחזירה payload תקין להצעת בדיקה עם נתונים פיקטיביים בלבד.
const validSuggestionPayload = () => ({
  classification: 'בלמ"ס',
  title: 'הצעת בדיקה תקינה',
  currentState: 'תיאור מצב קיים',
  proposal: 'תיאור ההצעה',
  improvement: 'שיפור צפוי',
  domain: 'הדרכה',
  unit: 'תחזוקה',
  gaf: 'גף א',
  soldier: {
    fullName: 'חייל בדיקה',
    idNumber: '123456789',
    phone: '0501234567',
    email: 'soldier@example.invalid',
    rank: 'סמל',
    serviceType: 'חובה'
  }
});

test('public suggestion rejects missing, malformed, oversized, and disallowed input before database access', async () => {
  const valid = validSuggestionPayload();
  const invalidPayloads = [
    { ...valid, title: '' },
    { ...valid, classification: 'סודי' },
    { ...valid, domain: 'לא קיים' },
    { ...valid, unit: 'לא קיים' },
    { ...valid, soldier: { ...valid.soldier, idNumber: '12345678' } },
    { ...valid, soldier: { ...valid.soldier, phone: 'abcdefghij' } },
    { ...valid, soldier: { ...valid.soldier, email: 'bad-email' } },
    { ...valid, title: 'x'.repeat(201) },
    { ...valid, soldier: { ...valid.soldier, idNumber: { $ne: '' } } },
    { ...valid, soldier: { ...valid.soldier, soldierName: { $ne: '' } } },
    { ...valid, unexpected: 'field' }
  ];

  for (const payload of invalidPayloads) {
    const res = await postJson('/api/suggestions', payload);
    assert.equal(res.status, 400, JSON.stringify(payload));
    assert.ok((await res.json()).error);
  }
});

test('public suggestion rejects an attachment larger than 5 MiB', async () => {
  const form = new FormData();
  form.append('payload', JSON.stringify(validSuggestionPayload()));
  form.append('attachment', new Blob([Buffer.alloc(5 * 1024 * 1024 + 1)], { type: 'application/pdf' }), 'large.pdf');
  const response = await fetch(`${base}/api/suggestions`, { method: 'POST', body: form });
  assert.equal(response.status, 413);
  assert.ok((await response.json()).error);
});

test('admin update routes reject disallowed values and wrong types with 400', async () => {
  const cookie = authCookie(adminToken());
  const headers = { Cookie: cookie, 'X-CSRF-Token': CSRF };
  const cases = [
    ['/api/admin/suggestions/2026-001/status', { status: 'new' }],
    ['/api/admin/suggestions/2026-001/status', { status: 'מאושר', note: { $ne: '' } }],
    ['/api/admin/suggestions/2026-001/status', { status: 'מאושר', note: 'x'.repeat(2001) }],
    ['/api/admin/suggestions/2026-001/feasibility', { feasibility: 'unknown' }],
    ['/api/admin/suggestions/2026-001/committee', { displayInCommittee: 'false' }],
    ['/api/admin/suggestions/2026-001/committee', { displayInCommittee: true, committeeDate: 'not-a-date' }],
    ['/api/admin/suggestions/2026-001/committee', { displayInCommittee: true, committeeDate: '2026-02-31' }],
    ['/api/admin/suggestions/2026-001/committee', { displayInCommittee: true, committeeNote: { $ne: '' } }],
    ['/api/admin/suggestions/2026-001/duplicate-review', { reviewStatus: 'auto_reject' }],
    ['/api/admin/suggestions/2026-001/duplicate-review', { reviewStatus: 'not_duplicate', reviewNote: { $ne: '' } }]
  ];

  for (const [route, body] of cases) {
    const res = await fetch(`${base}${route}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.0.0.${++ipCounter}`, ...headers },
      body: JSON.stringify(body)
    });
    assert.equal(res.status, 400, `${route}: ${JSON.stringify(body)}`);
    assert.ok((await res.json()).error);
  }
  const empty = await fetch(`${base}/api/admin/suggestions/2026-001/status`, {
    method: 'PATCH',
    headers
  });
  assert.equal(empty.status, 400);
});

test('mutating admin routes reject missing and wrong CSRF with 403, unauthenticated with 401', async () => {
  const url = `${base}/api/admin/suggestions/2026-001/status`;
  const init = (headers) => ({
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ status: 'בטיפול' })
  });

  assert.equal((await fetch(url, init({}))).status, 401);
  assert.equal((await fetch(url, init({ Cookie: authCookie(adminToken()) }))).status, 403);
  assert.equal((await fetch(url, init({ Cookie: authCookie(adminToken()), 'X-CSRF-Token': 'wrong' }))).status, 403);
  // Correct CSRF passes the guards and reaches the handler (stub finds nothing -> 404).
  assert.equal((await fetch(url, init({ Cookie: authCookie(adminToken()), 'X-CSRF-Token': CSRF }))).status, 404);
});

test('committee invitation endpoint is unavailable', async () => {
  const headers = { 'Content-Type': 'application/json', Cookie: authCookie(adminToken()), 'X-CSRF-Token': CSRF };
  const response = await fetch(`${base}/api/admin/suggestions/2026-001/committee-invitation`, { method: 'POST', headers, body: '{}' });
  assert.equal(response.status, 404);
});

test('approval and committee display require a feasibility decision', async () => {
  const cookie = authCookie(adminToken());
  const headers = { Cookie: cookie, 'X-CSRF-Token': CSRF, 'Content-Type': 'application/json' };
  const originalFindOne = Suggestion.findOne;
  try {
    Suggestion.findOne = async () => ({ id: '2026-001', feasibility: 'undetermined', status: 'בהמתנה', history: [], save: async () => {} });
    const approval = await fetch(`${base}/api/admin/suggestions/2026-001/status`, { method: 'PATCH', headers, body: JSON.stringify({ status: 'מאושר' }) });
    assert.equal(approval.status, 409);
    const committee = await fetch(`${base}/api/admin/suggestions/2026-001/committee`, { method: 'PATCH', headers, body: JSON.stringify({ displayInCommittee: true, committeeDate: '2027-01-15', committeeNote: '' }) });
    assert.equal(committee.status, 409);
    Suggestion.findOne = async () => ({ id: '2026-001', feasibility: 'feasible', status: 'בהמתנה', history: [], save: async () => {} });
    const allowedApproval = await fetch(`${base}/api/admin/suggestions/2026-001/status`, { method: 'PATCH', headers, body: JSON.stringify({ status: 'מאושר' }) });
    assert.equal(allowedApproval.status, 200);
  } finally {
    Suggestion.findOne = originalFindOne;
  }
});

test('delete without auth returns 401', async () => {
  const res = await fetch(`${base}/api/admin/suggestions/2026-001`, { method: 'DELETE' });
  assert.equal(res.status, 401);
});

test('old unauthenticated admin routes are gone', async () => {
  const res = await fetch(`${base}/api/suggestions/2026-001/status`, { method: 'PATCH' });
  assert.notEqual(res.status, 200);
  const del = await fetch(`${base}/api/suggestions/2026-001`, { method: 'DELETE' });
  assert.notEqual(del.status, 200);
});

test('login: wrong password 401, correct password sets HttpOnly cookie and hides hash', async () => {
  const passwordHash = await hashPassword('Correct-Password-1');
  Admin.findOne = async () => ({
    _id: 'abc', username: 'admin', role: 'admin', passwordHash, failedAttempts: 0, lockedUntil: null,
    save: async () => {}
  });
  const login = (password) => fetch(`${base}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password })
  });

  assert.equal((await login('nope')).status, 401);

  const ok = await login('Correct-Password-1');
  assert.equal(ok.status, 200);
  const cookies = ok.headers.getSetCookie();
  assert.ok(cookies.some((c) => c.startsWith('ideaForceToken=') && /HttpOnly/i.test(c)));
  assert.ok(!JSON.stringify(await ok.json()).includes(passwordHash));
});

test('login rejects malformed and oversized credentials with 400 before querying admins', async () => {
  for (const body of [
    { username: { $ne: '' }, password: 'pass' },
    { username: 'admin', password: 'x'.repeat(257) },
    { username: 'admin', password: 'pass', role: 'admin' }
  ]) {
    const res = await postJson('/api/admin/login', body);
    assert.equal(res.status, 400);
    assert.ok((await res.json()).error);
  }
});

test('public suggestion response masks SMTP configuration errors', async () => {
  const originalNextSuggestionId = suggestionNumbers.nextSuggestionId;
  const originalSave = Suggestion.prototype.save;
  suggestionNumbers.nextSuggestionId = async () => '2026-001';
  Suggestion.prototype.save = async function save() { this.id = '2026-001'; this._id = 'test-id'; };
  mailShouldFail = true;
  try {
    const response = await postJson('/api/suggestions', validSuggestionPayload());
    assert.equal(response.status, 201);
    const result = await response.json();
    assert.equal(result.emailError, 'לא ניתן לשלוח הודעת עדכון למנהל.');
    assert.ok(!JSON.stringify(result).includes('smtp down'));
    assert.ok(!JSON.stringify(result).includes('manager@example.invalid'));
  } finally {
    suggestionNumbers.nextSuggestionId = originalNextSuggestionId;
    Suggestion.prototype.save = originalSave;
    mailShouldFail = false;
  }
});

test('logout clears auth and CSRF cookies and session is no longer valid without them', async () => {
  const res = await fetch(`${base}/api/admin/logout`, { method: 'POST' });
  assert.equal(res.status, 200);
  const cookies = res.headers.getSetCookie();
  for (const name of ['ideaForceToken', 'ideaForceCsrf']) {
    const cookie = cookies.find((c) => c.startsWith(`${name}=`));
    assert.ok(cookie, `${name} should be cleared`);
    assert.match(cookie, /Expires=Thu, 01 Jan 1970/);
  }

  const session = await fetch(`${base}/api/admin/session`);
  assert.equal(session.status, 401);
});

test('OTP request: identical reply for unknown ID, known ID, and IDs without a usable email', async () => {
  resetOtpState();
  const replies = [];
  for (const idNumber of ['999999999', '111111111', '333333333', '555555555']) {
    const res = await postJson('/api/suggestions/otp/request', { idNumber });
    assert.equal(res.status, 200);
    replies.push(await res.text());
    otpStore = [];
  }
  assert.equal(new Set(replies).size, 1);
  assert.ok(!replies[0].includes('example.invalid'));
});

test('OTP is mailed only to the saved address, 6 digits, stored hashed, never in the response', async () => {
  resetOtpState();
  const res = await postJson('/api/suggestions/otp/request', { idNumber: '111111111' });
  assert.equal(res.status, 200);
  assert.ok(!(await res.text()).match(/\d{6}/));
  assert.deepEqual(sentMail.map((m) => m.to).sort(), ['a@example.invalid', 'other@example.invalid']);
  const code = lastCode();
  assert.match(code, /^\d{6}$/);
  assert.ok(otpStore.every((item) => !JSON.stringify(item).includes(code) && /^[0-9a-f]{64}$/.test(item.codeHash)));
});

test('IDs with no email or an invalid email send nothing', async () => {
  resetOtpState();
  for (const idNumber of ['333333333', '555555555']) {
    assert.equal((await postJson('/api/suggestions/otp/request', { idNumber })).status, 200);
  }
  assert.equal(sentMail.length, 0);
  assert.equal(otpStore.length, 0);
});

test('correct code returns only suggestions tied to that email; code is single use', async () => {
  resetOtpState();
  await postJson('/api/suggestions/otp/request', { idNumber: '111111111' });
  const mailToA = sentMail.find((m) => m.to === 'a@example.invalid');
  const code = mailToA.text.match(/\b\d{6}\b/)[0];

  const ok = await postJson('/api/suggestions/otp/verify', { idNumber: '111111111', code });
  assert.equal(ok.status, 200);
  assert.deepEqual((await ok.json()).map((s) => s.id), ['2026-001']);

  const replay = await postJson('/api/suggestions/otp/verify', { idNumber: '111111111', code });
  assert.equal(replay.status, 401);
});

test('a code cannot be used to read another person\'s suggestions', async () => {
  resetOtpState();
  await postJson('/api/suggestions/otp/request', { idNumber: '111111111' });
  const code = sentMail.find((m) => m.to === 'a@example.invalid').text.match(/\b\d{6}\b/)[0];

  const res = await postJson('/api/suggestions/otp/verify', { idNumber: '222222222', code });
  assert.equal(res.status, 401);
  assert.ok(!(await res.text()).includes('2026-002'));
});

test('verification locks after 5 wrong attempts, even with the right code', async () => {
  resetOtpState();
  await postJson('/api/suggestions/otp/request', { idNumber: '222222222' });
  const code = lastCode();
  const wrong = code === '000000' ? '000001' : '000000';
  for (let i = 0; i < 5; i++) {
    assert.equal((await postJson('/api/suggestions/otp/verify', { idNumber: '222222222', code: wrong })).status, 401);
  }
  assert.equal((await postJson('/api/suggestions/otp/verify', { idNumber: '222222222', code })).status, 429);
});

test('expired code is rejected', async () => {
  resetOtpState();
  await postJson('/api/suggestions/otp/request', { idNumber: '222222222' });
  const code = lastCode();
  otpStore.forEach((item) => { item.expiresAt = new Date(Date.now() - 1000); });
  assert.equal((await postJson('/api/suggestions/otp/verify', { idNumber: '222222222', code })).status, 401);
});

test('a second request within the cooldown does not send another code', async () => {
  resetOtpState();
  await postJson('/api/suggestions/otp/request', { idNumber: '222222222' });
  await postJson('/api/suggestions/otp/request', { idNumber: '222222222' });
  assert.equal(sentMail.length, 1);
});

test('mail delivery failure still returns the generic reply', async () => {
  resetOtpState();
  mailShouldFail = true;
  const res = await postJson('/api/suggestions/otp/request', { idNumber: '222222222' });
  assert.equal(res.status, 200);
  assert.ok(!(await res.text()).includes('smtp'));
});

test('OTP routes reject malformed and operator input with 400', async () => {
  for (const [route, body] of [
    ['/api/suggestions/otp/request', { idNumber: { $ne: '' } }],
    ['/api/suggestions/otp/request', { idNumber: '12' }],
    ['/api/suggestions/otp/verify', { idNumber: '111111111', code: { $ne: '' } }],
    ['/api/suggestions/otp/verify', { idNumber: '111111111', code: '12' }]
  ]) {
    assert.equal((await postJson(route, body)).status, 400);
  }
});

test('old phone-based lookup endpoint is gone', async () => {
  const res = await postJson('/api/suggestions/lookup', { idNumber: '111111111', phone: '0501111111' });
  assert.ok(!(await res.text()).includes('2026-001'));
});

test('ID-only listing endpoint no longer leaks suggestions', async () => {
  const res = await fetch(`${base}/api/suggestions?searchId=111111111`);
  const text = await res.text();
  assert.ok(!text.includes('2026-001'));
});

test('same-origin POST is allowed, foreign Origin is rejected with 403', async () => {
  resetOtpState();
  const post = (origin) => postJson('/api/suggestions/otp/request', { idNumber: '999999999' }, { Origin: origin });

  assert.equal((await post(base)).status, 200);
  assert.equal((await post('https://evil.example')).status, 403);
});

test('server refuses to start when JWT_SECRET is missing', () => {
  const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, JWT_SECRET: '' },
    encoding: 'utf8'
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /JWT_SECRET/);
});
