const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// מריץ את כלי החשבונות בפועל במצב עזרה ובמצב דחיית URI חיצוני; לא מתחבר למסד.
const runTool = (args, envOverrides = {}) => spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'manage-admin-accounts.js'), ...args], {
  cwd: path.join(__dirname, '..'),
  env: { ...process.env, ...envOverrides },
  encoding: 'utf8'
});

test('admin account tool help works without database access', () => {
  const result = runTool(['--help']);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Local demo admin account tool/);
  assert.match(result.stdout, /Passwords are entered hidden/);
});

test('admin account tool refuses external database without explicit approval', () => {
  const result = runTool(['--list'], {
    IDEAFORCE_ADMIN_MONGO_URI: 'mongodb://atlas.example.invalid/demoDB',
    IDEAFORCE_ALLOW_PRODUCTION_ADMIN_CLI: ''
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Refusing external database/);
});
