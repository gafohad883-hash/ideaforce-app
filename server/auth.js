const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

// מקבלת סיסמה ומחזירה גיבוב bcrypt מאובטח לשמירת החשבון. אינה שומרת את הסיסמה או מחזירה אותה.
async function hashPassword(password) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('Password is required');
  }

  return bcrypt.hash(password, 12);
}

// משווה סיסמה לטקסט גיבוב bcrypt ומחזירה true/false. משמשת להתחברות ואינה משנה נתונים.
async function verifyPassword(password, hash) {
  if (typeof password !== 'string' || typeof hash !== 'string') {
    return false;
  }

  return bcrypt.compare(password, hash);
}

// מקבלת פרטי מנהל, סוד JWT ומשך תפוגה ומחזירה אסימון חתום להפעלה כחיבור מאומת.
function createAdminToken(payload, secret, expiresIn = '1h') {
  return jwt.sign(payload, secret, { expiresIn });
}

// מאמתת חתימת JWT ומחזירה את התוכן או זורקת שגיאה אם האסימון שגוי. אינה שומרת הרשאות או נתונים.
function verifyAdminToken(token, secret) {
  return jwt.verify(token, secret);
}

module.exports = {
  hashPassword,
  verifyPassword,
  createAdminToken,
  verifyAdminToken
};
