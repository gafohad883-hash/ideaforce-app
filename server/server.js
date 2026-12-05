require('dotenv').config();
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const nodemailer = require('nodemailer');
const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const cookieParser = require('cookie-parser');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const { hashPassword, verifyPassword, createAdminToken, verifyAdminToken } = require('./auth');

const app = express();
const PORT = process.env.PORT || 5000;
const MANAGER_EMAIL = process.env.MANAGER_EMAIL || process.env.MAIL_USER || '';
const MAIL_USER = process.env.MAIL_USER || '';
const MAIL_PASSWORD = process.env.MAIL_PASSWORD || '';
const MAIL_FROM_NAME = process.env.MAIL_FROM_NAME || 'IdeaForce';
const MAIL_SERVICE = process.env.MAIL_SERVICE || '';
const MAIL_HOST = process.env.MAIL_HOST || 'smtp.gmail.com';
const MAIL_PORT = Number(process.env.MAIL_PORT || 465);
const MAIL_SECURE = String(process.env.MAIL_SECURE || 'true') === 'true';
const KEEP_ALIVE_ENABLED = process.env.KEEP_ALIVE_ENABLED === 'true';
const KEEP_ALIVE_URL = process.env.KEEP_ALIVE_URL || '';
const KEEP_ALIVE_INTERVAL_MINUTES = Number(process.env.KEEP_ALIVE_INTERVAL_MINUTES || 10);
const JWT_SECRET = process.env.JWT_SECRET || '';
const MIN_JWT_SECRET_LENGTH = 32;

function assertJwtSecretConfigured() {
  if (JWT_SECRET.length < MIN_JWT_SECRET_LENGTH) {
    throw new Error(`Configuration error: JWT_SECRET is missing or shorter than ${MIN_JWT_SECRET_LENGTH} characters. Set a long random value in server/.env (see .env.example).`);
  }
}
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '1h';
const AUTH_COOKIE_NAME = 'ideaForceToken';
const CSRF_COOKIE_NAME = 'ideaForceCsrf';
const AUTH_COOKIE_MAX_AGE = 60 * 60 * 1000;

app.set('trust proxy', 1);
app.use(helmet({ crossOriginResourcePolicy: false }));

// Browsers send Origin on same-origin POSTs, so the serving host must always be allowed.
app.use((req, res, next) => {
  const origin = req.get('origin');
  if (!origin) {
    return next();
  }

  const allowedOrigins = [process.env.CLIENT_ORIGIN, 'http://localhost:3000', 'http://127.0.0.1:3000'].filter(Boolean);
  let originHost = '';
  try {
    originHost = new URL(origin).host;
  } catch (error) {
    return res.status(403).json({ error: 'Origin not allowed' });
  }

  if (originHost === req.get('host') || allowedOrigins.includes(origin)) {
    return next();
  }

  return res.status(403).json({ error: 'Origin not allowed' });
});
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());

const adminLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts. Please try again later.' }
});

const generalApiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please try again shortly.' }
});

const soldierLookupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many lookup attempts. Please try again later.' }
});

app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
app.use('/api', generalApiLimiter);
app.use('/api/admin/login', adminLoginLimiter);
const otpRequestLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please try again later.' }
});
app.use('/api/suggestions/otp/request', otpRequestLimiter);
app.use('/api/suggestions/otp/verify', soldierLookupLimiter);

function setAuthCookies(res, tokenValue, csrfValue) {
  const secure = process.env.NODE_ENV === 'production' || process.env.USE_HTTPS === 'true';

  res.cookie(AUTH_COOKIE_NAME, tokenValue, {
    httpOnly: true,
    secure,
    sameSite: 'lax',
    maxAge: AUTH_COOKIE_MAX_AGE
  });

  res.cookie(CSRF_COOKIE_NAME, csrfValue, {
    httpOnly: false,
    secure,
    sameSite: 'lax',
    maxAge: AUTH_COOKIE_MAX_AGE
  });
}

function clearAuthCookies(res) {
  const secure = process.env.NODE_ENV === 'production' || process.env.USE_HTTPS === 'true';
  res.clearCookie(AUTH_COOKIE_NAME, { httpOnly: true, secure, sameSite: 'lax' });
  res.clearCookie(CSRF_COOKIE_NAME, { httpOnly: false, secure, sameSite: 'lax' });
}

function getAuthPayload(req) {
  const token = req.cookies?.[AUTH_COOKIE_NAME];

  if (!token) {
    return null;
  }

  try {
    return verifyAdminToken(token, JWT_SECRET);
  } catch (error) {
    return null;
  }
}

function requireAuth(req, res, next) {
  const payload = getAuthPayload(req);

  if (!payload) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  req.user = payload;
  return next();
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Forbidden' });
  }

  return next();
}

function requireAdminCsrf(req, res, next) {
  if (req.method === 'GET') {
    return next();
  }

  const expected = req.cookies?.[CSRF_COOKIE_NAME];
  const provided = req.get('x-csrf-token');

  if (!expected || !provided || expected !== provided) {
    return res.status(403).json({ error: 'Invalid CSRF token' });
  }

  return next();
}

const clientPath = path.join(__dirname, '../client');
const buildPath = fs.existsSync(path.join(clientPath, 'build'))
  ? path.join(clientPath, 'build')
  : path.join(clientPath, 'dist');

console.log(`Serving static files from: ${buildPath}`);

if (fs.existsSync(buildPath)) {
  app.use(express.static(buildPath));
}

