// READ-ONLY. Reports whether existing data works with the new soldier lookup. Prints counts only, no personal data.
// Usage: node scripts/compat-check.js   (uses MONGO_URI from the environment / .env)
require('dotenv').config();
const mongoose = require('mongoose');

if (!process.env.MONGO_URI) {
  console.error('MONGO_URI must be set.');
  process.exit(1);
}

// סקריפט קריאה בלבד: מחשב סטטיסטיקות תאימות של הצעות ישנות, כולל מזהים, טלפונים, אימייל והיסטוריה, ללא שינוי מסד.
(async () => {
  const uri = new URL(process.env.MONGO_URI);
  if (uri.protocol !== 'mongodb:' || !['127.0.0.1', 'localhost'].includes(uri.hostname)) {
    throw new Error('Refusing external MongoDB URI. compat-check.js is local-only.');
  }
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 10000 });
  const db = mongoose.connection.db;
  const docs = await db.collection('suggestions').find({}, { projection: { id: 1, soldier: 1, history: 1, status: 1, attachment: 1, feasibility: 1, displayInCommittee: 1 } }).toArray();

  const stats = {
    total: docs.length,
    idNotNineDigitString: 0,
    phoneNotTenDigitString: 0,
    noValidEmail: 0,
    missingHistory: 0,
    missingStatus: 0,
    duplicateIds: 0,
    attachedDocuments: 0,
    missingFeasibility: 0,
    committeeEnabled: 0,
    historyEntriesWithActor: 0,
    historyEntriesLegacy: 0,
    historyEntriesWithActor: 0,
    historyEntriesLegacy: 0
  };
  const seen = new Set();
  for (const doc of docs) {
    if (!/^\d{9}$/.test(String(doc.soldier?.idNumber ?? '').trim()) || typeof doc.soldier?.idNumber !== 'string') stats.idNotNineDigitString++;
    if (!/^\d{10}$/.test(String(doc.soldier?.phone ?? '').trim()) || typeof doc.soldier?.phone !== 'string') stats.phoneNotTenDigitString++;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(doc.soldier?.email ?? '').trim())) stats.noValidEmail++;
    if (!Array.isArray(doc.history) || doc.history.length === 0) stats.missingHistory++;
    if (!doc.status) stats.missingStatus++;
    if (doc.attachment?.filename) stats.attachedDocuments++;
    if (!doc.feasibility) stats.missingFeasibility++;
    if (doc.displayInCommittee) stats.committeeEnabled++;
    for (const entry of Array.isArray(doc.history) ? doc.history : []) {
      if (entry.actorUsername || entry.actorId) stats.historyEntriesWithActor++;
      else stats.historyEntriesLegacy++;
    }
    if (seen.has(doc.id)) stats.duplicateIds++;
    seen.add(doc.id);
  }

  const collections = (await db.listCollections().toArray()).map((c) => c.name);
  if (collections.includes('admins')) {
    stats.adminAccounts = await db.collection('admins').countDocuments({ role: 'admin' });
  } else {
    stats.adminAccounts = 0;
  }
  if (collections.includes('suggestionnumbercounters')) {
    stats.numberCounters = await db.collection('suggestionnumbercounters').countDocuments();
  } else {
    stats.numberCounters = 0;
  }
  console.log(JSON.stringify({ stats, collections }, null, 2));
  console.log(collections.includes('admins') ? 'NOTE: "admins" collection already exists.' : 'NOTE: "admins" collection does not exist yet; the new version creates it (additive only).');
  await mongoose.disconnect();
})().catch((error) => {
  console.error('Check failed:', error.message);
  process.exit(1);
});
