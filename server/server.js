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
const { parseSuggestionRequest, validateAttachment } = require('./attachments');
const suggestionNumbers = require('./suggestion-numbers');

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

// בודק שיש סוד JWT ארוך מספיק לפני שהשרת מאפשר הפעלה. לא מחזיר או שומר סוד, ומונע עליית שירות בהגדרה לא בטוחה.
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

// מקבל את תגובת HTTP ושני טוקנים, ומגדיר עוגיות התחברות ו-CSRF. האסימון נשמר בדפדפן; הפונקציה אינה מאחזרת נתונים או שולחת מייל.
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

// מנקה את עוגיות ההתחברות וה-CSRF בתגובה. לא משנה מסד, הצעות או פרטי משתמש.
function clearAuthCookies(res) {
  const secure = process.env.NODE_ENV === 'production' || process.env.USE_HTTPS === 'true';
  res.clearCookie(AUTH_COOKIE_NAME, { httpOnly: true, secure, sameSite: 'lax' });
  res.clearCookie(CSRF_COOKIE_NAME, { httpOnly: false, secure, sameSite: 'lax' });
}

// מקבלת בקשת HTTP ומחזירה את תוכן JWT מעוגיית ההתחברות או null אם הטוקן חסר או לא תקין. משמשת לאימות בלבד.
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

// Middleware: בודק שהבקשה כוללת JWT תקין ומוסיפה את פרטי המשתמש לבקשה. אם החיבור לא תקין מחזירה 401 ואינה ממשיכה.
function requireAuth(req, res, next) {
  const payload = getAuthPayload(req);

  if (!payload) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  req.user = payload;
  return next();
}

// Middleware: מאמת שהמשתמש שבבקשה בעל תפקיד admin. מחזירה 403 למשתמש לא מורשה ואינה מבצעת שמירה או שליחה.
function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Forbidden' });
  }

  return next();
}

// Middleware: משווה את אסימון CSRF מהעוגיה לכותרת הבקשה בפעולות שינוי. חוסם בקשות אסורות לפני עדכון מסד.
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
// בונה רשימת אפשרויות Nodemailer לפי הגדרות הדואר, ובכך מגדירה את שרת ושלבי האבטחה שיש לנסות. לא שולחת מיילים בעצמה.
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
// יוצרת את אובייקטי ההעברה המרכיבים את רשימת שרתי הדואר. מחזירה מערך transporters ללא שמירת נתוני הצעה.
function buildTransporters() {
  return buildTransportOptionsList().map((options) => nodemailer.createTransport(options));
}

const transporters = buildTransporters();
let activeTransporterIndex = -1;
let mailTransportReady = false;

// בודק בזמן עליית השרת שהחיבור לשרת המיילים באמת תקין.
// מנסה לאמת את ההגדרות מול שרת הדואר הפעיל, ומעדכנת איזה transport אמין לשימוש. בעת העלאה בלבד ואינה שומרת הצעות.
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
// מבטיחה שקיים transport פעיל לפני שליחה. מחזירה true כאשר הדואר מוכן וfalse כשהוא מושבת או נכשל באימות.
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
// מחזירה את אובייקט Nodemailer שנאמת בהצלחה, או null אם אין דואר שמוגדר ומוכן לשליחה.
function getActiveTransporter() {
  if (!mailTransportReady || activeTransporterIndex < 0) {
    return null;
  }

  return transporters[activeTransporterIndex] || null;
}

// מחזיר כתובת שולח אחידה לכל המיילים שהמערכת מפיקה.
// בונה את שדה השולח של הודעת הדואר על פי שם המערכת וכתובת המשתמש המוגדרת. מחזירה מחרוזת דואר בלבד.
function createMailFrom() {
  return `"${MAIL_FROM_NAME}" <${MAIL_USER || MANAGER_EMAIL}>`;
}

