import React, { useEffect, useRef, useState } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import API_BASE_URL from '../config/api';
import '../styles/NewSuggestionDetails.css';

// רכיב שלב 2 בהגשת הצעה: מציג תיאור מקצועי, תחום, יחידה וקובץ אופציונלי ושולח את ההצעה לשרת.
function NewSuggestionDetails() {
  const navigate = useNavigate();
  const location = useLocation();
  const soldierData = location.state?.soldier;

  const [formData, setFormData] = useState({
    classification: 'בלמ"ס',
    title: '',
    currentState: '',
    proposal: '',
    improvement: '',
    domain: '',
    otherDomain: '',
    unit: '',
    gaf: ''
  });

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [retryConflict, setRetryConflict] = useState(false);
  const [attachment, setAttachment] = useState(null);
  const attachmentInput = useRef(null);

// useEffect מוודא שהגיעו פרטי חייל מהשלב הקודם; אם לא, מחזיר את המשתמש למסך הבית.
  useEffect(() => {
    if (!soldierData) {
      navigate('/');
    }
  }, [soldierData, navigate]);

  // מעדכן את שדות טופס ההצעה לפי הקלט שהחייל מזין בכל רגע.
// מעדכן שדה ספציפי בטופס ההצעה ב-state ומשאיר יתר שדות ללא שינוי.
  const handleChange = (e) => {
    const { name, value } = e.target;
    setFormData({ ...formData, [name]: value });
  };

  // שומר את ההצעה בשרת ומעביר למסך ההצלחה גם מידע על כפילות וגם על מייל ההתראה למנהל.
// מטפל בשליחת ההצעה: מאמת שדות חובה, בונה FormData עם קובץ אופציונלי, משתמש במפתח retry ושומר דרך API; מפנה למסך הצלחה.
  const handleSubmit = async () => {
    if (!formData.title || !formData.currentState || !formData.proposal || !formData.domain || !formData.unit) {
      setError('נא למלא את כל שדות החובה');
      return;
    }

    if (formData.domain === 'אחר' && !formData.otherDomain) {
      setError('נא לפרט את התחום האחר');
      return;
    }

    setLoading(true);
    setError('');
    setRetryConflict(false);

    const payload = {
      ...formData,
      soldier: soldierData
    };

    try {
      let submissionKey = sessionStorage.getItem('ideaForceSubmissionKey');
      if (!submissionKey) {
        submissionKey = crypto.randomUUID();
        sessionStorage.setItem('ideaForceSubmissionKey', submissionKey);
      }
      const body = new FormData();
      body.append('payload', JSON.stringify(payload));
      if (attachment) body.append('attachment', attachment);
      const response = await fetch(`${API_BASE_URL}/suggestions`, {
        method: 'POST',
        headers: { 'Idempotency-Key': submissionKey },
        body
      });

      if (response.ok) {
        const data = await response.json();
        const duplicateInfo = data.duplicateInfo || {};
        sessionStorage.removeItem('ideaForceSubmissionKey');

        navigate('/success', {
          state: {
            isDuplicate: Boolean(data.isDuplicate || duplicateInfo.isDuplicate),
            duplicateOfId: data.duplicateOfId || duplicateInfo.duplicateOfId || '',
            duplicateOfTitle: data.duplicateOfTitle || duplicateInfo.duplicateOfTitle || '',
            emailSent: data.emailSent !== false,
            emailError: data.emailError || ''
          }
        });
        return;
      }

      const errData = await response.json();
      setRetryConflict(response.status === 409);
      setError('שגיאה בשמירה: ' + (errData.error || 'נסה שנית'));
    } catch (err) {
      setError('שגיאת תקשורת מול השרת.');
    } finally {
      setLoading(false);
    }
  };

  if (!soldierData) {
    return null;
  }

  return (
    <div className="details-container">
      <header className="details-header">
        <h2>פרטי ההצעה</h2>
        <p>שלב 2 מתוך 2</p>
      </header>

      <div className="details-card">
        <div className="form-group">
          <label>סיווג ההצעה</label>
          <input type="text" value='בלמ"ס' disabled />
        </div>

        <div className="form-group">
          <label>שם ההצעה</label>
          <input
            type="text"
            name="title"
            value={formData.title}
            onChange={handleChange}
            placeholder="למשל: ייעול תהליך בוקר בגף"
          />
        </div>

        <div className="form-group">
          <label>תיאור המצב הקיים</label>
          <textarea
            name="currentState"
            rows="3"
            value={formData.currentState}
            onChange={handleChange}
            placeholder="מה קורה היום ומה הבעיה..."
          />
        </div>

        <div className="form-group">
          <label>מה ההצעה?</label>
          <textarea
            name="proposal"
            rows="3"
            value={formData.proposal}
            onChange={handleChange}
            placeholder="מה הפתרון שאתה מציע..."
          />
        </div>

        <div className="form-group">
          <label>מה זה בא לשפר?</label>
          <textarea
            name="improvement"
            rows="2"
            value={formData.improvement}
            onChange={handleChange}
            placeholder="זמן, כסף, בטיחות..."
          />
        </div>

        <div className="row-group">
          <div className="form-group half">
            <label>תחום</label>
            <select name="domain" value={formData.domain} onChange={handleChange}>
              <option value="">בחר...</option>
              <option value="הדרכה">הדרכה</option>
              <option value="איכות">איכות</option>
              <option value="אחזקה">אחזקה</option>
              <option value="מנהלתי">מנהלתי</option>
              <option value="בטיחותי">בטיחותי</option>
              <option value="אחר">אחר</option>
            </select>
          </div>

          <div className="form-group half">
            <label>יחידה</label>
            <select name="unit" value={formData.unit} onChange={handleChange}>
              <option value="">בחר...</option>
              <option value="תחזוקה">תחזוקה</option>
              <option value="ירוט 820">ירוט 820</option>
              <option value="הדרכה ותעופה">הדרכה ותעופה</option>
              <option value="מנהלה">מנהלה</option>
              <option value="גדוד 533">גדוד 533</option>
              <option value="מגמת פיקוד">מגמת פיקוד</option>
              <option value="מגמת יסודות">מגמת יסודות</option>
              <option value="לשכת הבסיס">לשכת הבסיס</option>
              <option value="מפקדת המחנה">מפקדת המחנה</option>
            </select>
          </div>
        </div>

        {formData.domain === 'אחר' && (
          <div className="form-group">
            <label>פרט את התחום האחר:</label>
            <input
              type="text"
              name="otherDomain"
              value={formData.otherDomain}
              onChange={handleChange}
              placeholder="למשל: רפואה, לוגיסטיקה..."
            />
          </div>
        )}

        <div className="form-group">
          <label>גף / מחלקה</label>
          <input
            type="text"
            name="gaf"
            value={formData.gaf}
            onChange={handleChange}
            placeholder="למשל: גף אוהד"
          />
        </div>

        <div className="form-group">
          <label htmlFor="suggestion-attachment">מסמך מצורף (אופציונלי, PDF או DOCX עד 5MB)</label>
          <input
            id="suggestion-attachment"
            ref={attachmentInput}
            type="file"
            accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            disabled={loading}
            onChange={(event) => {
              setAttachment(event.target.files?.[0] || null);
              setError('');
            }}
          />
          {attachment && (
            <div className="attachment-selection">
              <span>{attachment.name}</span>
              <button type="button" className="back-btn" disabled={loading} onClick={() => {
                setAttachment(null);
                if (attachmentInput.current) attachmentInput.current.value = '';
              }}>הסרת מסמך</button>
            </div>
          )}
        </div>

        {error && <p className="error-text">{error}</p>}
        {retryConflict && (
          <button type="button" className="back-btn" onClick={() => {
            if (window.confirm('ייתכן שההצעה הקודמת כבר נשמרה. להתחיל הגשה חדשה שעלולה ליצור הצעה נוספת?')) {
              sessionStorage.removeItem('ideaForceSubmissionKey');
              setRetryConflict(false);
              setError('');
            }
          }}>התחלת הגשה חדשה</button>
        )}

        <div className="details-buttons">
          <button className="back-btn" onClick={() => navigate(-1)}>חזרה</button>
          <button className="submit-btn" onClick={handleSubmit} disabled={loading}>
            {loading ? 'שולח...' : 'שליחת ההצעה'}
          </button>
        </div>
      </div>
    </div>
  );
}

export default NewSuggestionDetails;
