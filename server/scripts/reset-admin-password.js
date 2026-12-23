const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline/promises');
const { Writable } = require('node:stream');
const mongoose = require('mongoose');
const dotenv = require('dotenv');
const { hashPassword } = require('../auth');

// בודקת חוקי אורך סיסמה ואורקוד עבור כלי איפוס מנהל מקומי. מחזירה שגיאה במקרה לא תקין ללא הדפסת הסיסמה.
function validatePassword(password) {
  if (typeof password !== 'string' || password.length < 12 || Buffer.byteLength(password, 'utf8') > 72) {
    throw new Error('Password must have at least 12 characters and at most 72 UTF-8 bytes.');
  }
}

// מבקשת סיסמה חדשה ואישור בקלט מוסתר ומחזירה אותה. אינה מקבלת סיסמה משורת הפקודה ואינה שומרת אותה.
async function readPassword() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Run in a local interactive terminal for hidden password entry.');
  }
  const hiddenOutput = new Writable({ write(chunk, encoding, callback) { callback(); } });
  const input = readline.createInterface({ input: process.stdin, output: hiddenOutput, terminal: true });
  try {
    process.stdout.write('New admin password (hidden): ');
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

// קוראת הגדרה מקומית ומשויימת ל-IdeaForceDB ומחזירה URI רק אם הוא תואם לסביבת ייצור/רשימה המותרת. לא ניגש ל-Atlas אוטומטית.
function connectionUri() {
  const envPath = path.join(__dirname, '..', '.env');
  const values = fs.existsSync(envPath) ? dotenv.parse(fs.readFileSync(envPath)) : {};
  const uri = process.env.RESET_ADMIN_MONGO_URI || process.env.MONGO_URI || values.MONGO_URI || '';
  const parsed = new URL(uri);
  if (!['mongodb:', 'mongodb+srv:'].includes(parsed.protocol) || decodeURIComponent(parsed.pathname) !== '/IdeaForceDB') {
    throw new Error('Configure the intended IdeaForceDB connection locally; do not supply a URI on the command line.');
  }
  return uri;
}

// מריצה רשימת חשבונות, בדיקת סיסמה או שינוי חשבון קיים בלבד. כוללת אישור WRITE מפורש ולא מוחקת הצעות או היסטוריה.
async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || (args.length === 1 && args[0] === '--help')) {
    console.log('Read-only listing: node scripts/reset-admin-password.js --list');
    console.log('Local password check only: node scripts/reset-admin-password.js --check-password');
    console.log('WRITE only after approval: node scripts/reset-admin-password.js --apply --username <exact-name>');
    return;
  }
  if (args.length === 1 && args[0] === '--check-password') {
    await readPassword();
    console.log('Password format and confirmation passed. Nothing stored; no database connection made.');
    return;
  }

  const listOnly = args.length === 1 && args[0] === '--list';
  const apply = args.length === 3 && args[0] === '--apply' && args[1] === '--username';
  const username = apply ? args[2] : '';
  if (!listOnly && (!apply || !username.trim() || username !== username.trim() || username.length > 80)) {
    throw new Error('Invalid arguments. Use --help. Passwords must never be supplied as arguments.');
  }

  const client = new mongoose.mongo.MongoClient(connectionUri(), { serverSelectionTimeoutMS: 10000 });
  try {
    await client.connect();
    const admins = client.db('IdeaForceDB').collection('admins');
    if (listOnly) {
      const records = await admins.find({}, { projection: { _id: 0, username: 1 } }).toArray();
      console.log(JSON.stringify({ count: records.length, usernames: records.map((record) => record.username) }));
      return;
    }

    const matches = await admins.find({ username }, { projection: { _id: 1, username: 1 } }).limit(2).toArray();
    if (matches.length !== 1) {
      throw new Error('Expected exactly one existing admin. No account created or changed.');
    }
    let password = await readPassword();
    const passwordHash = await hashPassword(password);
    password = '';
    const result = await admins.updateOne({ _id: matches[0]._id, username }, {
      $set: { passwordHash, failedAttempts: 0, lockedUntil: null, updatedAt: new Date() }
    }, { upsert: false });
    if (result.matchedCount !== 1 || result.modifiedCount !== 1) {
      throw new Error('Admin update did not complete as expected. Do not retry blindly.');
    }
    console.log('One existing admin password reset. Proposals and history were not accessed.');
    console.log('Previously issued JWTs remain valid until expiry.');
  } finally {
    await client.close();
  }
}

if (require.main === module) {
  main().catch((error) => {
    const safeMessages = [
      'Password must have at least 12 characters and at most 72 UTF-8 bytes.',
      'Run in a local interactive terminal for hidden password entry.',
      'Passwords do not match.',
      'Configure the intended IdeaForceDB connection locally; do not supply a URI on the command line.',
      'Invalid arguments. Use --help. Passwords must never be supplied as arguments.',
      'Expected exactly one existing admin. No account created or changed.',
      'Admin update did not complete as expected. Do not retry blindly.'
    ];
    console.error(safeMessages.includes(error.message) ? error.message : 'Operation failed. Check local access settings; no credentials or hashes printed.');
    process.exitCode = 1;
  });
}

module.exports = { validatePassword };