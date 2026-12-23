// READ-ONLY on MongoDB. Exports every suggestion to a local file (Extended JSON keeps ObjectId/Date types) and verifies it.
// Usage: node scripts/backup-suggestions.js <output-file.json> [--expect <count>]   (MONGO_URI from environment/.env)
require('dotenv').config();
const crypto = require('crypto');
const fs = require('fs');
const mongoose = require('mongoose');
const { EJSON } = require('bson');

const outFile = process.argv[2];
const expectIndex = process.argv.indexOf('--expect');
const expected = expectIndex > -1 ? Number(process.argv[expectIndex + 1]) : null;
if (!outFile || !process.env.MONGO_URI || (expectIndex > -1 && !Number.isInteger(expected))) {
  console.error('Usage: node scripts/backup-suggestions.js <output-file.json> [--expect <count>] (MONGO_URI must be set)');
  process.exit(1);
}
if (fs.existsSync(outFile)) {
  console.error('Refusing to overwrite an existing backup file.');
  process.exit(1);
}

// סופר את מספר רשומות ההיסטוריה בכל המסמכים לצורך בדיקת שלמות הגיבוי.
const historyEntries = (docs) => docs.reduce((sum, doc) => sum + (Array.isArray(doc.history) ? doc.history.length : 0), 0);
// מחשבת חתימה SHA דרך Extended JSON כדי להשוות שהמסמך נשמר ללא שינוי.
const fingerprint = (doc) => crypto.createHash('sha256').update(EJSON.stringify(doc, { relaxed: false })).digest('hex');

// תהליך IIFE לקריאה בלבד: מחבר למסד, מייצא הצעות ומוני מספור לקובץ, מאמת אותו ומנתק את החיבור.
(async () => {
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 10000 });
  const collection = mongoose.connection.db.collection('suggestions');
  const total = await collection.countDocuments();
  const docs = await collection.find({}).toArray();
  const numberCounters = await mongoose.connection.db.collection('suggestionnumbercounters').find({}).toArray();

  const payload = EJSON.stringify({
    exportedAt: new Date().toISOString(), collection: 'suggestions', count: docs.length, docs, numberCounters
  }, { relaxed: false });
  fs.writeFileSync(outFile, payload, { flag: 'wx' });

  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(outFile)).digest('hex');
  const reread = EJSON.parse(fs.readFileSync(outFile, 'utf8'), { relaxed: false });
  const problems = [];
  if (Number(reread.count) !== total || reread.docs.length !== total) problems.push('count mismatch');
  if (!reread.docs.every((doc, index) => fingerprint(doc) === fingerprint(docs[index]))) problems.push('document content mismatch');
  if (!reread.numberCounters.every((doc, index) => fingerprint(doc) === fingerprint(numberCounters[index])) || reread.numberCounters.length !== numberCounters.length) problems.push('number counter mismatch');
  if (historyEntries(reread.docs) !== historyEntries(docs)) problems.push('history entries mismatch');
  if (expected !== null && total !== expected) problems.push(`expected ${expected} documents but found ${total}`);

  fs.writeFileSync(`${outFile}.sha256`, `${sha256}  ${outFile}\n`, { flag: 'wx' });
  console.log(`documents in DB: ${total} | in file: ${reread.docs.length} | history entries: ${historyEntries(reread.docs)} | sha256: ${sha256}`);
  console.log(`suggestion ids: ${reread.docs.map((doc) => doc.id).join(', ')}`);
  console.log(problems.length === 0 ? 'BACKUP VERIFIED' : `BACKUP PROBLEM - DO NOT PROCEED: ${problems.join('; ')}`);
  await mongoose.disconnect();
  process.exit(problems.length === 0 ? 0 : 2);
})().catch((error) => {
  console.error('Backup failed:', error.message);
  process.exit(1);
});
