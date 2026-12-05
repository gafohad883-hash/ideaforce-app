const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

async function hashPassword(password) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('Password is required');
  }

  return bcrypt.hash(password, 12);
}

async function verifyPassword(password, hash) {
  if (typeof password !== 'string' || typeof hash !== 'string') {
    return false;
  }

  return bcrypt.compare(password, hash);
}

function createAdminToken(payload, secret, expiresIn = '1h') {
  return jwt.sign(payload, secret, { expiresIn });
}

function verifyAdminToken(token, secret) {
  return jwt.verify(token, secret);
}

module.exports = {
  hashPassword,
  verifyPassword,
  createAdminToken,
  verifyAdminToken
};
