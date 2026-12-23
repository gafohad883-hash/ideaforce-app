const mongoose = require('mongoose');

const counterSchema = new mongoose.Schema({ _id: String, sequence: Number }, { versionKey: false });
const SuggestionNumberCounter = mongoose.model('SuggestionNumberCounter', counterSchema);
let indexPromise;

// מקבלת מודל Suggestion ותאריך ומקצה מספר ייחודי לפי שנה באמצעות מונה אטומי. מחזירה מחרוזת ID ולא משנה הצעות ישנות.
async function nextSuggestionId(Suggestion, now = new Date()) {
  if (!indexPromise) {
    indexPromise = Suggestion.collection.createIndex(
      { id: 1 },
      { name: 'suggestion_id_unique', unique: true, partialFilterExpression: { id: { $type: 'string' } } }
    ).catch((error) => {
      indexPromise = undefined;
      throw error;
    });
  }
  await indexPromise;
  const year = String(now.getFullYear());
  const existing = await Suggestion.find({ id: { $regex: `^${year}-[0-9]+$` } }, { id: 1 }).lean();
  const highest = existing.reduce((maximum, item) => Math.max(maximum, Number(item.id.slice(year.length + 1)) || 0), 0);
  try {
    await SuggestionNumberCounter.updateOne({ _id: year }, { $max: { sequence: highest } }, { upsert: true });
  } catch (error) {
    if (error.code !== 11000) throw error;
    await SuggestionNumberCounter.updateOne({ _id: year }, { $max: { sequence: highest } });
  }
  const counter = await SuggestionNumberCounter.findOneAndUpdate({ _id: year }, { $inc: { sequence: 1 } }, { returnDocument: 'after' });
  return `${year}-${String(counter.sequence).padStart(3, '0')}`;
}

module.exports = { nextSuggestionId };