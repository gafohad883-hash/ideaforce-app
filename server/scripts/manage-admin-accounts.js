const readline = require('node:readline/promises');
const { Writable } = require('node:stream');
const mongoose = require('mongoose');
const { hashPassword } = require('../auth');

// בודקת שהסיסמה הנקלטה תאמה לאורכה ולסוג הקובץ, ומחזירה שגיאה אם אינה תקינה. אינה מדפיסה את הסיסמה.
function validatePassword(password) {
  if (typeof password !== 'string' || password.length < 12 || Buffer.byteLength(password, 'utf8') > 72) {
    throw new Error('Password must have at least 12 characters and at most 72 UTF-8 bytes.');
  }
}

// פותחת קלט מוסתר מ-TTY מקומי ומחזירה סיסמה לאחר אישור התואמה. אינה מקבלת סיסמה כארגומנט של CLI.
// מבקש אישור מילולי מפורש לפני כל ניהול חשבון ב-URI חיצוני. אינו מבצע התחברות למסד לפני אישור.
async function readConfirmation() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Production maintenance requires an interactive terminal.');
  }
  const input = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  try {
    return await input.question('Type MAINTAIN PRODUCTION ADMINS to continue: ');
  } finally {
    input.close();
  }
}

async function readPassword(action) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Run this tool in an interactive local terminal for hidden password entry.');
  }
  const hiddenOutput = new Writable({ write(chunk, encoding, callback) { callback(); } });
  const input = readline.createInterface({ input: process.stdin, output: hiddenOutput, terminal: true });
  try {
    process.stdout.write(`${action} password (hidden): `);
    const password = await input.question('');
    process.stdout.write('\nConfirm password (hidden): ');
    const confirmation = await input.question('');
    process.stdout.write('\n');
    if (password !== confirmation) throw new Error('Passwords do not match.');
    validatePassword(password);
    return password;
  } finally {
    input.close();
    hiddenOutput.end();
  }
}

// בונה URI מאובטח למסד דמה מקומי רק ולאחר בדיקה שהשם וכתובת המארח מתאימים. מחזירה URI ושם מסד או שגיאה.
// בוחר את URI החשבונות מהזנה מפורשת CLI/סביבה; לא קורא סיסמאות מקובץ דמה ואינו יוצר חשבונות בהפעלה רגילה.
function getConnection() {
  const uri = process.env.IDEAFORCE_ADMIN_MONGO_URI || process.env.IDEAFORCE_DEMO_MONGO_URI || '';
  let parsed;
  try {
    parsed = new URL(uri);
  } catch (error) {
    throw new Error('Set IDEAFORCE_DEMO_MONGO_URI or MONGO_URI to a loopback demo MongoDB URI.');
  }
  const loopback = ['127.0.0.1', 'localhost'].includes(parsed.hostname);
  if (!loopback && !process.env.IDEAFORCE_ALLOW_PRODUCTION_ADMIN_CLI) {
    throw new Error('Refusing external database. Set IDEAFORCE_ALLOW_PRODUCTION_ADMIN_CLI only for an explicitly approved maintenance session.');
  }
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\//, '').split('/')[0] || '').toLowerCase();
  if (loopback && !/^ideaforce_demo_[a-z0-9]{12}$/.test(dbName) && !/^ideaforce_status_demo$/.test(dbName) && !/_test$/.test(dbName)) {
    throw new Error('Refusing loopback database name outside the recognized demo/_test pattern.');
  }
  return { uri, dbName };
}

// מנתחת את פעולת CLI ואת שם החשבון ומחזירה object פעולה. אינה עוברת למסד ואינה מאחזרת סודות.
function parseArgs(args) {
  if (args.includes('--help') || args.length === 0) {
    return { action: 'help' };
  }
  const action = args[0];
  if (!['--list', '--create', '--reset-password', '--unlock'].includes(action)) {
    throw new Error('Use --help for supported actions.');
  }
  let username = '';
  const usernameIndex = args.indexOf('--username');
  if (usernameIndex >= 0) username = String(args[usernameIndex + 1] || '').trim();
  if (action !== '--list' && (!/^[-a-zA-Z0-9_]{3,80}$/.test(username))) {
    throw new Error('A valid --username is required. Allowed characters: letters, digits, hyphen and underscore.');
  }
  return { action, username };
}

// מריצה את פעולת CLI שנבחרה: רשימה, יצירה, איפוס או שחרור נעילה. שומרת רק את רשומת החשבון, לא הצעות או היסטוריית הצעה.
async function main() {
  const { action, username } = parseArgs(process.argv.slice(2));
  if (action === 'help') {
    console.log('Local demo admin account tool');
    console.log('  node scripts/manage-admin-accounts.js --list');
    console.log('  node scripts/manage-admin-accounts.js --create --username <secretary-username>');
    console.log('  node scripts/manage-admin-accounts.js --reset-password --username <existing-username>');
    console.log('  node scripts/manage-admin-accounts.js --unlock --username <existing-username>');
    console.log('Set IDEAFORCE_DEMO_MONGO_URI for a loopback demo database, or IDEAFORCE_ADMIN_MONGO_URI with IDEAFORCE_ALLOW_PRODUCTION_ADMIN_CLI for approved maintenance. Passwords are entered hidden.');
    return;
  }

  const { uri, dbName } = getConnection();
  if (!['127.0.0.1', 'localhost'].includes(new URL(uri).hostname)) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('External database maintenance requires an interactive terminal.');
    const confirmation = await readConfirmation();
    if (confirmation !== 'MAINTAIN PRODUCTION ADMINS') throw new Error('Production maintenance confirmation not accepted.');
  }
  const client = new mongoose.mongo.MongoClient(uri, { serverSelectionTimeoutMS: 10000 });
  try {
    await client.connect();
    const admins = client.db(dbName).collection('admins');

    if (action === '--list') {
      const records = await admins.find({}, { projection: { _id: 0, username: 1, role: 1, failedAttempts: 1, lockedUntil: 1, lastLoginAt: 1 } }).sort({ username: 1 }).toArray();
      console.log(JSON.stringify({ database: dbName, accounts: records }, null, 2));
      return;
    }

    if (action === '--create') {
      const existing = await admins.findOne({ username });
      if (existing) throw new Error('Account already exists. Use --reset-password or --unlock.');
      const password = await readPassword('New');
      const passwordHash = await hashPassword(password);
      await admins.insertOne({ username, passwordHash, role: 'admin', failedAttempts: 0, lockedUntil: null, lastLoginAt: null, createdAt: new Date(), updatedAt: new Date() });
      console.log(`Demo admin account created: ${username}`);
      return;
    }

    if (action === '--reset-password') {
      const existing = await admins.findOne({ username }, { projection: { _id: 1, username: 1 } });
      if (!existing) throw new Error('Account not found.');
      const password = await readPassword('Reset');
      const passwordHash = await hashPassword(password);
      const result = await admins.updateOne({ _id: existing._id, username }, { $set: { passwordHash, failedAttempts: 0, lockedUntil: null, updatedAt: new Date() } });
      if (result.matchedCount !== 1) throw new Error('Account reset did not complete.');
      console.log(`Demo admin password reset and lock cleared: ${username}`);
      return;
    }

    if (action === '--unlock') {
      const result = await admins.updateOne({ username }, { $set: { failedAttempts: 0, lockedUntil: null, updatedAt: new Date() } });
      if (result.matchedCount !== 1) throw new Error('Account not found.');
      console.log(`Demo admin lock cleared: ${username}`);
    }
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
