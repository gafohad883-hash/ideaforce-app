const multer = require('multer');
const { PDFDocument } = require('pdf-lib');
const yauzl = require('yauzl');
const { SaxesParser } = require('saxes');

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_DOCX_BYTES = 30 * 1024 * 1024;
const PDF_TYPE = 'application/pdf';
const DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

const upload = multer({
  storage: multer.memoryStorage(),
  defParamCharset: 'utf8',
  limits: { fileSize: MAX_FILE_BYTES + 1, files: 1, fields: 1, fieldSize: 64 * 1024, parts: 2 }
}).single('attachment');

// Middleware: ממיר את שדה payload ב-multipart לאובייקט JSON ומאמת אותו מול הבקשה. בפרסום קובץ מפעילה אימות והמשך למסד.
function parseSuggestionRequest(req, res, next) {
  if (!req.is('multipart/form-data')) return next();
  return upload(req, res, (error) => {
    if (error) {
      const tooLarge = error.code === 'LIMIT_FILE_SIZE';
      return res.status(tooLarge ? 413 : 400).json({
        error: tooLarge ? 'המסמך גדול מדי. הגודל המרבי הוא 5MB.' : 'לא ניתן לקרוא את המסמך שנשלח. יש לנסות שוב.'
      });
    }
    if (req.file && req.file.size > MAX_FILE_BYTES) {
      return res.status(413).json({ error: 'המסמך גדול מדי. הגודל המרבי הוא 5MB.' });
    }
    try {
      if (typeof req.body.payload !== 'string') throw new Error('Missing payload');
      req.body = JSON.parse(req.body.payload);
      return next();
    } catch (parseError) {
      return res.status(400).json({ error: 'נתוני ההצעה אינם תקינים. יש לנסות שוב.' });
    }
  });
}

// מקבלת קובץ XML בבייטים ושם root/namespace צפויים ומחזירה את ה-Document או שגיאה אם המבנה אינו תקין.
function parseXml(buffer, expectedRoot, expectedNamespace) {
  const parser = new SaxesParser({ xmlns: true });
  let root = false;
  let depth = 0;
  let validType = false;
  parser.on('doctype', () => { throw new Error('DOCTYPE not allowed'); });
  parser.on('opentag', (tag) => {
    if (depth === 0) root = tag.local === expectedRoot && tag.uri === expectedNamespace;
    depth += 1;
    if (expectedRoot === 'Types' && tag.local === 'Override') {
      const attributes = Object.values(tag.attributes);
      const part = attributes.find((item) => item.local === 'PartName')?.value;
      const type = attributes.find((item) => item.local === 'ContentType')?.value;
      if (part === '/word/document.xml' && type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml') {
        validType = true;
      }
    }
  });
  parser.on('closetag', () => { depth -= 1; });
  parser.write(buffer.toString('utf8')).close();
  return root && (expectedRoot !== 'Types' || validType);
}

function validateDocx(buffer) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true, validateEntrySizes: true }, (error, zip) => {
      if (error) return reject(error);
      const names = new Set();
      const required = new Map([
        ['[Content_Types].xml', ['Types', 'http://schemas.openxmlformats.org/package/2006/content-types']],
        ['word/document.xml', ['document', 'http://schemas.openxmlformats.org/wordprocessingml/2006/main']]
      ]);
      let totalBytes = 0;
      let finished = false;
      const fail = (failure) => {
        if (finished) return;
        finished = true;
        zip.close();
        reject(failure);
      };
      zip.on('error', fail);
      zip.on('entry', (entry) => {
        if (finished) return;
        const name = entry.fileName;
        totalBytes += entry.uncompressedSize;
        if (names.has(name) || names.size >= 1000 || totalBytes > MAX_DOCX_BYTES
          || entry.uncompressedSize > 10 * 1024 * 1024 || /(^|\/)\.\.(\/|$)/.test(name)
          || name.startsWith('/') || name.includes('\\') || name.includes('\0')
          || (entry.generalPurposeBitFlag & 1) || /(^|\/)vbaProject\.bin$/i.test(name)) {
          return fail(new Error('Invalid DOCX archive'));
        }
        names.add(name);
        if (name.endsWith('/') && entry.uncompressedSize === 0) return zip.readEntry();
        return zip.openReadStream(entry, (streamError, stream) => {
          if (streamError) return fail(streamError);
          const chunks = [];
          let length = 0;
          stream.on('error', fail);
          stream.on('data', (chunk) => {
            length += chunk.length;
            if (length > 10 * 1024 * 1024) return fail(new Error('DOCX entry too large'));
            if (required.has(name)) chunks.push(chunk);
          });
          stream.on('end', () => {
            if (finished) return;
            try {
              if (required.has(name)) {
                if (!parseXml(Buffer.concat(chunks), ...required.get(name))) throw new Error('Invalid DOCX XML');
                required.delete(name);
              }
              zip.readEntry();
            } catch (xmlError) { fail(xmlError); }
          });
        });
      });
      zip.on('end', () => {
        if (finished) return;
        finished = true;
        if (required.size) return reject(new Error('DOCX document parts missing'));
        return resolve();
      });
      zip.readEntry();
    });
  });
}

// מקבלת קובץ Multer ובודקת שם, סוג וגודל, כולל אימות תוכן PDF/DOCX. מחזירה אובייקט למסירה או זורקת שגיאה.
async function validateAttachment(file) {
  if (!file) return null;
  const filename = String(file.originalname || '').normalize('NFC');
  if (!filename || filename.length > 180 || /[\x00-\x1f\x7f/\\]/.test(filename)) {
    throw new Error('שם המסמך אינו תקין.');
  }
  const extension = filename.split('.').pop().toLowerCase();
  if (!['pdf', 'docx'].includes(extension)) throw new Error('ניתן לצרף מסמך PDF או DOCX בלבד.');
  if (!file.buffer?.length || file.buffer.length > MAX_FILE_BYTES) {
    throw new Error('המסמך ריק או גדול מ־5MB.');
  }
  try {
    if (extension === 'pdf') {
      if (file.buffer.subarray(0, 5).toString('ascii') !== '%PDF-') throw new Error('Invalid PDF');
      const pdf = await PDFDocument.load(file.buffer, { updateMetadata: false, throwOnInvalidObject: true });
      if (pdf.getPageCount() < 1) throw new Error('PDF has no pages');
    } else {
      if (file.buffer.subarray(0, 4).toString('hex') !== '504b0304') throw new Error('Invalid DOCX');
      await validateDocx(file.buffer);
    }
  } catch (error) {
    throw new Error('תוכן המסמך אינו תקין או אינו תואם לסוג שנבחר.');
  }
  return { filename, contentType: extension === 'pdf' ? PDF_TYPE : DOCX_TYPE, size: file.buffer.length, data: file.buffer };
}

module.exports = { MAX_FILE_BYTES, parseSuggestionRequest, validateAttachment };