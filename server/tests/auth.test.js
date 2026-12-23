const test = require('node:test');
const assert = require('node:assert/strict');

const { hashPassword, verifyPassword, createAdminToken, verifyAdminToken } = require('../auth');

// בדיקה יחידתית: מוודאת שהסיסמה מוגבבת ונכונה/שגויה מתואמת באופן תקין.
test('hash and verify password', async () => {
  const password = 'StrongAdminPass!';
  const hash = await hashPassword(password);
  assert.notEqual(hash, password);
  assert.equal(await verifyPassword(password, hash), true);
  assert.equal(await verifyPassword('wrong-password', hash), false);
});

// בדיקה יחידתית: מוודאת שה-JWT נושא username/role ומצליח באימות.
test('admin token carries the expected payload and validates', () => {
  const payload = { id: 'admin-42', username: 'admin', role: 'admin' };
  const token = createAdminToken(payload, 'test-secret');
  const verified = verifyAdminToken(token, 'test-secret');

  assert.equal(verified.id, payload.id);
  assert.equal(verified.username, payload.username);
  assert.equal(verified.role, payload.role);
  assert.ok(Number.isFinite(verified.iat));
  assert.ok(Number.isFinite(verified.exp));
});