// יוצר רשימת תצורות חיבור אפשריות כדי לאפשר נפילה אל חיבור חלופי אם Gmail/Render רגישים לתצורה מסוימת.
function buildTransportOptionsList() {
  if (!MAIL_USER || !MAIL_PASSWORD) {
    console.warn('Mail transporter disabled: missing MAIL_USER or MAIL_PASSWORD');
    return [];
  }

  const baseAuth = {
    user: MAIL_USER,
    pass: MAIL_PASSWORD
  };

  const baseTls = {
    rejectUnauthorized: true
  };

  const optionsList = [{
    host: MAIL_HOST,
    port: MAIL_PORT,
    secure: MAIL_SECURE,
    requireTLS: !MAIL_SECURE,
    auth: {
      ...baseAuth
    },
    tls: {
      ...baseTls
    },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 20000
  }];

  const shouldTryGmailFallbacks = MAIL_SERVICE === 'gmail' || MAIL_HOST.includes('gmail') || MAIL_USER.endsWith('@gmail.com');

  if (shouldTryGmailFallbacks) {
    optionsList.push({
      service: 'gmail',
      requireTLS: true,
      auth: {
        ...baseAuth
      },
      tls: {
        ...baseTls
      },
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 20000
    });

    optionsList.push({
      host: 'smtp.gmail.com',
      port: 587,
      secure: false,
      requireTLS: true,
      auth: {
        ...baseAuth
      },
      tls: {
        ...baseTls
      },
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 20000
    });
  }

  const seen = new Set();
  return optionsList.filter((options) => {
    const key = JSON.stringify(options);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

// הופך כל תצורה ל־transporter אמיתי שניתן לאמת ולשלוח דרכו.
function buildTransporters() {
  return buildTransportOptionsList().map((options) => nodemailer.createTransport(options));
}

const transporters = buildTransporters();
let activeTransporterIndex = -1;
let mailTransportReady = false;

// בודק בזמן עליית השרת שהחיבור לשרת המיילים באמת תקין.
async function verifyMailTransporter() {
  if (!transporters.length) {
    return;
  }

  for (let index = 0; index < transporters.length; index++) {
    try {
      await transporters[index].verify();
      activeTransporterIndex = index;
      mailTransportReady = true;
      console.log(`Mail transporter verified successfully using option ${index + 1}/${transporters.length}`);
      return;
    } catch (error) {
      console.error(`Mail transporter verification failed for option ${index + 1}/${transporters.length}:`, error.message);
    }
  }

  activeTransporterIndex = -1;
  mailTransportReady = false;
}

// מוודא לפני כל שליחה שהחיבור לשרת המיילים תקין, גם אם בזמן העלייה הראשונית הוא עוד לא היה מוכן.
async function ensureMailTransportReady() {
  if (!transporters.length) {
    return false;
  }

  if (!mailTransportReady) {
    await verifyMailTransporter();
  }

  return mailTransportReady;
}

// מחזיר את חיבור המייל הפעיל שנמצא תקין לאחר תהליך האימות.
function getActiveTransporter() {
  if (!mailTransportReady || activeTransporterIndex < 0) {
    return null;
  }

  return transporters[activeTransporterIndex] || null;
}

// מחזיר כתובת שולח אחידה לכל המיילים שהמערכת מפיקה.
function createMailFrom() {
  return `"${MAIL_FROM_NAME}" <${MAIL_USER || MANAGER_EMAIL}>`;
}

// ממיר תאריך גולמי לפורמט תצוגה ידידותי בעברית.
function formatDateTime(dateValue) {
  if (!dateValue) {
    return '-';
  }

  const parsedDate = new Date(dateValue);
  if (Number.isNaN(parsedDate.getTime())) {
    return String(dateValue);
  }

  return parsedDate.toLocaleString('he-IL');
}

// מנרמל טקסט לפני חישוב דמיון כדי לצמצם השפעה של רווחים וסימנים.
function normalizeText(text = '') {
  return text
    .toString()
    .trim()
    .toLowerCase()
    .replace(/[׳"'.`,/#!$%^&*;:{}=\-_?~()]/g, '')
    .replace(/\s+/g, ' ');
}

// מפרק טקסט לאוסף מילים נקי לצורך השוואת דמיון בין הצעות.
function getWordsSet(text = '') {
  const normalized = normalizeText(text);
  return new Set(normalized.split(' ').filter((word) => word.length > 1));
}

// מחשב רמת דמיון בין שתי הצעות לפי חפיפה בין מילים.
function calculateSimilarity(text1 = '', text2 = '') {
  const words1 = getWordsSet(text1);
  const words2 = getWordsSet(text2);

  if (words1.size === 0 || words2.size === 0) {
    return 0;
  }

  let commonCount = 0;

  for (const word of words1) {
    if (words2.has(word)) {
      commonCount++;
    }
  }

  return commonCount / Math.max(words1.size, words2.size);
}

// מתרגם קוד פנימי של סיבת כפילות להסבר קריא בעברית.
function mapDuplicateReason(reason) {
  switch (reason) {
    case 'exact-title-match':
      return 'התאמה מלאה בכותרת';
    case 'similar-title':
      return 'דמיון גבוה בכותרת';
    case 'similar-content':
      return 'דמיון גבוה בתוכן';
    default:
      return 'לא זוהתה סיבה';
  }
}

// Test/E2E harness hook: when set, mail goes here instead of SMTP.
let mailSenderOverride = null;
function setMailSender(fn) {
  mailSenderOverride = fn;
}

// שולח מייל עם timeout כדי שלא ניתקע לנצח במקרה של בעיית SMTP או רשת.
async function sendEmail(mailOptions) {
  if (mailSenderOverride) {
    return mailSenderOverride(mailOptions);
  }

  const activeTransporter = getActiveTransporter();

  if (!activeTransporter) {
    console.warn('Skipped sending email: transporter is disabled');
    return {
      success: false,
      error: 'Mail transporter is not ready'
    };
  }

  try {
    const sendResult = await Promise.race([
      activeTransporter.sendMail(mailOptions),
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error('Mail send timeout after 15 seconds')), 15000);
      })
    ]);

    if (!sendResult) {
      throw new Error('Mail send returned empty response');
    }

    return {
      success: true,
      error: ''
    };
  } catch (error) {
    console.error('Email send failed');
    return {
      success: false,
      error: error.message
    };
  }
}

// מנסה לשלוח מייל יותר מפעם אחת כדי להתגבר על תקלות זמניות של חיבור, השהיה או שרת חיצוני.
async function sendEmailWithRetry(mailOptions, maxAttempts = 2) {
  if (mailSenderOverride) {
    return { ...(await mailSenderOverride(mailOptions)), attempts: 1 };
  }

  let lastResult = { success: false, error: 'Mail send was not attempted' };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const isReady = await ensureMailTransportReady();

    if (!isReady) {
      lastResult = {
        success: false,
        error: 'Mail transporter is not ready'
      };
    } else {
      lastResult = await sendEmail(mailOptions);
    }

    if (lastResult.success) {
      return {
        ...lastResult,
        attempts: attempt
      };
    }

    if (attempt < maxAttempts) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      activeTransporterIndex = -1;
      mailTransportReady = false;
    }
  }

  return {
    ...lastResult,
    attempts: maxAttempts
  };
}

