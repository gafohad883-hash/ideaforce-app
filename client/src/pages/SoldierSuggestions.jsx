import React, { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import API_BASE_URL from '../config/api';
import AppToast from '../components/AppToast';
import '../styles/SoldierSuggestions.css';

// מסך ההצעות של החייל כולל איתור לפי תעודת זהות, חיפוש, סינון ומעבר לפרטי ההצעה.
// מסך אותנטיקציית OTP למציאת הצעות אישיות; מציג בקשת קוד, הזנת קוד ורשימה מאומתת.
function SoldierSuggestions() {
  const navigate = useNavigate();
  const location = useLocation();
  const [inputId, setInputId] = useState('');
  const [inputCode, setInputCode] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const [suggestions, setSuggestions] = useState([]);
  const [hasSearched, setHasSearched] = useState(false);
  const [loading, setLoading] = useState(false);
  const [titleSearch, setTitleSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('הכל');
  const [domainFilter, setDomainFilter] = useState('הכל');
  const [sortBy, setSortBy] = useState('updated_desc');
  const [toast, setToast] = useState({ message: '', tone: 'info' });

  // מחזיר את המסך בדיוק למצב שבו החייל עזב אותו לפני כניסה לפרטי הצעה.
// useEffect מפעיל טיימר ספירה לאחור לקוד OTP לפי זמן סיום ב-state/מסך. אינו שולח מייל או משנה מסד.
  useEffect(() => {
    const restoreState = location.state?.restoreState;

    if (!restoreState) {
      return;
    }

    // שומרים את מצב המסך כדי שחזרה מפרטי הצעה לא תאלץ את החייל להקליד שוב תעודת זהות.
    setInputId(restoreState.inputId || '');
    setSuggestions(restoreState.suggestions || []);
    setHasSearched(Boolean(restoreState.hasSearched));
    setTitleSearch(restoreState.titleSearch || '');
    setStatusFilter(restoreState.statusFilter || 'הכל');
    setDomainFilter(restoreState.domainFilter || 'הכל');
    setSortBy(restoreState.sortBy || 'updated_desc');
    navigate(location.pathname, { replace: true, state: null });
  }, [location.pathname, location.state, navigate]);

  // שולח קוד אימות חד-פעמי לכתובת הדוא"ל שנשמרה בהצעה (הכתובת לא מוצגת למשתמש).
// מטפל בבקשה לקוד OTP: מאמת תעודת זהות ושולח בקשה לשרת. מגיב לשגיאות וביצוע מוצלח.
  const handleRequestCode = async () => {
    if (inputId.length !== 9) {
      setToast({ message: 'נא להזין תעודת זהות תקינה (9 ספרות).', tone: 'error' });
      return;
    }

    setLoading(true);
    try {
      const res = await fetch(`${API_BASE_URL}/suggestions/otp/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idNumber: inputId })
      });

      if (res.ok) {
        setCodeSent(true);
        setToast({
          message: 'אם קיימות הצעות עבור תעודת הזהות, נשלח קוד אימות לכתובת הדוא"ל שהוזנה בהגשה. הקוד תקף ל-10 דקות. לא התקבל קוד? פנה למנהל המערכת דרך מסך הבית.',
          tone: 'success'
        });
      } else if (res.status === 429) {
        setToast({ message: 'יותר מדי ניסיונות. נא לנסות שוב מאוחר יותר.', tone: 'error' });
      } else {
        setToast({ message: 'הנתונים שהוזנו אינם תקינים.', tone: 'error' });
      }
    } catch (error) {
      console.error('Error:', error);
      setToast({ message: 'לא הצלחנו לשלוח קוד כרגע.', tone: 'error' });
    } finally {
      setLoading(false);
    }
  };

  // מאמת את הקוד ומחזיר רק את ההצעות שהוגשו עם אותה כתובת דוא"ל.
// מאמת קוד OTP מול השרת ומחזיר רק הצעות משויכות; מקבל קלט state ואינו אוסף נתונים ישירות מהדפדפן.
  const handleSearch = async () => {
    if (inputId.length !== 9 || inputCode.length !== 6) {
      setToast({ message: 'נא להזין תעודת זהות וקוד אימות בן 6 ספרות.', tone: 'error' });
      return;
    }

    setLoading(true);
    try {
      const res = await fetch(`${API_BASE_URL}/suggestions/otp/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idNumber: inputId, code: inputCode })
      });
      if (res.ok) {
        const myData = await res.json();
        setSuggestions(Array.isArray(myData) ? myData : []);
        setHasSearched(true);
        setInputCode('');
      } else if (res.status === 429) {
        setToast({ message: 'יותר מדי ניסיונות שגויים. נא לבקש קוד חדש.', tone: 'error' });
      } else {
        setToast({ message: 'הקוד שגוי או שפג תוקפו.', tone: 'error' });
      }
    } catch (error) {
      console.error('Error:', error);
      setToast({ message: 'לא הצלחנו לטעון את ההצעות כרגע.', tone: 'error' });
    } finally {
      setLoading(false);
    }
  };

  // ממפה סטטוס למחלקת עיצוב כדי לשמור על תגי סטטוס אחידים וברורים.