// ממיר תאריך גולמי לפורמט תצוגה ידידותי בעברית.
// מקבלת ערך תאריך ומחזירה תצוגה בעברית עבור כותרות ומיילים. אינה משמרת נתונים או מבצעת בקשה למסד.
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
// מנרמלת טקסט לבדיקה כרגילה: מפחיתה רווחים ומורידה סימני פיסוק לצורך השוואת כותרות. מחזירה מחרוזת מנורמלת.
function normalizeText(text = '') {
  return text
    .toString()
    .trim()
    .toLowerCase()
    .replace(/[׳"'.`,/#!$%^&*;:{}=\-_?~()]/g, '')
    .replace(/\s+/g, ' ');
}

// מפרק טקסט לאוסף מילים נקי לצורך השוואת דמיון בין הצעות.
// מפרקת טקסט למילים ייחודיות באמצעות נורמליזציה פשוטה. מחזירה אוסף מילים ששימש לזיהוי דמיון.
function getWordsSet(text = '') {
  const normalized = normalizeText(text);
  return new Set(normalized.split(' ').filter((word) => word.length > 1));
}

// מחשב רמת דמיון בין שתי הצעות לפי חפיפה בין מילים.
// מחשבת מדד דמיון מילולי בין שני טקסטים על בסיס מילים משותפות ומחזירה ציון בין 0 ל-1. אין קריאה או כתיבה למסד.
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
// מקבלת קוד פנימי של סיבת כפילות ומחזירה תיאור עברי מוכן להצגה או למייל.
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
// מאפשר לבדיקות להחליף את פונקציית השליחה בפונקציה מדומה. מקבלת callback ומחליפה את שליחת דואר אמיתית לזמן הריצה.
function setMailSender(fn) {
  mailSenderOverride = fn;
}

// שולח מייל עם timeout כדי שלא ניתקע לנצח במקרה של בעיית SMTP או רשת.
// שולחת הודעת דואר באמצעות transporter קיים ומחזירה הצלחה/שגיאה. מקבלת את אובייקט הודעת Nodemailer; שליחה חיצונית יכולה להתרחש כאן.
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
// מנסה לשלוח הודעת דואר עד מספר ניסיונות, ועוצר בהצלחה ראשונה. מחזירה הצלחה, שגיאה ומספר ניסיונות ללא שמירת ההצעה.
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
// מקבלת הצעה ומידע על כפילות ובונה הודעת דואר למנהל. מחזירה object עם נושא, טקסט ו-HTML; אינה שולחת הדואר.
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
// בונה הודעה לחייל על שינוי סטטוס, כולל הערת מנהל אופציונלית. מקבלת הצעה, סטטוס והערה ומחזירה הודעת Nodemailer.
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
// מקבלת פרטי פנייה מטופס החייל ובונה הודעה למנהלת המערכת. מחזירה אובייקט דואר ולא שולחת אותו.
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
// מבצעת בקשת ping לכתובת keep-alive כדי לשמור את השירות פעיל. מקבלת URL ומחזירה ללא מניפולציה של נתונים.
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
// מפעילה ping תקופתי בהתאם להגדרות סביבת הריצה. אינה נוגעת בהצעות או בחשבונות.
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
  feasibility: { type: String, enum: ['undetermined', 'feasible', 'not_feasible'], default: 'undetermined' },
  committeeDate: String,
  committeeNote: String,
  managerNotificationSentAt: String,
  managerNotificationError: String,
  managerNotificationAttempts: Number,
  statusNotificationAttemptedAt: String,
  statusNotificationSentAt: String,
  statusNotificationError: String,
  submissionFingerprint: { type: String, select: false },
  attachment: {
    filename: String,
    contentType: String,
    size: Number,
    data: { type: Buffer, select: false }
  },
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
  history: [{ date: String, status: String, note: String, emailSent: Boolean, emailError: String, emailAttemptedAt: String, actorId: String, actorUsername: String }]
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

const adminAuditSchema = new mongoose.Schema({
  date: { type: String, required: true },
  action: { type: String, required: true },
  suggestionId: String,
  actorId: String,
  actorUsername: String,
  details: String
}, { timestamps: true });

const AdminAudit = mongoose.model('AdminAudit', adminAuditSchema);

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

// בודקת שהערך הוא אובייקט רגיל ולא מערך או null. מחזירה boolean לשימוש באימות בקשות.
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// מוודאת שהאובייקט מכיל רק שמות שדות מורשים. מחזירה boolean ואינה משנה את האובייקט.
function hasOnlyFields(value, allowedFields) {
  return Object.keys(value).every((key) => allowedFields.has(key));
}

// בודקת מחרוזת לפי אורך ותנאי חובה ומחזירה true/false. משמשת בקבלת טפסים ובאימות נתוני מנהל.
function validText(value, maxLength, required = false) {
  return typeof value === 'string'
    && value.length <= maxLength
    && (!required || value.trim().length > 0);
}

// מאמתת את כל שדות הצעת ייעול, כולל פרטי החייל, תחום, יחידה ותיוק אפשרי. מחזירה הודעת שגיאה או null; אינה שומרת נתונים.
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

// מוסיפה רשומת היסטוריה להצעה וכוללת את מזהה ושם המשתמש המבצע. מקבלת מסמך הצעה, בקשת מנהל ופרטי רשומה; אינה שולחת מייל.
function appendManagerHistory(suggestion, req, entry) {
  suggestion.history.push({
    ...entry,
    actorId: req.user?.id || '',
    actorUsername: req.user?.username || ''
  });
}

// מאמתת בקשת שינוי סטטוס והערה אופציונלית. מחזירה הודעת שגיאה או null ואינה מבצעת עדכון בפני עצמה.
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

// מאמתת שההחלטה היא אחת מערכי ישימות המורשים. מחזירה הודעת שגיאה או null ואינה שומרת במסד.
function validateFeasibilityPayload(body) {
  if (!isRecord(body) || !hasOnlyFields(body, new Set(['feasibility']))
    || !['undetermined', 'feasible', 'not_feasible'].includes(body.feasibility)) {
    return 'יש לבחור החלטת ישימות תקינה.';
  }
  return null;
}

// מאמתת החלטת הצגה לוועדה, תאריך והערה. מחזירה שגיאה מתאימה או null ואינה משנה את ההצעה.
function validateCommitteePayload(body) {
  if (!isRecord(body) || !hasOnlyFields(body, new Set(['displayInCommittee', 'committeeDate', 'committeeNote']))) {
    return 'מבנה בקשת הוועדה אינו תקין.';
  }
  if (typeof body.displayInCommittee !== 'boolean') {
    return 'החלטת ההצגה בוועדה חייבת להיות כן או לא.';
  }
  if (body.committeeDate !== undefined && typeof body.committeeDate !== 'string') {
    return 'תאריך הוועדה חייב להיות תאריך תקין.';
  }
  if (body.committeeNote !== undefined && !validText(body.committeeNote, 2000)) {
    return 'הערת הוועדה חייבת להיות טקסט באורך של עד 2000 תווים.';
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

// מאמתת החלטת מנהל לגבי כפילות והערה נלווית. מחזירה הודעת שגיאה או null ואינה מעדכנת רשומה.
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

// מקבלת קוד, תעודת זהות ודוא״ל ומחזירה גיבוב HMAC עבור אחסון בטוח. אינה שומרת את הקוד המקורי.
function hashOtp(code, idNumber, email) {
  return crypto.createHmac('sha256', JWT_SECRET).update(`${idNumber}:${email}:${code}`).digest('hex');
}

// משווה שני גיבובים בצורה מוגנת לזמן ומחזירה boolean. משתמשת בעיקר לאימות קוד OTP.
function hashesMatch(a, b) {
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

// בונה הודעת OTP עם קוד חד-פעמי לכתובת החייל ומחזירה object דואר. אינה שולחת את המייל.
function buildOtpEmail(email, code) {
  return {
    from: createMailFrom(),
    to: email,
    subject: 'קוד אימות לצפייה בהצעות שלך ב-IdeaForce',
    text: `קוד האימות שלך: ${code}\nהקוד תקף ל-10 דקות בלבד. אם לא ביקשת קוד, אפשר להתעלם מההודעה.`,
    html: `<div dir="rtl" style="font-family:Arial,sans-serif;line-height:1.8;color:#102a43"><h2>קוד אימות לצפייה בהצעות</h2><p style="font-size:28px;letter-spacing:6px;"><strong>${code}</strong></p><p>הקוד תקף ל-10 דקות בלבד. אם לא ביקשת קוד, אפשר להתעלם מההודעה.</p></div>`
  };
}

// יוצר חשבון מנהל ברירת מחדל רק כאשר הגדרות סביבת הריצה מספקות שם וסיסמה. פונקציית הפעלה בשרת, ואינה משמשת למסד דמה אוטומטי.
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

// נתיב בדיקת תקינות: מחזיר מצב חיבור למסד ללא שינוי נתונים. פומלץ עבור בדיקות סביבה.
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
// נתיב בקשת OTP: מקבל תעודת זהות, מאמת מגבלה ושולח קוד לדואר השמור בלבד. שומר hash OTP ולא את הקוד המקורי.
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

// נתיב אימות OTP: מקבל תעודת זהות וקוד, בודק ניסיונות/תפוגה ומחזיר רק הצעות משויכות; אינו מאשר חשבון מנהל.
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

// נתיב מאומת CSRF למנהל: מחזיר אסימון ומגדיר עוגייה, ללא שמירת הצעה או שינוי מסד.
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

// נתיב התחברות מנהל: מאמת שם, סיסמה ונעילה, מעדכן ניסיון/כניסה ושומר cookie/JWT. אינו משנה הצעות.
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

// נתיב אימות סשן מנהל: בודק JWT/הרשאה ומחזיר authenticated או שגיאת הרשאה.
app.get('/api/admin/session', requireAuth, requireAdmin, (req, res) => {
  res.json({ authenticated: true, user: { username: req.user.username, role: req.user.role } });
});

// נתיב יציאה: מנקה עוגיות התחברות ו-CSRF ולא נוגע לנתונים או להיסטוריה.
app.post('/api/admin/logout', (req, res) => {
  clearAuthCookies(res);
  res.json({ message: 'Logged out.' });
});

// נתיב שליפת הצעות למנהל: דורש אימות ומחזיר רשומות ממיון; קריאה בלבד בניגוד לפעולות עדכון.
app.get('/api/admin/suggestions', requireAuth, requireAdmin, async (req, res) => {
  try {
    const suggestions = await Suggestion.find().sort({ createdAt: -1 });
    res.json(suggestions);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch suggestions' });
  }
});

// נתיב הורדת מסמך לצורך מנהל: מאמת הרשאה ומחזיר את הקובץ הבינרי לפי מזהה הצעה.
app.get('/api/admin/suggestions/:id/attachment', requireAuth, requireAdmin, async (req, res) => {
  if (!mongoose.isObjectIdOrHexString(req.params.id)) {
    return res.status(400).json({ error: 'מזהה ההצעה אינו תקין.' });
  }
  try {
    const suggestion = await Suggestion.findById(req.params.id).select('+attachment.data');
    if (!suggestion?.attachment?.data) {
      return res.status(404).json({ error: 'לא נמצא מסמך מצורף להצעה.' });
    }
    res.attachment(suggestion.attachment.filename);
    res.type(suggestion.attachment.contentType);
    res.set('X-Content-Type-Options', 'nosniff');
    return res.send(suggestion.attachment.data);
  } catch (error) {
    console.error('Failed to retrieve attachment');
    return res.status(500).json({ error: 'לא ניתן להוריד את המסמך כרגע.' });
  }
});

// נתיב פנייה למנהל: מאמת פרטי קשר ושולח דואר אם מוגדר. מחזיר סטטוס הצלחה כללית.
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

// בונה תשובת HTTP אחידה להצלחה של הגשת הצעה ומסתירה attachment.data. מקבלת תגובה ורשומה ומחזירה JSON.
function submissionResponse(res, suggestion) {
  const publicSuggestion = suggestion.toObject();
  delete publicSuggestion.managerNotificationError;
  delete publicSuggestion.submissionFingerprint;
  if (publicSuggestion.attachment) delete publicSuggestion.attachment.data;
  const emailSent = Boolean(suggestion.managerNotificationSentAt);
  return res.status(201).json({
    ...publicSuggestion,
    duplicateInfo: suggestion.isDuplicate ? {
      isDuplicate: true,
      duplicateOfId: suggestion.duplicateOfId || '',
      duplicateOfTitle: suggestion.duplicateOfTitle || '',
      duplicateReason: suggestion.duplicateReason || '',
      duplicateScore: suggestion.duplicateScore || 0
    } : { isDuplicate: false },
    emailSent,
    emailError: emailSent ? '' : 'לא ניתן לשלוח הודעת עדכון למנהל.',
    emailAttempts: suggestion.managerNotificationAttempts || 0
  });
}

// ממיר ערך payload למחרוזת יציבה לצורך fingerprint של ניסיון השליחה. מחזירה string ולא שומרת נתונים.
function stableSubmissionValue(value) {
  if (Array.isArray(value)) return value.map(stableSubmissionValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableSubmissionValue(value[key])]));
  }
  return value;
}

// נתיב הגשת הצעה: מאמת payload וקובץ, מזהה כפילות, מקצה מספר ושומר הצעה ומייל למנהל; מטפל ב-idempotency.
app.post('/api/suggestions', parseSuggestionRequest, async (req, res) => {
  let submissionId;
  let fingerprint;
  try {
    const validationError = validateSuggestionPayload(req.body);
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }

    const retryKey = req.get('Idempotency-Key');
    if ((req.is('multipart/form-data') && !retryKey)
      || (retryKey && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(retryKey))) {
      return res.status(400).json({ error: 'מזהה ניסיון השליחה אינו תקין. יש לרענן את הטופס ולנסות שוב.' });
    }

    let attachment;
    try {
      attachment = await validateAttachment(req.file);
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }

    if (retryKey) {
      submissionId = new mongoose.Types.ObjectId(crypto.createHash('sha256').update(`ideaforce-submission:${retryKey}`).digest('hex').slice(0, 24));
      fingerprint = crypto.createHash('sha256')
        .update(JSON.stringify(stableSubmissionValue(req.body)))
        .update(attachment ? JSON.stringify({ filename: attachment.filename, contentType: attachment.contentType }) : '')
        .update(attachment?.data || Buffer.alloc(0))
        .digest('hex');
      const existing = await Suggestion.findById(submissionId).select('+submissionFingerprint');
      if (existing) {
        if (existing.submissionFingerprint !== fingerprint) {
          return res.status(409).json({ error: 'ניסיון השליחה כבר נקלט עם נתונים אחרים. יש לפתוח הצעה חדשה.' });
        }
        return submissionResponse(res, existing);
      }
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

    const newId = await suggestionNumbers.nextSuggestionId(Suggestion);
    const today = new Date().toLocaleDateString('he-IL');
    const isDuplicate = Boolean(duplicateSuggestion);
    const initialNote = isDuplicate
      ? `הוגש על ידי החייל וסומן ככפילות אפשרית מול ${duplicateSuggestion.id || 'הצעה קיימת'}`
      : 'הוגש על ידי החייל';

    const newSuggestion = new Suggestion({
      ...req.body,
      ...(submissionId ? { _id: submissionId, submissionFingerprint: fingerprint } : {}),
      ...(attachment ? { attachment } : {}),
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
    newSuggestion.managerNotificationAttempts = emailAttempts;
    await newSuggestion.save();

    return submissionResponse(res, newSuggestion);
  } catch (err) {
    if (err?.code === 11000 && submissionId && fingerprint) {
      try {
        const existing = await Suggestion.findById(submissionId).select('+submissionFingerprint');
        if (existing?.submissionFingerprint === fingerprint) return submissionResponse(res, existing);
        return res.status(409).json({ error: 'ניסיון השליחה כבר נקלט עם נתונים אחרים. יש לפתוח הצעה חדשה.' });
      } catch (lookupError) {
        console.error('Failed to confirm submission retry');
      }
    }
    console.error(err);
    return res.status(500).json({ error: 'שמירת ההצעה נכשלה. ניתן לנסות שוב.' });
  }
});

// נתיב שינוי סטטוס: דורש מנהל ו-CSRF, שומר סטטוס והיסטוריה עם המבצע ושולח מייל לחייל אם כתובתו תקינה.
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

    // אישור סופי דורש החלטת ישימות חיובית. הצעה חדשה מותרת ללא החלטה; ערכי היסטוריה ישנים אינם משתנים.
    if (status === 'מאושר' && suggestion.feasibility !== 'feasible') {
      return res.status(409).json({ error: 'יש לקבוע תחילה שההצעה ישימה לפני אישורה.' });
    }

    suggestion.status = status;
    appendManagerHistory(suggestion, req, {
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

// נתיב ישימות: דורש הרשאת מנהל, מאמת החלטה ושומר אותה והיסטוריה עם המבצע ללא שינוי סטטוס אוטומטי.
app.patch('/api/admin/suggestions/:id/feasibility', requireAuth, requireAdmin, requireAdminCsrf, async (req, res) => {
  try {
    const validationError = validateFeasibilityPayload(req.body);
    if (validationError) return res.status(400).json({ error: validationError });
    const suggestion = await Suggestion.findOne({ id: req.params.id });
    if (!suggestion) return res.status(404).json({ error: 'Not found' });
    const labels = { undetermined: 'טרם נקבע', feasible: 'ישימה', not_feasible: 'אינה ישימה' };
    suggestion.feasibility = req.body.feasibility;
    appendManagerHistory(suggestion, req, { date: new Date().toISOString(), status: suggestion.status, note: `החלטת ישימות: ${labels[suggestion.feasibility]}` });
    await suggestion.save();
    return res.json(suggestion);
  } catch (error) {
    return res.status(500).json({ error: 'שמירת החלטת הישימות נכשלה.' });
  }
});

// נתיב החלטת ועדה: שומר הצגה, תאריך והערה בהצעה ובהיסטוריה עם המבצע; אינו שולח הזמנה בדואר.
app.patch('/api/admin/suggestions/:id/committee', requireAuth, requireAdmin, requireAdminCsrf, async (req, res) => {
  try {
    const validationError = validateCommitteePayload(req.body);
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }
    const { displayInCommittee, committeeDate, committeeNote } = req.body;

    const suggestion = await Suggestion.findOne({ id: req.params.id });

    if (!suggestion) {
      return res.status(404).json({ error: 'Not found' });
    }

    // הצגה בוועדה מחייבת החלטת ישימות קיימת. ההצעה נשארת ללא החלטה עד שהוועדה בוחרת.
    if (displayInCommittee && (!suggestion.feasibility || suggestion.feasibility === 'undetermined')) {
      return res.status(409).json({ error: 'יש לקבוע תחילה החלטת ישימות לפני הצגת ההצעה בוועדה.' });
    }

    suggestion.displayInCommittee = Boolean(displayInCommittee);
    suggestion.committeeDate = suggestion.displayInCommittee ? (committeeDate || '') : '';
    if (committeeNote !== undefined) suggestion.committeeNote = committeeNote.trim();
    appendManagerHistory(suggestion, req, {
      date: new Date().toISOString(),
      status: suggestion.status,
      note: (suggestion.displayInCommittee
        ? `סומן להצגה בוועדת ייעול${suggestion.committeeDate ? ` בתאריך ${suggestion.committeeDate}` : ''}`
        : 'הוסר מהצגה בוועדת ייעול') + (committeeNote !== undefined && suggestion.committeeNote ? ` | הערת ועדה: ${suggestion.committeeNote}` : '')
    });

    await suggestion.save();
    return res.json(suggestion);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Committee update failed' });
  }
});

// נתיב החלטת כפילות: מאמת מנהל, קובע isDuplicate ומוסיף החלטה והערה והיסטוריה עם המבצע.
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

    appendManagerHistory(suggestion, req, {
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

// נתיב מחיקה למנהל: מאמת הרשאות ומוחק הצעה; מוסיף רשומת audit נפרדת עם המבצע ואינו משנה היסטוריית הצעה קיימת.
app.delete('/api/admin/suggestions/:id', requireAuth, requireAdmin, requireAdminCsrf, async (req, res) => {
  try {
    const { id } = req.params;

    let result = await Suggestion.findOneAndDelete({ id });
    if (!result) {
      result = await Suggestion.findByIdAndDelete(id);
    }

    if (result) {
      await AdminAudit.create({
        date: new Date().toISOString(),
        action: 'delete-suggestion',
        suggestionId: result.id || String(result._id),
        actorId: req.user?.id || '',
        actorUsername: req.user?.username || '',
        details: `Deleted suggestion ${result.title || ''}`.trim()
      });
      return res.json({ message: 'Deleted' });
    }

    return res.status(404).json({ error: 'Not found' });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Delete failed' });
  }
});

// נתיב catch-all: מחזיר את index.html של הלקוח עבור ניווטי React; מחזיר 404 אם build אינו קיים.
app.get(/.*/, (req, res) => {
  const indexPath = path.join(buildPath, 'index.html');

  if (fs.existsSync(indexPath)) {
    res.sendFile(indexPath);
  } else {
    res.status(404).send('Build folder not found. Check deployment logs.');
  }
});

module.exports = { app, Suggestion, Admin, AdminAudit, SoldierOtp, setMailSender, ensureDefaultAdmin };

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