// בונה את המייל שהמנהל מקבל כשנכנסת הצעה חדשה למערכת.
function buildManagerSuggestionEmail(suggestion, duplicateInfo) {
  const soldierName = suggestion.soldier?.fullName || suggestion.soldier?.soldierName || 'לא צוין';
  const duplicateText = duplicateInfo?.isDuplicate
    ? `כן
הצעה קשורה: ${duplicateInfo.duplicateOfId || '-'}
שם הצעה קשורה: ${duplicateInfo.duplicateOfTitle || '-'}
סיבת סימון: ${mapDuplicateReason(duplicateInfo.duplicateReason)}
ציון דמיון: ${Number(duplicateInfo.duplicateScore || 0).toFixed(2)}`
    : 'לא';

  return {
    from: createMailFrom(),
    to: MANAGER_EMAIL,
    subject: `הצעה חדשה התקבלה: ${suggestion.title || 'ללא כותרת'}`,
    text: `שלום,

התקבלה הצעה חדשה במערכת IdeaForce.

מספר הצעה: ${suggestion.id}
שם ההצעה: ${suggestion.title || '-'}
מגיש: ${soldierName}
תחום: ${suggestion.domain || suggestion.otherDomain || '-'}
יחידה: ${suggestion.unit || '-'}
סטטוס נוכחי: ${suggestion.status || '-'}
תאריך קליטה: ${formatDateTime(suggestion.createdAt || suggestion.date)}

סימון כפילות:
${duplicateText}

כדאי להיכנס למערכת ולעבור על ההצעה.`,
    html: `
      <div dir="rtl" style="font-family:Arial,sans-serif;line-height:1.8;color:#102a43">
        <h2 style="margin-bottom:8px;">התקבלה הצעה חדשה במערכת IdeaForce</h2>
        <p style="margin-top:0;">נוספה הצעה חדשה ומומלץ לעבור עליה בממשק הניהולי.</p>
        <table style="border-collapse:collapse;width:100%;max-width:640px;">
          <tbody>
            <tr><td><strong>מספר הצעה</strong></td><td>${suggestion.id}</td></tr>
            <tr><td><strong>שם ההצעה</strong></td><td>${suggestion.title || '-'}</td></tr>
            <tr><td><strong>מגיש</strong></td><td>${soldierName}</td></tr>
            <tr><td><strong>תחום</strong></td><td>${suggestion.domain || suggestion.otherDomain || '-'}</td></tr>
            <tr><td><strong>יחידה</strong></td><td>${suggestion.unit || '-'}</td></tr>
            <tr><td><strong>סטטוס נוכחי</strong></td><td>${suggestion.status || '-'}</td></tr>
            <tr><td><strong>תאריך קליטה</strong></td><td>${formatDateTime(suggestion.createdAt || suggestion.date)}</td></tr>
            <tr><td><strong>כפילות אפשרית</strong></td><td>${duplicateInfo?.isDuplicate ? 'כן' : 'לא'}</td></tr>
            ${duplicateInfo?.isDuplicate ? `<tr><td><strong>הצעה קשורה</strong></td><td>${duplicateInfo.duplicateOfId || '-'} | ${duplicateInfo.duplicateOfTitle || '-'}</td></tr>` : ''}
          </tbody>
        </table>
      </div>
    `
  };
}

// בונה את המייל שהחייל מקבל כאשר סטטוס ההצעה שלו משתנה.
function buildSoldierStatusEmail(suggestion, status, note = '') {
  const soldierName = suggestion.soldier?.fullName || suggestion.soldier?.soldierName || '';
  const lastUpdateDate = suggestion.updatedAt || new Date().toISOString();

  return {
    from: createMailFrom(),
    to: suggestion.soldier.email,
    subject: `עדכון סטטוס להצעה ${suggestion.id}: ${suggestion.title || 'ללא כותרת'}`,
    text: `שלום ${soldierName},

הסטטוס של ההצעה שלך עודכן במערכת IdeaForce.

מספר הצעה: ${suggestion.id}
שם ההצעה: ${suggestion.title || '-'}
סטטוס חדש: ${status || '-'}
תאריך עדכון: ${formatDateTime(lastUpdateDate)}
${note ? `הערת מנהל: ${note}` : ''}

תודה על היוזמה והמעורבות.`,
    html: `
      <div dir="rtl" style="font-family:Arial,sans-serif;line-height:1.8;color:#102a43">
        <h2 style="margin-bottom:8px;">סטטוס ההצעה שלך עודכן</h2>
        <p style="margin-top:0;">המערכת עדכנה את מצב ההצעה וניתן לראות זאת גם באזור האישי.</p>
        <table style="border-collapse:collapse;width:100%;max-width:640px;">
          <tbody>
            <tr><td><strong>מספר הצעה</strong></td><td>${suggestion.id}</td></tr>
            <tr><td><strong>שם ההצעה</strong></td><td>${suggestion.title || '-'}</td></tr>
            <tr><td><strong>סטטוס חדש</strong></td><td>${status || '-'}</td></tr>
            <tr><td><strong>תאריך עדכון</strong></td><td>${formatDateTime(lastUpdateDate)}</td></tr>
            ${note ? `<tr><td><strong>הערת מנהל</strong></td><td>${note}</td></tr>` : ''}
          </tbody>
        </table>
      </div>
    `
  };
}

// בונה את מייל יצירת הקשר שנשלח למנהלת המערכת מתוך מסך הבית.
function buildManagerContactEmail({ fullName, phone, squadron, notes }) {
  return {
    from: createMailFrom(),
    to: MANAGER_EMAIL,
    subject: `פנייה חדשה למנהלת המערכת מאת ${fullName || 'חייל'}`,
    text: `התקבלה פנייה חדשה מתוך מסך הפתיחה.

שם החייל: ${fullName || '-'}
טלפון: ${phone || '-'}
טייסת: ${squadron || '-'}
הערות: ${notes || '-'}`,
    html: `
      <div dir="rtl" style="font-family:Arial,sans-serif;line-height:1.8;color:#102a43">
        <h2 style="margin-bottom:8px;">התקבלה פנייה חדשה למנהלת המערכת</h2>
        <table style="border-collapse:collapse;width:100%;max-width:640px;">
          <tbody>
            <tr><td><strong>שם החייל</strong></td><td>${fullName || '-'}</td></tr>
            <tr><td><strong>טלפון</strong></td><td>${phone || '-'}</td></tr>
            <tr><td><strong>טייסת</strong></td><td>${squadron || '-'}</td></tr>
            <tr><td><strong>הערות</strong></td><td>${notes || '-'}</td></tr>
          </tbody>
        </table>
      </div>
    `
  };
}