// מתרגמת סטטוס למחלקת צבע לרשימת החייל. מקבלת מחרוזת ומחזירה שם מחלקה.
  const getStatusClass = (status) => {
    switch (status) {
      case 'מאושר':
        return 'status-green';
      case 'נדחה':
        return 'status-red';
      case 'בטיפול':
        return 'status-blue';
      default:
        return 'status-gray';
    }
  };

  // ממיר תאריך גולמי לפורמט קריא בעברית עבור המסך.
// ממירה תאריך לתצוגה בעברית עבור כרטיסי הצעה. מחזירה מחרוזת או '-'.
  const formatDate = (dateValue) => {
    if (!dateValue) return '-';
    const parsedDate = new Date(dateValue);
    if (!Number.isNaN(parsedDate.getTime())) {
      return parsedDate.toLocaleString('he-IL');
    }
    return dateValue;
  };

  // מחלץ את תאריך העדכון האחרון מתוך ההיסטוריה או מנתוני ההצעה.
// מוצאת תאריך עדכון אחרון מההיסטוריה או updatedAt ומחזירה ערך תצוגה. אינה משמרת נתונים.
  const getLastUpdateDate = (item) => {
    if (item.history && item.history.length > 0) {
      return item.history[item.history.length - 1]?.date || item.updatedAt || item.date;
    }
    return item.updatedAt || item.date;
  };

  // בונה רשימת תחומים דינמית מתוך ההצעות שנמצאו עבור הסינון.
  const domainOptions = useMemo(() => {
    const domains = new Set(
      suggestions
        .map((item) => item.domain || item.otherDomain)
        .filter(Boolean)
    );

    return ['הכל', ...Array.from(domains)];
  }, [suggestions]);

  // מחשב את רשימת ההצעות הסופית אחרי חיפוש, סינון ומיון.
  const filteredSuggestions = useMemo(() => {
    let result = [...suggestions];

    if (titleSearch.trim()) {
      result = result.filter((item) => item.title?.toLowerCase().includes(titleSearch.trim().toLowerCase()));
    }

    if (statusFilter !== 'הכל') {
      result = result.filter((item) => item.status === statusFilter);
    }

    if (domainFilter !== 'הכל') {
      result = result.filter((item) => (item.domain || item.otherDomain) === domainFilter);
    }

    // המיון נותן לחייל שליטה על הרשימה במקום להציג לו סדר קבוע שלא תמיד עוזר.
    result.sort((a, b) => {
      if (sortBy === 'title_asc') {
        return (a.title || '').localeCompare(b.title || '', 'he');
      }

      if (sortBy === 'status') {
        return (a.status || '').localeCompare(b.status || '', 'he');
      }

      const dateA = new Date(getLastUpdateDate(a));
      const dateB = new Date(getLastUpdateDate(b));
      const safeA = Number.isNaN(dateA.getTime()) ? 0 : dateA.getTime();
      const safeB = Number.isNaN(dateB.getTime()) ? 0 : dateB.getTime();

      return sortBy === 'updated_asc' ? safeA - safeB : safeB - safeA;
    });

    return result;
  }, [suggestions, titleSearch, statusFilter, domainFilter, sortBy]);

  // פותח את פרטי ההצעה ושומר את מצב המסך כדי לחזור אליו בדיוק אחר כך.
