// Restores a backup file into a SEPARATE scratch database and verifies it matches. Never touches the source database.
// Usage: RESTORE_MONGO_URI=<separate db uri> node scripts/restore-verify.js <backup.json> [--expect <count>]
// Writes only to collection "suggestions_restore_check" of RESTORE_MONGO_URI, and refuses if that URI equals MONGO_URI.
require('dotenv').config();
const crypto = require('crypto');
const fs = require('fs');
const mongoose = require('mongoose');
const { EJSON } = require('bson');

const backupFile = process.argv[2];
const expectIndex = process.argv.indexOf('--expect');
const expected = expectIndex > -1 ? Number(process.argv[expectIndex + 1]) : null;
const target = process.env.RESTORE_MONGO_URI;

if (!backupFile || !target || !fs.existsSync(backupFile)) {
  console.error('Usage: RESTORE_MONGO_URI=<uri> node scripts/restore-verify.js <backup.json> [--expect <count>]');
  process.exit(1);
}
const dbNameOf = (uri) => (uri.split('?')[0].split('/').pop() || '').toLowerCase();
const hostOf = (uri) => (uri.match(/@([^/?]+)/) || uri.match(/\/\/([^/?]+)/) || [])[1];
if (target === process.env.MONGO_URI || (process.env.MONGO_URI && hostOf(target) === hostOf(process.env.MONGO_URI) && dbNameOf(target) === dbNameOf(process.env.MONGO_URI))) {
  console.error('Refusing: RESTORE_MONGO_URI points at the same database as MONGO_URI.');
  process.exit(1);
}

const fingerprint = (doc) => crypto.createHash('sha256').update(EJSON.stringify(doc, { relaxed: false })).digest('hex');
const historyEntries = (docs) => docs.reduce((sum, doc) => sum + (Array.isArray(doc.history) ? doc.history.length : 0), 0);

(async () => {
  const backup = EJSON.parse(fs.readFileSync(backupFile, 'utf8'), { relaxed: false });
  await mongoose.connect(target, { serverSelectionTimeoutMS: 10000 });
  const scratch = mongoose.connection.db.collection('suggestions_restore_check');
  await scratch.deleteMany({});
  await scratch.insertMany(backup.docs);

  const restored = await scratch.find({}).sort({ _id: 1 }).toArray();
  const original = [...backup.docs].sort((a, b) => String(a._id).localeCompare(String(b._id)));
  const problems = [];
  if (restored.length !== backup.docs.length) problems.push('count mismatch');
  if (historyEntries(restored) !== historyEntries(backup.docs)) problems.push('history entries mismatch');
  const byId = new Map(restored.map((doc) => [String(doc._id), fingerprint(doc)]));
  if (!original.every((doc) => byId.get(String(doc._id)) === fingerprint(doc))) problems.push('document content mismatch');
  if (expected !== null && restored.length !== expected) problems.push(`expected ${expected} documents but restored ${restored.length}`);

  console.log(`restored: ${restored.length} | history entries: ${historyEntries(restored)} | ids: ${restored.map((doc) => doc.id).join(', ')}`);
  console.log(problems.length === 0 ? 'RESTORE VERIFIED' : `RESTORE PROBLEM: ${problems.join('; ')}`);
  await mongoose.disconnect();
  process.exit(problems.length === 0 ? 0 : 2);
})().catch((error) => {
  console.error('Restore check failed:', error.message);
  process.exit(1);
});