// שולח פינג יזום לשרת כדי לצמצם מצבי שינה בפלטפורמות חיצוניות.
function performKeepAlivePing(targetUrl) {
  try {
    const parsedUrl = new URL(targetUrl);
    const client = parsedUrl.protocol === 'https:' ? https : http;

    const request = client.get(parsedUrl, (response) => {
      response.resume();
      console.log(`Keep-alive ping status: ${response.statusCode}`);
    });

    request.on('error', (error) => {
      console.error('Keep-alive ping failed:', error.message);
    });

    request.setTimeout(10000, () => {
      request.destroy(new Error('Ping timeout'));
    });
  } catch (error) {
    console.error('Keep-alive configuration is invalid:', error.message);
  }
}

// מפעיל מנגנון ping מחזורי רק כאשר הוגדר לכך env מתאים.
function startKeepAlive() {
  // חשוב: פינג פנימי עוזר רק אם התהליך כבר רץ. בשרתים שנרדמים באמת עדיין צריך שירות חיצוני
  // כמו UptimeRobot שיפגע בנתיב health באופן קבוע.
  if (!KEEP_ALIVE_ENABLED || !KEEP_ALIVE_URL) {
    return;
  }

  const intervalMs = Math.max(KEEP_ALIVE_INTERVAL_MINUTES, 1) * 60 * 1000;
  console.log(`Keep-alive started for ${KEEP_ALIVE_URL} every ${KEEP_ALIVE_INTERVAL_MINUTES} minutes`);

  performKeepAlivePing(KEEP_ALIVE_URL);
  setInterval(() => performKeepAlivePing(KEEP_ALIVE_URL), intervalMs);
}

const suggestionSchema = new mongoose.Schema({
  id: String,
  date: String,
  status: String,
  // שדות שמאפשרים לשמור הצעה גם אם היא חשודה ככפילות, בלי לחסום את המגיש.
  isDuplicate: {
    type: Boolean,
    default: false
  },
  // החלטת המנהל לגבי הכפילות כדי להפוך סימון אוטומטי להחלטה ניהולית אמיתית.
  duplicateReviewStatus: {
    type: String,
    default: 'not_checked'
  },
  duplicateReviewNote: String,
  duplicateReviewedAt: String,
  duplicateOfId: String,
  duplicateOfTitle: String,
  duplicateReason: String,
  duplicateScore: Number,
  duplicateCheckedAt: String,
  displayInCommittee: {
    type: Boolean,
    default: false
  },
  committeeDate: String,
  managerNotificationSentAt: String,
  managerNotificationError: String,
  statusNotificationAttemptedAt: String,
  statusNotificationSentAt: String,
  statusNotificationError: String,
  classification: String,
  title: String,
  currentState: String,
  proposal: String,
  improvement: String,
  domain: String,
  otherDomain: String,
  unit: String,
  gaf: String,
  soldier: {
    fullName: String,
    soldierName: String,
    idNumber: String,
    phone: String,
    email: String,
    rank: String,
    serviceType: String
  },
  history: [{ date: String, status: String, note: String, emailSent: Boolean, emailError: String, emailAttemptedAt: String }]
}, { timestamps: true });

const Suggestion = mongoose.model('Suggestion', suggestionSchema);

const adminSchema = new mongoose.Schema({
  username: { type: String, required: true, unique: true },
  passwordHash: { type: String, required: true },
  role: { type: String, default: 'admin' },
  failedAttempts: { type: Number, default: 0 },
  lockedUntil: { type: Date, default: null },
  lastLoginAt: { type: Date, default: null }
}, { timestamps: true });

const Admin = mongoose.model('Admin', adminSchema);

// One-time codes live in their own (new) collection; only an HMAC of the code is stored.
const soldierOtpSchema = new mongoose.Schema({
  idNumber: { type: String, required: true, index: true },
  email: { type: String, required: true },
  codeHash: { type: String, required: true },
  attempts: { type: Number, default: 0 },
  usedAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } }
});

const SoldierOtp = mongoose.model('SoldierOtp', soldierOtpSchema);

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const OTP_COOLDOWN_MS = 60 * 1000;
const OTP_MAX_PER_HOUR = 6;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ALLOWED_SUGGESTION_FIELDS = new Set([
  'classification', 'title', 'currentState', 'proposal', 'improvement',
  'domain', 'otherDomain', 'unit', 'gaf', 'soldier'
]);
const ALLOWED_SOLDIER_FIELDS = new Set([
  'fullName', 'soldierName', 'idNumber', 'phone', 'email', 'rank', 'serviceType'
]);
const ALLOWED_DOMAINS = new Set(['הדרכה', 'איכות', 'אחזקה', 'מנהלתי', 'בטיחותי', 'אחר']);
const ALLOWED_UNITS = new Set([
  'תחזוקה', 'ירוט 820', 'הדרכה ותעופה', 'מנהלה', 'גדוד 533',
  'מגמת פיקוד', 'מגמת יסודות', 'לשכת הבסיס', 'מפקדת המחנה'
]);
const ALLOWED_RANKS = new Set([
  'טוראי', 'רב״ט', 'סמל', 'סמ״ר', 'רס״ל', 'רס״ר', 'רס״מ', 'רס״ב', 'רנ״ג',
  'סג״מ', 'סגן', 'סרן', 'רס״ן', 'אע״צ'
]);
const ALLOWED_SERVICE_TYPES = new Set(['חובה', 'קבע', 'מילואים', 'אזרח עובד צה״ל']);
const ALLOWED_STATUSES = new Set(['בהמתנה', 'בטיפול', 'מאושר', 'נדחה']);
const ALLOWED_DUPLICATE_DECISIONS = new Set([
  'suspected', 'confirmed_duplicate', 'improved_version', 'not_duplicate'
]);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyFields(value, allowedFields) {
  return Object.keys(value).every((key) => allowedFields.has(key));
}