// מטפל בלחיצה בכרטיס הצעה ומעביר למסך פרטים עם אובייקט ההצעה המאומת ב-state.
  const openSuggestionDetails = (item) => {
    navigate('/my-suggestions/details', {
      state: {
        suggestion: item,
        returnState: {
          inputId,
          suggestions,
          hasSearched,
          titleSearch,
          statusFilter,
          domainFilter,
          sortBy
        }
      }
    });
  };

  return (
    <div className="mysug-shell">
      <AppToast message={toast.message} tone={toast.tone} onClose={() => setToast({ message: '', tone: 'info' })} />
      <header className="mysug-header">
        <span className="mysug-kicker">מרחב החייל</span>
        <h2>ההצעות שלי</h2>
        <p>חיפוש, סינון ומעקב אחר כל ההצעות שהוגשו.</p>
      </header>

      <div className="mysug-content">
        <section className="lookup-card">
          <div className="lookup-card-text">
            <h3>איתור ההצעות האישיות</h3>
            <p>הזן תעודת זהות, קבל קוד אימות לכתובת הדוא"ל שהוזנה בהגשה, וראה רק את ההצעות שלך.</p>
          </div>

          <div className="search-box-row">
            <input
              type="number"
              placeholder="תעודת זהות (9 ספרות)"
              value={inputId}
              onChange={(e) => {
                setInputId(e.target.value);
                setCodeSent(false);
              }}
            />
            {codeSent ? (
              <>
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  placeholder="קוד אימות (6 ספרות)"
                  value={inputCode}
                  onChange={(e) => setInputCode(e.target.value.replace(/\D/g, ''))}
                  onKeyDown={(e) => e.key === 'Enter' && handleSearch()}
                />
                <button onClick={handleSearch} disabled={loading}>
                  {loading ? 'טוען...' : 'הצג הצעות'}
                </button>
              </>
            ) : (
              <button onClick={handleRequestCode} disabled={loading}>
                {loading ? 'שולח...' : 'שלח קוד אימות'}
              </button>
            )}
          </div>
        </section>

        {hasSearched && (
          <>
            <section className="filters-card">
              <div className="filters-grid">
                <input
                  type="text"
                  placeholder="חיפוש לפי כותרת"
                  value={titleSearch}
                  onChange={(e) => setTitleSearch(e.target.value)}
                />

                <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
                  <option value="הכל">כל הסטטוסים</option>
                  <option value="בהמתנה">בהמתנה</option>
                  <option value="בטיפול">בטיפול</option>
                  <option value="מאושר">מאושר</option>
                  <option value="נדחה">נדחה</option>
                </select>

                <select value={domainFilter} onChange={(e) => setDomainFilter(e.target.value)}>
                  {domainOptions.map((option) => (
                    <option key={option} value={option}>{option}</option>
                  ))}
                </select>

                <select value={sortBy} onChange={(e) => setSortBy(e.target.value)}>
                  <option value="updated_desc">מיון: עדכון אחרון - חדש לישן</option>
                  <option value="updated_asc">מיון: עדכון אחרון - ישן לחדש</option>
                  <option value="title_asc">מיון: כותרת א-ב</option>
                  <option value="status">מיון: לפי סטטוס</option>
                </select>
              </div>
              <div className="results-summary">
                נמצאו <strong>{filteredSuggestions.length}</strong> הצעות תואמות
              </div>
            </section>

            <section className="suggestions-list">
              {filteredSuggestions.length === 0 ? (
                <p className="no-data">לא נמצאו הצעות שתואמות לחיפוש ולסינון שנבחרו.</p>
              ) : (
                filteredSuggestions.map((item) => (
                  <article
                    key={item._id || item.id}
                    className="suggestion-card-mini"
                    onClick={() => openSuggestionDetails(item)}
                  >
                    <div className="card-top">
                      <div className="card-top-main">
                        <span className="card-id">#{item.id}</span>
                        <h3>{item.title}</h3>
                      </div>

                      <div className="card-tags">
                        {item.isDuplicate && <span className="duplicate-badge">כפילות אפשרית</span>}
                        <span className={`card-status ${getStatusClass(item.status)}`}>
                          {item.status}
                        </span>
                      </div>
                    </div>

                    <div className="card-meta-grid">
                      <div className="meta-item">
                        <span className="meta-label">תחום</span>
                        <span className="meta-value">{item.domain || item.otherDomain || '-'}</span>
                      </div>
                      <div className="meta-item">
                        <span className="meta-label">יחידה</span>
                        <span className="meta-value">{item.unit || '-'}</span>
                      </div>
                      <div className="meta-item">
                        <span className="meta-label">תאריך הגשה</span>
                        <span className="meta-value">{formatDate(item.date)}</span>
                      </div>
                      <div className="meta-item">
                        <span className="meta-label">עדכון אחרון</span>
                        <span className="meta-value">{formatDate(getLastUpdateDate(item))}</span>
                      </div>
                    </div>

                    <div className="card-footer">
                      <span className="card-footer-text">לחץ לצפייה מלאה בפרטי ההצעה והיסטוריית הסטטוסים</span>
                    </div>
                  </article>
                ))
              )}
            </section>
          </>
        )}

        <button className="back-home-btn" onClick={() => navigate('/')}>
          חזרה למסך הבית
        </button>
      </div>
    </div>
  );
}

export default SoldierSuggestions;
