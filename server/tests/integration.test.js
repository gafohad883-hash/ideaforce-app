const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { PDFDocument } = require('pdf-lib');
const yazl = require('yazl');
const { Document, Packer, Paragraph } = require('docx');

process.env.JWT_SECRET = 'integration-test-secret-at-least-32-characters';
process.env.NODE_ENV = 'test';
process.env.MAIL_USER = '';
process.env.MAIL_PASSWORD = '';
process.env.MANAGER_EMAIL = '';

const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { app, Suggestion, Admin, AdminAudit, setMailSender } = require('../server');
const suggestionNumbers = require('../suggestion-numbers');
const { hashPassword } = require('../auth');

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

// בונה דוגמת DOCX מזויפת לבדיקה תקינות קובץ; מחזירה Promise של Buffer ויוצרת קובץ רק בזיכרון.
function makeInvalidDocx() {
  return new Promise((resolve, reject) => {
    const zip = new yazl.ZipFile();
    const chunks = [];
    zip.outputStream.on('data', (chunk) => chunks.push(chunk));
    zip.outputStream.on('error', reject);
    zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
    zip.addBuffer(Buffer.from('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/not-a-word-document"/></Types>'), '[Content_Types].xml');
    zip.addBuffer(Buffer.from('<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document>'), 'word/document.xml');
    zip.end();
  });
}

// מחזירה payload הצעה פיקטיבית עם אפשרות לעקוף שדות לבדיקה ספציפית.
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