function validText(value, maxLength, required = false) {
  return typeof value === 'string'
    && value.length <= maxLength
    && (!required || value.trim().length > 0);
}

function validateSuggestionPayload(body) {
  if (!isRecord(body) || !hasOnlyFields(body, ALLOWED_SUGGESTION_FIELDS)) {
    return 'מבנה נתוני ההצעה אינו תקין.';
  }

  if (body.classification !== 'בלמ״ס' && body.classification !== 'בלמ"ס') {
    return 'ניתן להגיש במערכת הצעות בסיווג בלמ״ס בלבד.';
  }

  const requiredTextFields = [
    ['title', 200], ['currentState', 5000], ['proposal', 5000], ['domain', 80], ['unit', 120]
  ];
  for (const [field, maxLength] of requiredTextFields) {
    if (!validText(body[field], maxLength, true)) {
      return `השדה ${field} הוא חובה או חורג מהאורך המותר.`;
    }
  }

  if (!ALLOWED_DOMAINS.has(body.domain)) {
    return 'יש לבחור תחום מתוך הרשימה.';
  }
  if (!ALLOWED_UNITS.has(body.unit)) {
    return 'יש לבחור יחידה מתוך הרשימה.';
  }
  if (body.domain === 'אחר' && !validText(body.otherDomain, 120, true)) {
    return 'יש לפרט את התחום האחר.';
  }
  if (body.otherDomain !== undefined && !validText(body.otherDomain, 120)) {
    return 'פירוט התחום חורג מהאורך המותר.';
  }
  if (body.improvement !== undefined && !validText(body.improvement, 2000)) {
    return 'תיאור השיפור חורג מהאורך המותר.';
  }
  if (body.gaf !== undefined && !validText(body.gaf, 120)) {
    return 'שם הגף או המחלקה חורג מהאורך המותר.';
  }

  const soldier = body.soldier;
  if (!isRecord(soldier) || !hasOnlyFields(soldier, ALLOWED_SOLDIER_FIELDS)) {
    return 'פרטי המגיש אינם תקינים.';
  }
  if (soldier.soldierName !== undefined && !validText(soldier.soldierName, 120)) {
    return 'שם המגיש חייב להיות טקסט באורך של עד 120 תווים.';
  }
  for (const [field, maxLength] of [['fullName', 120], ['idNumber', 9], ['phone', 10], ['email', 254], ['rank', 40], ['serviceType', 40]]) {
    if (!validText(soldier[field], maxLength, true)) {
      return 'יש למלא את כל פרטי המגיש באורך המותר.';
    }
  }
  if (!/^\d{9}$/.test(soldier.idNumber)) {
    return 'תעודת הזהות חייבת להכיל 9 ספרות.';
  }
  if (!/^\d{10}$/.test(soldier.phone)) {
    return 'מספר הטלפון חייב להכיל 10 ספרות.';
  }
  if (!EMAIL_PATTERN.test(soldier.email)) {
    return 'כתובת הדוא״ל אינה תקינה.';
  }
  if (!ALLOWED_RANKS.has(soldier.rank) || !ALLOWED_SERVICE_TYPES.has(soldier.serviceType)) {
    return 'יש לבחור דרגה וסוג שירות מתוך הרשימות.';
  }

  return null;
}

function validateStatusPayload(body) {
  if (!isRecord(body) || !hasOnlyFields(body, new Set(['status', 'note']))) {
    return 'מבנה בקשת עדכון הסטטוס אינו תקין.';
  }
  if (typeof body.status !== 'string' || !ALLOWED_STATUSES.has(body.status)) {
    return 'הסטטוס שנבחר אינו מותר.';
  }
  if (body.note !== undefined && !validText(body.note, 2000)) {
    return 'הערת המנהל חייבת להיות טקסט באורך של עד 2000 תווים.';
  }
  return null;
}

function validateCommitteePayload(body) {
  if (!isRecord(body) || !hasOnlyFields(body, new Set(['displayInCommittee', 'committeeDate']))) {
    return 'מבנה בקשת הוועדה אינו תקין.';
  }
  if (typeof body.displayInCommittee !== 'boolean') {
    return 'החלטת ההצגה בוועדה חייבת להיות כן או לא.';
  }
  if (body.committeeDate !== undefined && typeof body.committeeDate !== 'string') {
    return 'תאריך הוועדה חייב להיות תאריך תקין.';
  }
  if (body.committeeDate) {
    const parsedDate = /^\d{4}-\d{2}-\d{2}$/.test(body.committeeDate)
      ? new Date(`${body.committeeDate}T00:00:00.000Z`)
      : null;
    if (!parsedDate || Number.isNaN(parsedDate.getTime())
      || parsedDate.toISOString().slice(0, 10) !== body.committeeDate) {
      return 'תאריך הוועדה חייב להיות תאריך תקין.';
    }
  }
  if (!body.displayInCommittee && body.committeeDate) {
    return 'אין להזין תאריך ועדה כאשר ההצעה אינה מיועדת להצגה.';
  }
  return null;
}

function validateDuplicateReviewPayload(body) {
  if (!isRecord(body) || !hasOnlyFields(body, new Set(['reviewStatus', 'reviewNote']))) {
    return 'מבנה בקשת בדיקת הכפילות אינו תקין.';
  }
  if (typeof body.reviewStatus !== 'string' || !ALLOWED_DUPLICATE_DECISIONS.has(body.reviewStatus)) {
    return 'החלטת הכפילות שנבחרה אינה מותרת.';
  }
  if (body.reviewNote !== undefined && !validText(body.reviewNote, 2000)) {
    return 'הערת הכפילות חייבת להיות טקסט באורך של עד 2000 תווים.';
  }
  return null;
}

function hashOtp(code, idNumber, email) {
  return crypto.createHmac('sha256', JWT_SECRET).update(`${idNumber}:${email}:${code}`).digest('hex');
}