// מריצה בקשת JSON לשרת אינטגרציה מקומי ומחזירה Response עבור בדיקות מסד ומייל.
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

  await t.test('two separately provisioned demo admins can log in independently', async () => {
    const firstHash = await hashPassword('Test-Account-A-Password');
    const secondHash = await hashPassword('Test-Account-B-Password');
    await Admin.create([{ username: 'test-admin-a', passwordHash: firstHash }, { username: 'test-admin-b', passwordHash: secondHash }]);
    for (const [username, password] of [['test-admin-a', 'Test-Account-A-Password'], ['test-admin-b', 'Test-Account-B-Password']]) {
      const login = await postJson('/api/admin/login', { username, password });
      assert.equal(login.status, 200);
      const cookie = login.headers.getSetCookie().map((entry) => entry.split(';')[0]).join('; ');
      const session = await fetch(`${base}/api/admin/session`, { headers: { Cookie: cookie } });
      assert.equal(session.status, 200);
      assert.equal((await session.json()).user.username, username);
    }
    const wrongPassword = await postJson('/api/admin/login', { username: 'test-admin-a', password: 'Wrong-Test-Password' });
    assert.equal(wrongPassword.status, 401);
  });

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

    const feasibleDecision = await postJson(`/api/admin/suggestions/${createdSuggestionId}/feasibility`, { feasibility: 'feasible' }, { method: 'PATCH', headers });
    assert.equal(feasibleDecision.status, 200);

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
    assert.equal(persisted.history.length, 4);
    assert.equal(persisted.history[1].note, 'הערת אינטגרציה');
    assert.equal(persisted.history[1].actorUsername, 'test-admin');
    assert.equal(persisted.history[1].emailSent, true);
    assert.equal(persisted.history[2].note, 'החלטת ישימות: ישימה');
    assert.equal(persisted.history[3].note, 'עדכון שני');
    assert.equal(persisted.history[3].emailSent, false);
    assert.equal(persisted.history[3].emailError, 'Email delivery failed');
    assert.ok(persisted.history[3].emailAttemptedAt);
    assert.equal(persisted.statusNotificationError, 'Email delivery failed');
    assert.ok(persisted.statusNotificationAttemptedAt);

    const noNoteResponse = await postJson(`/api/admin/suggestions/${createdSuggestionId}/status`, {
      status: 'נדחה'
    }, { method: 'PATCH', headers });
    assert.equal(noNoteResponse.status, 200);
    const refreshedResponse = await fetch(`${base}/api/admin/suggestions`, { headers });
    assert.equal(refreshedResponse.status, 200);
    const refreshed = (await refreshedResponse.json()).find((item) => item.id === createdSuggestionId);
    assert.equal(refreshed.status, 'נדחה');
    assert.equal(refreshed.history[1].note, 'הערת אינטגרציה');
    assert.equal(refreshed.history[4].note, 'עדכון מנהל');
  });

  await t.test('concurrent submissions use unique year-based IDs and never reuse a deleted ID', async () => {
    setMailSender(async () => ({ success: true, error: '' }));
    const year = String(new Date().getFullYear());
    const legacyId = `${year}-090`;
    await Suggestion.create({ id: legacyId, title: 'Legacy fixture', status: 'בהמתנה', history: [] });
    const responses = await Promise.all(Array.from({ length: 8 }, (_, index) => postJson('/api/suggestions', payload({ title: `Parallel fixture ${index}` }))));
    assert.ok(responses.every((response) => response.status === 201));
    const created = await Promise.all(responses.map((response) => response.json()));
    const numbers = created.map((item) => item.id);
    assert.equal(new Set(numbers).size, numbers.length);
    assert.ok(numbers.every((id) => id.startsWith(`${year}-`) && Number(id.slice(5)) > 90));
    const highest = numbers.reduce((first, second) => Number(first.slice(5)) > Number(second.slice(5)) ? first : second);
    const token = jwt.sign({ id: 'test-admin', username: 'test-admin', role: 'admin' }, SECRET, { expiresIn: '5m' });
    const headers = { Cookie: `ideaForceToken=${token}; ideaForceCsrf=integration-csrf`, 'X-CSRF-Token': 'integration-csrf' };
    const removed = await fetch(`${base}/api/admin/suggestions/${highest}`, { method: 'DELETE', headers });
    assert.equal(removed.status, 200);
    const deleteAudit = await AdminAudit.findOne({ suggestionId: highest }).lean();
    assert.equal(deleteAudit.actorUsername, 'test-admin');
    assert.equal(deleteAudit.action, 'delete-suggestion');
    const next = await postJson('/api/suggestions', payload({ title: 'After deletion fixture' }));
    assert.equal(next.status, 201);
    assert.ok(Number((await next.json()).id.slice(5)) > Number(highest.slice(5)));
    assert.equal((await Suggestion.findOne({ id: legacyId }).lean()).title, 'Legacy fixture');
    const nextYear = Number(year) + 1;
    assert.equal(await suggestionNumbers.nextSuggestionId(Suggestion, new Date(nextYear, 0, 1)), `${nextYear}-001`);
  });

  await t.test('committee can be enabled only after feasibility is decided', async () => {
    const token = jwt.sign({ id: 'test-admin', username: 'test-admin', role: 'admin' }, SECRET, { expiresIn: '5m' });
    await postJson(`/api/admin/suggestions/${createdSuggestionId}/feasibility`, { feasibility: 'undetermined' }, { method: 'PATCH', headers: { Cookie: `ideaForceToken=${token}; ideaForceCsrf=integration-csrf`, 'X-CSRF-Token': 'integration-csrf' } });

    const blocked = await postJson(`/api/admin/suggestions/${createdSuggestionId}/committee`, {
      displayInCommittee: true, committeeDate: ''
    }, {
      method: 'PATCH',
      headers: { Cookie: `ideaForceToken=${token}; ideaForceCsrf=integration-csrf`, 'X-CSRF-Token': 'integration-csrf' }
    });
    assert.equal(blocked.status, 409);

    await postJson(`/api/admin/suggestions/${createdSuggestionId}/feasibility`, { feasibility: 'feasible' }, { method: 'PATCH', headers: { Cookie: `ideaForceToken=${token}; ideaForceCsrf=integration-csrf`, 'X-CSRF-Token': 'integration-csrf' } });
    await postJson(`/api/admin/suggestions/${createdSuggestionId}/feasibility`, { feasibility: 'feasible' }, { method: 'PATCH', headers: { Cookie: `ideaForceToken=${token}; ideaForceCsrf=integration-csrf`, 'X-CSRF-Token': 'integration-csrf' } });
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
    assert.ok(saved.history.some((entry) => entry.note.includes('הצגה בוועדת ייעול')));
  });

  await t.test('feasibility and committee details survive reload without invitation mail', async () => {
    const token = jwt.sign({ id: 'test-admin', username: 'test-admin', role: 'admin' }, SECRET, { expiresIn: '5m' });
    const headers = { Cookie: `ideaForceToken=${token}; ideaForceCsrf=integration-csrf`, 'X-CSRF-Token': 'integration-csrf' };
    const before = await Suggestion.findOne({ id: createdSuggestionId }).lean();
    const existingHistoryCount = before.history.length;
    const feasibility = await postJson(`/api/admin/suggestions/${createdSuggestionId}/feasibility`, { feasibility: 'feasible' }, { method: 'PATCH', headers });
    assert.equal(feasibility.status, 200);
    const committee = await postJson(`/api/admin/suggestions/${createdSuggestionId}/committee`, { displayInCommittee: true, committeeDate: '2027-01-15', committeeNote: 'נא להגיע בזמן' }, { method: 'PATCH', headers });
    assert.equal(committee.status, 200);
    const duplicate = await postJson(`/api/admin/suggestions/${createdSuggestionId}/duplicate-review`, { reviewStatus: 'not_duplicate', reviewNote: 'בדיקה אנושית' }, { method: 'PATCH', headers });
    assert.equal(duplicate.status, 200);
    const invitation = await postJson(`/api/admin/suggestions/${createdSuggestionId}/committee-invitation`, { committeeDate: '2027-01-15', note: 'הערה לשמירה בלבד' }, { headers });
    assert.equal(invitation.status, 404);
    const refreshed = (await (await fetch(`${base}/api/admin/suggestions`, { headers })).json()).find((item) => item.id === createdSuggestionId);
    assert.equal(refreshed.feasibility, 'feasible');
    assert.equal(refreshed.committeeNote, 'נא להגיע בזמן');
    assert.equal(refreshed.committeeDate, '2027-01-15');
    assert.equal(refreshed.history.find((entry) => entry.note === 'החלטת ישימות: ישימה').actorUsername, 'test-admin');
    assert.equal(refreshed.history.find((entry) => entry.note.includes('הערת ועדה')).actorUsername, 'test-admin');
    assert.equal(refreshed.history.find((entry) => entry.note.includes('Duplicate review')).actorUsername, 'test-admin');
    assert.equal(refreshed.history.length, existingHistoryCount + 3);
    assert.ok(refreshed.history.some((entry) => entry.note === 'החלטת ישימות: ישימה'));
    assert.ok(refreshed.history.some((entry) => entry.note.includes('הערת ועדה: נא להגיע בזמן')));
  });

  await t.test('attachment validation, authorized download, and retry idempotency', async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage();
    const pdfBytes = Buffer.from(await pdf.save());
    const docxBytes = await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph('DOCX test content')] }] }));
    const invalidDocx = await makeInvalidDocx();
    const before = await Suggestion.countDocuments();
    const submit = (body, bytes, filename, key) => {
      const form = new FormData();
      form.append('payload', JSON.stringify(body));
      if (bytes) form.append('attachment', new Blob([bytes]), filename);
      return fetch(`${base}/api/suggestions`, { method: 'POST', headers: { 'Idempotency-Key': key }, body: form });
    };

    for (const [bytes, filename] of [[Buffer.from('bad'), 'bad.exe'], [Buffer.from('bad'), 'bad.pdf'], [Buffer.from('PK\u0003\u0004bad'), 'bad.docx'], [invalidDocx, 'forged.docx']]) {
      const response = await submit(payload(), bytes, filename, crypto.randomUUID());
      assert.equal(response.status, 400);
      assert.ok((await response.json()).error);
    }
    assert.equal(await Suggestion.countDocuments(), before);

    const key = crypto.randomUUID();
    const pdfResponse = await submit(payload({ title: 'PDF test' }), pdfBytes, 'test.pdf', key);
    assert.equal(pdfResponse.status, 201);
    const pdfResult = await pdfResponse.json();
    assert.equal(pdfResult.attachment.filename, 'test.pdf');
    assert.equal(pdfResult.attachment.data, undefined);

    const retry = await submit(payload({ title: 'PDF test' }), pdfBytes, 'test.pdf', key);
    assert.equal(retry.status, 201);
    assert.equal((await retry.json())._id, pdfResult._id);
    const altered = await submit(payload({ title: 'Different content' }), pdfBytes, 'test.pdf', key);
    assert.equal(altered.status, 409);

    const docxResponse = await submit(payload({ title: 'DOCX test' }), docxBytes, 'מסמך.docx', crypto.randomUUID());
    assert.equal(docxResponse.status, 201);
    const docxResult = await docxResponse.json();
    assert.equal(docxResult.attachment.filename, 'מסמך.docx');
    assert.equal(docxResult.attachment.contentType, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    assert.equal(await Suggestion.countDocuments(), before + 2);

    const downloadPath = `${base}/api/admin/suggestions/${pdfResult._id}/attachment`;
    assert.equal((await fetch(downloadPath)).status, 401);
    const viewer = jwt.sign({ id: 'viewer', role: 'viewer' }, SECRET, { expiresIn: '5m' });
    assert.equal((await fetch(downloadPath, { headers: { Cookie: `ideaForceToken=${viewer}` } })).status, 403);
    const admin = jwt.sign({ id: 'admin', role: 'admin' }, SECRET, { expiresIn: '5m' });
    const adminHeaders = { Cookie: `ideaForceToken=${admin}` };
    const download = await fetch(downloadPath, { headers: adminHeaders });
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('content-type'), 'application/pdf');
    assert.match(download.headers.get('content-disposition'), /^attachment;/);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), pdfBytes);
    const docxDownload = await fetch(`${base}/api/admin/suggestions/${docxResult._id}/attachment`, { headers: adminHeaders });
    assert.deepEqual(Buffer.from(await docxDownload.arrayBuffer()), docxBytes);
    const old = await Suggestion.findOne({ id: createdSuggestionId }).lean();
    assert.equal((await fetch(`${base}/api/admin/suggestions/${old._id}/attachment`, { headers: adminHeaders })).status, 404);
    const list = await (await fetch(`${base}/api/admin/suggestions`, { headers: adminHeaders })).json();
    assert.ok(list.every((item) => !item.attachment?.data));

    let otpMail;
    setMailSender(async (mail) => { otpMail = mail; return { success: true, error: '' }; });
    const otpRequest = await postJson('/api/suggestions/otp/request', { idNumber: payload().soldier.idNumber });
    assert.equal(otpRequest.status, 200);
    const otpCode = otpMail.text.match(/\b\d{6}\b/)[0];
    const personalResponse = await postJson('/api/suggestions/otp/verify', { idNumber: payload().soldier.idNumber, code: otpCode });
    assert.equal(personalResponse.status, 200);
    const personalSuggestions = await personalResponse.json();
    assert.ok(personalSuggestions.some((item) => item._id === pdfResult._id));
    assert.ok(personalSuggestions.every((item) => !item.attachment?.data));

    const statusHeaders = { ...adminHeaders, Cookie: `${adminHeaders.Cookie}; ideaForceCsrf=integration-csrf`, 'X-CSRF-Token': 'integration-csrf' };
    assert.equal((await postJson(`/api/admin/suggestions/${pdfResult.id}/status`, { status: 'בטיפול' }, { method: 'PATCH', headers: statusHeaders })).status, 200);
    const afterStatus = await fetch(downloadPath, { headers: adminHeaders });
    assert.deepEqual(Buffer.from(await afterStatus.arrayBuffer()), pdfBytes);

    const parallelKey = crypto.randomUUID();
    const parallelPayload = payload({ title: 'Parallel retry test' });
    const beforeParallel = await Suggestion.countDocuments();
    const parallelResponses = await Promise.all([
      submit(parallelPayload, pdfBytes, 'parallel.pdf', parallelKey),
      submit(parallelPayload, pdfBytes, 'parallel.pdf', parallelKey)
    ]);
    assert.deepEqual(parallelResponses.map((response) => response.status), [201, 201]);
    const parallelIds = await Promise.all(parallelResponses.map(async (response) => (await response.json())._id));
    assert.equal(parallelIds[0], parallelIds[1]);
    assert.equal(await Suggestion.countDocuments(), beforeParallel + 1);

    const originalSave = Suggestion.prototype.save;
    let saves = 0;
    Suggestion.prototype.save = async function (...args) {
      saves += 1;
      if (saves === 2) throw new Error('simulated post-save failure');
      return originalSave.apply(this, args);
    };
    const retryKey = crypto.randomUUID();
    const retryPayload = payload({ title: 'Retry after save failure' });
    try {
      assert.equal((await submit(retryPayload, pdfBytes, 'retry.pdf', retryKey)).status, 500);
    } finally {
      Suggestion.prototype.save = originalSave;
    }
    const countAfterFailure = await Suggestion.countDocuments();
    assert.equal((await submit(retryPayload, pdfBytes, 'retry.pdf', retryKey)).status, 201);
    assert.equal(await Suggestion.countDocuments(), countAfterFailure);

    let firstSave = true;
    Suggestion.prototype.save = async function (...args) {
      if (firstSave) {
        firstSave = false;
        throw new Error('simulated pre-save failure');
      }
      return originalSave.apply(this, args);
    };
    const noFileKey = crypto.randomUUID();
    const noFilePayload = payload({ title: 'Retry without attachment' });
    const beforeNoFile = await Suggestion.countDocuments();
    try {
      assert.equal((await submit(noFilePayload, null, null, noFileKey)).status, 500);
    } finally {
      Suggestion.prototype.save = originalSave;
    }
    assert.equal(await Suggestion.countDocuments(), beforeNoFile);
    const noFileResponse = await submit(noFilePayload, null, null, noFileKey);
    assert.equal(noFileResponse.status, 201);
    assert.equal((await noFileResponse.json()).attachment?.data, undefined);
    assert.equal(await Suggestion.countDocuments(), beforeNoFile + 1);

    const boundaryBytes = Buffer.concat([pdfBytes, Buffer.alloc(5 * 1024 * 1024 - pdfBytes.length, 32)]);
    const boundaryResponse = await submit(payload({ title: 'Maximum size PDF' }), boundaryBytes, 'maximum.pdf', crypto.randomUUID());
    assert.equal(boundaryResponse.status, 201);
    assert.equal((await boundaryResponse.json()).attachment.size, 5 * 1024 * 1024);
    const oversizedResponse = await submit(payload(), Buffer.concat([boundaryBytes, Buffer.from(' ')]), 'too-large.pdf', crypto.randomUUID());
    assert.equal(oversizedResponse.status, 413);
  });

  await t.test('MongoDB BSON backup and local restore preserve attachment bytes', async (subtest) => {
    const tools = process.platform === 'win32' ? 'C:\\Program Files\\MongoDB\\Tools\\100\\bin' : '';
    const dumpTool = tools ? path.join(tools, 'mongodump.exe') : 'mongodump';
    const restoreTool = tools ? path.join(tools, 'mongorestore.exe') : 'mongorestore';
    if (tools && (!fs.existsSync(dumpTool) || !fs.existsSync(restoreTool))) {
      return subtest.skip('MongoDB Database Tools are unavailable');
    }
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ideaforce-document-backup-'));
    const archive = path.join(directory, 'documents.archive');
    const host = new URL(testUri);
    const targetDb = `ideaforce_restore_${crypto.randomBytes(6).toString('hex')}_test`;
    try {
      const dumped = spawnSync(dumpTool, [`--host=${host.hostname}`, `--port=${host.port}`, `--db=${testDbName}`, `--archive=${archive}`], { encoding: 'utf8' });
      assert.equal(dumped.status, 0, 'mongodump must complete');
      const restored = spawnSync(restoreTool, [`--host=${host.hostname}`, `--port=${host.port}`, `--archive=${archive}`, `--nsFrom=${testDbName}.*`, `--nsTo=${targetDb}.*`, '--stopOnError'], { encoding: 'utf8' });
      assert.equal(restored.status, 0, 'mongorestore must complete');
      const source = await mongoose.connection.db.collection('suggestions').find({ 'attachment.data': { $exists: true } }).sort({ _id: 1 }).toArray();
      const target = await mongoose.connection.client.db(targetDb).collection('suggestions').find({ 'attachment.data': { $exists: true } }).sort({ _id: 1 }).toArray();
      assert.ok(source.length >= 2);
      assert.equal(target.length, source.length);
      for (let index = 0; index < source.length; index += 1) {
        assert.equal(target[index].attachment.filename, source[index].attachment.filename);
        assert.deepEqual(target[index].attachment.data.buffer, source[index].attachment.data.buffer);
      }
      const sourceCounters = await mongoose.connection.db.collection('suggestionnumbercounters').find({}).sort({ _id: 1 }).toArray();
      const targetCounters = await mongoose.connection.client.db(targetDb).collection('suggestionnumbercounters').find({}).sort({ _id: 1 }).toArray();
      assert.ok(sourceCounters.length > 0);
      assert.deepEqual(targetCounters, sourceCounters);

      const jsonBackup = path.join(directory, 'suggestions.json');
      const jsonTarget = `ideaforce_json_restore_${crypto.randomBytes(6).toString('hex')}_test`;
      const jsonTargetUri = `mongodb://${host.host}/${jsonTarget}`;
      const testEnvironment = { ...process.env, MONGO_URI: testUri, RESTORE_MONGO_URI: jsonTargetUri };
      const jsonDump = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'backup-suggestions.js'), jsonBackup], {
        cwd: path.join(__dirname, '..'), env: testEnvironment, encoding: 'utf8'
      });
      assert.equal(jsonDump.status, 0, 'Extended JSON backup script must complete');
      const jsonRestore = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'restore-verify.js'), jsonBackup], {
        cwd: path.join(__dirname, '..'), env: testEnvironment, encoding: 'utf8'
      });
      assert.equal(jsonRestore.status, 0, 'Extended JSON restore verification script must complete');
      const jsonDocs = await mongoose.connection.client.db(jsonTarget).collection('suggestions_restore_check')
        .find({ 'attachment.data': { $exists: true } }).sort({ _id: 1 }).toArray();
      assert.equal(jsonDocs.length, source.length);
      for (let index = 0; index < source.length; index += 1) {
        assert.deepEqual(jsonDocs[index].attachment.data.buffer, source[index].attachment.data.buffer);
      }
      const jsonCounters = await mongoose.connection.client.db(jsonTarget).collection('suggestionnumbercounters_restore_check').find({}).sort({ _id: 1 }).toArray();
      assert.deepEqual(jsonCounters, sourceCounters);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

});