function hashesMatch(a, b) {
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function buildOtpEmail(email, code) {
  return {
    from: createMailFrom(),
    to: email,
    subject: 'קוד אימות לצפייה בהצעות שלך ב-IdeaForce',
    text: `קוד האימות שלך: ${code}\nהקוד תקף ל-10 דקות בלבד. אם לא ביקשת קוד, אפשר להתעלם מההודעה.`,
    html: `<div dir="rtl" style="font-family:Arial,sans-serif;line-height:1.8;color:#102a43"><h2>קוד אימות לצפייה בהצעות</h2><p style="font-size:28px;letter-spacing:6px;"><strong>${code}</strong></p><p>הקוד תקף ל-10 דקות בלבד. אם לא ביקשת קוד, אפשר להתעלם מההודעה.</p></div>`
  };
}

async function ensureDefaultAdmin() {
  const username = (process.env.ADMIN_USERNAME || 'admin').trim();
  const rawPassword = process.env.ADMIN_PASSWORD || '';

  if (!username || !rawPassword) {
    console.warn('Admin bootstrap skipped: set ADMIN_USERNAME and ADMIN_PASSWORD to enable secure admin login.');
    return;
  }

  const existing = await Admin.findOne({ username });
  if (existing) {
    return;
  }

  const passwordHash = await hashPassword(rawPassword);
  await Admin.create({ username, passwordHash, role: 'admin' });
  console.log('Default admin account created successfully.');
}

app.get('/api/health', async (req, res) => {
  const mongoConnected = mongoose.connection.readyState === 1;

  res.json({
    status: 'ok',
    uptimeSeconds: Math.round(process.uptime()),
    mongoConnected,
    managerEmailConfigured: Boolean(MANAGER_EMAIL),
    mailConfigured: Boolean(MAIL_USER && MAIL_PASSWORD && MANAGER_EMAIL),
    mailTransportReady,
    mailTransportOptions: transporters.length,
    activeMailTransportOption: activeTransporterIndex >= 0 ? activeTransporterIndex + 1 : 0,
    timestamp: new Date().toISOString()
  });
});

// Soldier proves ownership with a one-time code sent to the email saved on the suggestion.
// The response is identical whether or not the ID exists, so neither IDs nor emails leak.
app.post('/api/suggestions/otp/request', async (req, res) => {
  const genericReply = { message: 'If suggestions exist for this ID with a valid email, a code was sent.' };

  try {
    const idNumber = typeof req.body?.idNumber === 'string' ? req.body.idNumber.trim() : '';
    if (!/^\d{9}$/.test(idNumber)) {
      return res.status(400).json({ error: 'A valid 9-digit ID number is required.' });
    }

    const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
    const recent = await SoldierOtp.find({ idNumber, createdAt: { $gte: hourAgo } });
    const newest = recent.reduce((max, item) => Math.max(max, new Date(item.createdAt).getTime()), 0);
    if (recent.length >= OTP_MAX_PER_HOUR || Date.now() - newest < OTP_COOLDOWN_MS) {
      return res.json(genericReply);
    }

    const suggestions = await Suggestion.find({ 'soldier.idNumber': idNumber });
    const emails = [...new Set(suggestions
      .map((item) => String(item.soldier?.email || '').trim().toLowerCase())
      .filter((email) => EMAIL_PATTERN.test(email)))].slice(0, 3);

    if (emails.length === 0) {
      return res.json(genericReply);
    }

    await SoldierOtp.updateMany({ idNumber, usedAt: null }, { $set: { usedAt: new Date() } });

    for (const email of emails) {
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      await SoldierOtp.create({
        idNumber,
        email,
        codeHash: hashOtp(code, idNumber, email),
        expiresAt: new Date(Date.now() + OTP_TTL_MS)
      });

      const result = await sendEmailWithRetry(buildOtpEmail(email, code));
      if (!result.success) {
        console.error('OTP email was not delivered:', result.error);
      }
    }

    return res.json(genericReply);
  } catch (err) {
    console.error('OTP request failed:', err.message);
    return res.status(500).json({ error: 'Failed to process request' });
  }
});

app.post('/api/suggestions/otp/verify', async (req, res) => {
  try {
    const idNumber = typeof req.body?.idNumber === 'string' ? req.body.idNumber.trim() : '';
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    if (!/^\d{9}$/.test(idNumber) || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: 'Valid ID number and 6-digit code are required.' });
    }

    const active = await SoldierOtp.find({ idNumber, usedAt: null, expiresAt: { $gt: new Date() } });
    const usable = active.filter((item) => item.attempts < OTP_MAX_ATTEMPTS);
    if (active.length > 0 && usable.length === 0) {
      return res.status(429).json({ error: 'Too many failed attempts. Request a new code.' });
    }

    let matched = null;
    for (const item of usable) {
      if (hashesMatch(hashOtp(code, idNumber, item.email), item.codeHash)) {
        matched = item;
        break;
      }
    }

    if (!matched) {
      for (const item of usable) {
        item.attempts += 1;
        await item.save();
      }
      return res.status(401).json({ error: 'Invalid or expired code.' });
    }

    matched.usedAt = new Date();
    await matched.save();

    const suggestions = await Suggestion.find({ 'soldier.idNumber': idNumber }).sort({ createdAt: -1 });
    return res.json(suggestions.filter(
      (item) => String(item.soldier?.email || '').trim().toLowerCase() === matched.email
    ));
  } catch (err) {
    console.error('OTP verify failed:', err.message);
    return res.status(500).json({ error: 'Failed to process request' });
  }
});

app.get('/api/admin/csrf', requireAuth, requireAdmin, (req, res) => {
  const csrfToken = req.cookies?.[CSRF_COOKIE_NAME] || crypto.randomBytes(32).toString('hex');
  res.cookie(CSRF_COOKIE_NAME, csrfToken, {
    httpOnly: false,
    secure: process.env.NODE_ENV === 'production' || process.env.USE_HTTPS === 'true',
    sameSite: 'lax',
    maxAge: AUTH_COOKIE_MAX_AGE
  });
  res.json({ csrfToken });
});

app.post('/api/admin/login', async (req, res) => {
  try {
    if (!isRecord(req.body) || !hasOnlyFields(req.body, new Set(['username', 'password']))) {
      return res.status(400).json({ error: 'מבנה בקשת ההתחברות אינו תקין.' });
    }

    const { username, password } = req.body;

    if (!validText(username, 80, true) || typeof password !== 'string'
      || password.length === 0 || password.length > 256) {
      return res.status(400).json({ error: 'Username and password are required.' });
    }

    const admin = await Admin.findOne({ username: username.trim() });
    if (!admin) {
      return res.status(401).json({ error: 'Invalid credentials.' });
    }

    const lockActive = admin.lockedUntil && new Date(admin.lockedUntil).getTime() > Date.now();
    if (lockActive) {
      return res.status(429).json({ error: 'Too many failed attempts. Please try again later.' });
    }

    const validPassword = await verifyPassword(password, admin.passwordHash);
    if (!validPassword) {
      admin.failedAttempts = (admin.failedAttempts || 0) + 1;
      if (admin.failedAttempts >= 5) {
        admin.lockedUntil = new Date(Date.now() + 15 * 60 * 1000);
      }
      await admin.save();
      return res.status(401).json({ error: 'Invalid credentials.' });
    }

    admin.failedAttempts = 0;
    admin.lockedUntil = null;
    admin.lastLoginAt = new Date();
    await admin.save();

    const csrfToken = crypto.randomBytes(32).toString('hex');
    const token = createAdminToken({
      id: admin._id.toString(),
      username: admin.username,
      role: admin.role
    }, JWT_SECRET, JWT_EXPIRES_IN);

    setAuthCookies(res, token, csrfToken);
    return res.json({ message: 'Login successful.', csrfToken });
  } catch (error) {
    console.error('Admin login error:', error);
    return res.status(500).json({ error: 'Login failed.' });
  }
});

app.get('/api/admin/session', requireAuth, requireAdmin, (req, res) => {
  res.json({ authenticated: true, user: { username: req.user.username, role: req.user.role } });
});

app.post('/api/admin/logout', (req, res) => {
  clearAuthCookies(res);
  res.json({ message: 'Logged out.' });
});

app.get('/api/admin/suggestions', requireAuth, requireAdmin, async (req, res) => {
  try {
    const suggestions = await Suggestion.find().sort({ createdAt: -1 });
    res.json(suggestions);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch suggestions' });
  }
});

app.post('/api/contact-manager', async (req, res) => {
  try {
    const { fullName, phone, squadron, notes } = req.body;

    if (!fullName || !phone || !squadron || !notes) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    if (!MANAGER_EMAIL) {
      return res.status(500).json({ error: 'Manager email is not configured' });
    }

    const emailResult = await sendEmailWithRetry(buildManagerContactEmail({ fullName, phone, squadron, notes }));
    if (!emailResult.success) {
      return res.status(500).json({
        error: 'לא ניתן לשלוח את הפנייה כרגע. נסו שוב מאוחר יותר.',
        attempts: emailResult.attempts || 0
      });
    }

    res.status(201).json({
      message: 'Message sent',
      emailSent: true,
      attempts: emailResult.attempts || 1
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to send contact message' });
  }
});

app.post('/api/suggestions', async (req, res) => {
  try {
    const validationError = validateSuggestionPayload(req.body);
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }

    const newTitle = req.body.title || '';
    const newCombinedText = `
      ${req.body.title || ''}
      ${req.body.currentState || ''}
      ${req.body.proposal || ''}
      ${req.body.improvement || ''}
    `;

    const allSuggestions = await Suggestion.find({}, {
      title: 1,
      currentState: 1,
      proposal: 1,
      improvement: 1,
      id: 1
    });

    let duplicateSuggestion = null;
    let duplicateReason = '';
    let duplicateScore = 0;

    // משווים גם כותרת וגם תוכן מלא כדי לזהות כפילויות חכמות ולא רק התאמה מדויקת.
    for (const existingSuggestion of allSuggestions) {
      const existingTitle = existingSuggestion.title || '';
      const existingCombinedText = `
        ${existingSuggestion.title || ''}
        ${existingSuggestion.currentState || ''}
        ${existingSuggestion.proposal || ''}
        ${existingSuggestion.improvement || ''}
      `;

      const titleSimilarity = calculateSimilarity(newTitle, existingTitle);
      const contentSimilarity = calculateSimilarity(newCombinedText, existingCombinedText);

      const normalizedNewTitle = normalizeText(newTitle);
      const normalizedExistingTitle = normalizeText(existingTitle);

      const isExactTitleMatch = normalizedNewTitle === normalizedExistingTitle;
      const isVerySimilar = titleSimilarity >= 0.8 || contentSimilarity >= 0.6;

      if (isExactTitleMatch || isVerySimilar) {
        duplicateSuggestion = existingSuggestion;
        duplicateReason = isExactTitleMatch
          ? 'exact-title-match'
          : titleSimilarity >= 0.8
            ? 'similar-title'
            : 'similar-content';
        duplicateScore = Math.max(titleSimilarity, contentSimilarity);
        break;
      }
    }

    const count = await Suggestion.countDocuments();
    const newId = `2026-${String(count + 1).padStart(3, '0')}`;
    const today = new Date().toLocaleDateString('he-IL');
    const isDuplicate = Boolean(duplicateSuggestion);
    const initialNote = isDuplicate
      ? `הוגש על ידי החייל וסומן ככפילות אפשרית מול ${duplicateSuggestion.id || 'הצעה קיימת'}`
      : 'הוגש על ידי החייל';

    const newSuggestion = new Suggestion({
      ...req.body,
      id: newId,
      date: today,
      isDuplicate,
      duplicateReviewStatus: isDuplicate ? 'suspected' : 'not_checked',
      duplicateReviewNote: '',
      duplicateReviewedAt: '',
      // שומרים קישור להצעה הקיימת כדי שהמנהל יוכל לבדוק קשר ביניהן.
      duplicateOfId: duplicateSuggestion?.id || '',
      duplicateOfTitle: duplicateSuggestion?.title || '',
      duplicateReason,
      duplicateScore,
      duplicateCheckedAt: new Date().toISOString(),
      displayInCommittee: false,
      managerNotificationSentAt: '',
      managerNotificationError: '',
      status: 'בהמתנה',
      history: [
        {
          date: new Date().toISOString(),
          status: 'בהמתנה',
          note: initialNote
        }
      ]
    });

    await newSuggestion.save();

    const duplicateInfo = isDuplicate
      ? {
          isDuplicate: true,
          duplicateOfId: duplicateSuggestion?.id || '',
          duplicateOfTitle: duplicateSuggestion?.title || '',
          duplicateReason,
          duplicateScore
        }
      : {
          isDuplicate: false
        };

    let emailSent = false;
    let emailError = '';
    let emailAttempts = 0;

    if (!MANAGER_EMAIL) {
      emailError = 'Manager email is not configured';
    } else {
      const emailResult = await sendEmailWithRetry(buildManagerSuggestionEmail(newSuggestion.toObject(), duplicateInfo));
      emailSent = emailResult.success;
      emailError = emailResult.error || '';
      emailAttempts = emailResult.attempts || 0;
    }

    newSuggestion.managerNotificationSentAt = emailSent ? new Date().toISOString() : '';
    newSuggestion.managerNotificationError = emailSent ? '' : emailError;
    await newSuggestion.save();

    const publicSuggestion = newSuggestion.toObject();
    delete publicSuggestion.managerNotificationError;

    res.status(201).json({
      ...publicSuggestion,
      duplicateInfo,
      emailSent,
      emailError: emailSent ? '' : 'לא ניתן לשלוח הודעת עדכון למנהל.',
      emailAttempts
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to save' });
  }
});

app.patch('/api/admin/suggestions/:id/status', requireAuth, requireAdmin, requireAdminCsrf, async (req, res) => {
  try {
    const validationError = validateStatusPayload(req.body);
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }
    const { status, note } = req.body;

    const suggestion = await Suggestion.findOne({ id: req.params.id });

    if (!suggestion) {
      return res.status(404).json({ error: 'Not found' });
    }

    suggestion.status = status;
    suggestion.history.push({
      date: new Date().toISOString(),
      status,
      note: note || 'עדכון מנהל'
    });
    suggestion.statusNotificationAttemptedAt = new Date().toISOString();
    suggestion.statusNotificationSentAt = '';
    suggestion.statusNotificationError = '';

    await suggestion.save();

    let emailSent = false;
    let emailError = '';

    if (suggestion.soldier?.email && EMAIL_PATTERN.test(suggestion.soldier.email)) {
      const emailResult = await sendEmail(buildSoldierStatusEmail(suggestion.toObject(), status, note || ''));
      emailSent = emailResult.success;
      if (emailSent) {
        suggestion.statusNotificationSentAt = new Date().toISOString();
      } else {
        suggestion.statusNotificationError = 'Email delivery failed';
        emailError = 'לא ניתן היה לשלוח את הודעת הדוא״ל למגיש.';
      }
    } else {
      suggestion.statusNotificationError = 'Recipient email is missing or invalid';
      emailError = 'לא קיימת כתובת דוא״ל תקינה למגיש.';
    }

    const historyEntry = suggestion.history[suggestion.history.length - 1];
    historyEntry.emailSent = emailSent;
    historyEntry.emailError = suggestion.statusNotificationError;
    historyEntry.emailAttemptedAt = suggestion.statusNotificationAttemptedAt;
    await suggestion.save();

    return res.json({
      suggestion,
      emailSent,
      emailError
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Update failed' });
  }
});

app.patch('/api/admin/suggestions/:id/committee', requireAuth, requireAdmin, requireAdminCsrf, async (req, res) => {
  try {
    const validationError = validateCommitteePayload(req.body);
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }
    const { displayInCommittee, committeeDate } = req.body;

    const suggestion = await Suggestion.findOne({ id: req.params.id });

    if (!suggestion) {
      return res.status(404).json({ error: 'Not found' });
    }

    suggestion.displayInCommittee = Boolean(displayInCommittee);
    suggestion.committeeDate = suggestion.displayInCommittee ? (committeeDate || '') : '';
    suggestion.history.push({
      date: new Date().toISOString(),
      status: suggestion.status,
      note: suggestion.displayInCommittee
        ? `סומן להצגה בוועדת ייעול${suggestion.committeeDate ? ` בתאריך ${suggestion.committeeDate}` : ''}`
        : 'הוסר מהצגה בוועדת ייעול'
    });

    await suggestion.save();
    return res.json(suggestion);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Committee update failed' });
  }
});

app.patch('/api/admin/suggestions/:id/duplicate-review', requireAuth, requireAdmin, requireAdminCsrf, async (req, res) => {
  try {
    const validationError = validateDuplicateReviewPayload(req.body);
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }
    const { reviewStatus, reviewNote } = req.body;

    const suggestion = await Suggestion.findOne({ id: req.params.id });

    if (!suggestion) {
      return res.status(404).json({ error: 'Not found' });
    }

    suggestion.duplicateReviewStatus = reviewStatus;
    suggestion.duplicateReviewNote = reviewNote || '';
    suggestion.duplicateReviewedAt = new Date().toISOString();

    if (reviewStatus === 'not_duplicate') {
      suggestion.isDuplicate = false;
    } else if (reviewStatus === 'confirmed_duplicate' || reviewStatus === 'improved_version' || reviewStatus === 'suspected') {
      suggestion.isDuplicate = true;
    }

    suggestion.history.push({
      date: new Date().toISOString(),
      status: suggestion.status,
      note: `Duplicate review: ${reviewStatus}${reviewNote ? ` | ${reviewNote}` : ''}`
    });

    await suggestion.save();

    return res.json(suggestion);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Duplicate review failed' });
  }
});

app.delete('/api/admin/suggestions/:id', requireAuth, requireAdmin, requireAdminCsrf, async (req, res) => {
  try {
    const { id } = req.params;

    let result = await Suggestion.findOneAndDelete({ id });
    if (!result) {
      result = await Suggestion.findByIdAndDelete(id);
    }

    if (result) {
      return res.json({ message: 'Deleted' });
    }

    return res.status(404).json({ error: 'Not found' });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Delete failed' });
  }
});

app.get(/.*/, (req, res) => {
  const indexPath = path.join(buildPath, 'index.html');

  if (fs.existsSync(indexPath)) {
    res.sendFile(indexPath);
  } else {
    res.status(404).send('Build folder not found. Check deployment logs.');
  }
});

module.exports = { app, Suggestion, Admin, SoldierOtp, setMailSender, ensureDefaultAdmin };

if (require.main === module) {
  assertJwtSecretConfigured();

  mongoose.connect(process.env.MONGO_URI, {
    serverSelectionTimeoutMS: 10000
  })
    .then(async () => {
      console.log('Connection Successful: MongoDB Connected!');
      await ensureDefaultAdmin();
      await verifyMailTransporter();
      startKeepAlive();
    })
    .catch((err) => console.error('MongoDB Connection Error:', err.message));

  app.listen(PORT, () => {
    console.log(`IdeaForce Server Running on Port ${PORT}`);
  });
}
