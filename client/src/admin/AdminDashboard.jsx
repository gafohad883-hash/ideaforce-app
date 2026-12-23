import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Document, Packer, Paragraph, TextRun, AlignmentType, HeadingLevel } from 'docx';
import { saveAs } from 'file-saver';
import API_BASE_URL from '../config/api';
import AppToast from '../components/AppToast';
import '../styles/AdminDashboard.css';

// מחזירה אסימון CSRF מה-sessionStorage או מה-cookie. משמשת להוספת אישור לשינויי מנהל ואינה שולחת בקשה או שומרת נתונים.
const getCsrfToken = () => {
  const sessionValue = sessionStorage.getItem('ideaForceCsrf');
  if (sessionValue) {
    return sessionValue;
  }

  const cookieValue = document.cookie
    .split('; ')
    .find((row) => row.startsWith('ideaForceCsrf='));

  return cookieValue ? decodeURIComponent(cookieValue.split('=')[1]) : '';
};

// שולחת בקשת HTTP מוגנת למנהלי המערכת ומוסיפה CSRF ו-credentials. מקבלת URL ואפשרויות fetch ומחזירה תשובת fetch.
const fetchAdminJson = async (url, options = {}) => {
  const csrfToken = getCsrfToken();
  const headers = {
    ...options.headers,
    ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {})
  };

  return fetch(url, {
    ...options,
    credentials: 'include',
    headers
  });
};

// מקבלת הצעה ומחזירה תווית תחום קריאה, כולל פירוט תחום "אחר" או "ללא תחום". משתמשת לגלישה, מיון וייצוא.
const getDomainLabel = (suggestion) => {
  const domain = typeof suggestion.domain === 'string' ? suggestion.domain.trim() : '';
  const otherDomain = typeof suggestion.otherDomain === 'string' ? suggestion.otherDomain.trim() : '';
  if ((domain === 'אחר' || !domain) && otherDomain) return `אחר - ${otherDomain}`;
  return domain || 'ללא תחום';
};

// ממירה תאריך ישן או ISO לפורמט יומי יציב למטרות סינון. מקבלת ערך ומחזירה מחרוזת YYYY-MM-DD או ''.
const parseSubmissionDate = (value) => {
  if (!value) return '';
  const text = String(value).trim();
  const legacy = text.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})$/);
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (legacy || iso) {
    const year = Number(legacy ? legacy[3] : iso[1]);
    const month = Number(legacy ? legacy[2] : iso[2]);
    const day = Number(legacy ? legacy[1] : iso[3]);
    const date = new Date(year, month - 1, day, 12);
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return '';
    return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};

// מחליטה איזה תאריך הגשה להציג עבור הצעה: תאריך legacy תקין קודם, ואז createdAt. מחזירה מחרוזת תאריך יציבה.
const getSubmissionDate = (suggestion) => (
  parseSubmissionDate(suggestion.date) || parseSubmissionDate(suggestion.createdAt)
);

// ממירה הצעה לתאריך הגשה בעברית לתצוגה בכרטיסים ובמודל. לא משנה נתונים ואינה שולחת בקשות.
const formatSubmissionDate = (suggestion) => {
  const date = getSubmissionDate(suggestion);
  if (!date) return suggestion.date || '-';
  const [year, month, day] = date.split('-').map(Number);
  return new Date(year, month - 1, day, 12).toLocaleDateString('he-IL');
};

// מסך הניהול המרכזי של ההצעות כולל חיפוש, החלטות ניהוליות, ועדת ייעול וייצוא.
// רכיב ניהול ראשי המציג הצעות, סינונים, סטטיסטיקות מקומיות, פעולות מנהל, Word/Excel ומסמכים מצורפים.
function AdminDashboard() {
  const navigate = useNavigate();
  const [suggestions, setSuggestions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState('הכל');
  const [domainFilter, setDomainFilter] = useState('הכל');
  const [unitFilter, setUnitFilter] = useState('הכל');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [sortBy, setSortBy] = useState('newest');
  const [selectedSuggestion, setSelectedSuggestion] = useState(null);
  const [statusNote, setStatusNote] = useState('');
  const [statusSaving, setStatusSaving] = useState(false);
  const [duplicateDecision, setDuplicateDecision] = useState('not_checked');
  const [duplicateNote, setDuplicateNote] = useState('');
  const [feasibility, setFeasibility] = useState('undetermined');
  const [feasibilitySaving, setFeasibilitySaving] = useState(false);
  const [committeeDecision, setCommitteeDecision] = useState(false);
  const [committeeDate, setCommitteeDate] = useState('');
  const [committeeNote, setCommitteeNote] = useState('');
  const [toast, setToast] = useState({ message: '', tone: 'info' });

  // useEffect נטען עם פתיחת המסך: שולף הצעות ומפנה להתחברות אם ההרשאה פגה. יש לו active כדי למנוע עדכון state לאחר ירידה.
  useEffect(() => {
    let active = true;

    const fetchSuggestions = async () => {
      try {
        const res = await fetchAdminJson(`${API_BASE_URL}/admin/suggestions`);
        if (res.ok) {
          const data = await res.json();
          if (active) {
            setSuggestions(data);
          }
        } else if (res.status === 401 || res.status === 403) {
          navigate('/admin', { replace: true });
        }
      } catch (error) {
        console.error('Error fetching suggestions:', error);
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    };

    fetchSuggestions();
    return () => {
      active = false;
    };
  }, [navigate]);

// מטפל ביציאה מהמערכת: שולח בקשת logout, מנקה CSRF מקומי ומעביר למסך הבית. אינו מוחק הצעות.
  const handleLogout = async () => {
    try {
      await fetchAdminJson(`${API_BASE_URL}/admin/logout`, { method: 'POST' });
    } catch (error) {
      console.error('Logout request failed:', error);
    } finally {
      sessionStorage.removeItem('ideaForceCsrf');
      navigate('/', { replace: true });
    }
  };

// מטפל בהורדת מסמך מצורף: מבקש קובץ דרך API מאומת ושומר אותו בדפדפן. מציג הודעת שגיאה אם ההורדה נכשלת.
  const handleAttachmentDownload = async (suggestion) => {
    try {
      const response = await fetchAdminJson(`${API_BASE_URL}/admin/suggestions/${suggestion._id}/attachment`);
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          navigate('/admin', { replace: true });
        } else {
          const result = await response.json().catch(() => ({}));
          setToast({ message: result.error || 'לא ניתן להוריד את המסמך כרגע.', tone: 'error' });
        }
        return;
      }
      saveAs(await response.blob(), suggestion.attachment.filename);
    } catch (error) {
      setToast({ message: 'לא ניתן להוריד את המסמך כרגע.', tone: 'error' });
    }
  };

  useEffect(() => {
    setStatusNote('');
  }, [selectedSuggestion?.id, selectedSuggestion?._id]);

  // useEffect מתעדכן עם בחירת הצעה ומאתחל את שדות החלטות הכפילות, הישימות והוועדה לפי הערכים השמורים בהצעה.
  useEffect(() => {
    if (!selectedSuggestion) {
      return;
    }

    // בכל פתיחת הצעה טוענים את מצב הכפילות האחרון כדי לאפשר המשך עבודה רציף.
    setDuplicateDecision(selectedSuggestion.duplicateReviewStatus || (selectedSuggestion.isDuplicate ? 'suspected' : 'not_checked'));
    setDuplicateNote(selectedSuggestion.duplicateReviewNote || '');
    setFeasibility(selectedSuggestion.feasibility || 'undetermined');
    setCommitteeDecision(Boolean(selectedSuggestion.displayInCommittee));
    setCommitteeDate(selectedSuggestion.committeeDate || '');
    setCommitteeNote(selectedSuggestion.committeeNote || '');
  }, [selectedSuggestion]);

  // מציג תאריך בפורמט קריא למנהל.
// מתרגם ערך תאריך או legacy date לתצוגה עילית. מקבלת ערך ומחזירה מחרוזת; משמשת להיסטוריה ולעדכונים.
  const formatDate = (value) => {
    if (!value) {
      return '-';
    }

    if (/^\d{1,2}[./]\d{1,2}[./]\d{4}$/.test(String(value).trim())) {
      return formatSubmissionDate({ date: value });
    }

    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toLocaleString('he-IL');
    }

    return value;
  };

  // מחלץ את זמן העדכון האחרון לצורך תצוגה ומיון.
// מחליטה את ערך העדכון האחרון להצגה ולמיון: עדכון היסטוריה קודם, ואז updatedAt, תאריך או הגשה.
  const getLastUpdate = (suggestion) => {
    if (suggestion.history?.length) {
      return suggestion.history[suggestion.history.length - 1]?.date || suggestion.updatedAt || suggestion.date;
    }

    return suggestion.updatedAt || suggestion.date;
  };

  // מאתר הצעה קשורה לפי מזהה הכפילות שנשמר על ההצעה.
// מחפשת הצעה קשורה לפי duplicateOfId ומחזירה את אובייקט ההצעה או null. אינה משנה נתונים.
  const getRelatedSuggestion = (suggestion) => {
    if (!suggestion?.duplicateOfId) {
      return null;
    }

    return suggestions.find((item) => item.id === suggestion.duplicateOfId) || null;
  };

  // עובר ישירות מהצעה אחת להצעה המקושרת אליה לצורך השוואה מהירה.
// מטפל בלחיצה על הצעה קשורה ופותח את מודל ההצעה המתאימה אם נמצאה.
  const openRelatedSuggestion = (suggestion) => {
    const relatedSuggestion = getRelatedSuggestion(suggestion);
    if (relatedSuggestion) {
      setSelectedSuggestion(relatedSuggestion);
    }
  };

  // מוחק הצעה אחת לצמיתות לאחר אישור המנהל.
// מבקש אישור ומוחק הצעה דרך שרת מאומת. מקבל מזהה ומעדכן את הרשימה והמודל בלבד לאחר תשובה מוצלחת.
  const handleDelete = async (id) => {
    if (!window.confirm('האם למחוק את ההצעה לצמיתות?')) {
      return;
    }

    try {
      const res = await fetchAdminJson(`${API_BASE_URL}/admin/suggestions/${id}`, { method: 'DELETE' });
      if (res.ok) {
        setSuggestions((prev) => prev.filter((s) => s.id !== id && s._id !== id));
        setSelectedSuggestion(null);
      }
    } catch (error) {
      console.error(error);
    }
  };

  // מעדכן סטטוס להצעה ושומר גם אינדיקציה אם המייל לחייל באמת נשלח.
// מטפל בבחירת סטטוס חדש, שולח הערת מנהל לשרת ושומר את ההיסטוריה והדוא״ל שמתקבל מהשרת. מקבל id וסטטוס ומעדכן state.
  // המאשר שינוי סטטוס: אישור מחייב ישימות חיובית, אך סטטוסים אחרים ופרופילי הצעה חדשים אינם מחויבים בהכרעת ישימות.
  const handleStatusChange = async (id, newStatus) => {
    if (newStatus === 'מאושר' && feasibility !== 'feasible') {
      setToast({ message: 'יש לקבוע תחילה שההצעה ישימה לפני אישורה.', tone: 'error' });
      return;
    }
    setStatusSaving(true);
    try {
      const res = await fetchAdminJson(`${API_BASE_URL}/admin/suggestions/${id}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: newStatus, note: statusNote })
      });

      if (!res.ok) {
        const errorBody = await res.json().catch(() => ({}));
        if (res.status === 401 || res.status === 403) {
          navigate('/admin', { replace: true });
        } else {
          setToast({ message: errorBody.error || 'לא הצלחנו לעדכן את הסטטוס.', tone: 'error' });
        }
        return;
      }

      const result = await res.json();
      const updatedSuggestion = result.suggestion;
      setSuggestions((prev) => prev.map((s) => (
        s.id === updatedSuggestion.id || s._id === updatedSuggestion._id ? updatedSuggestion : s
      )));

      setSelectedSuggestion((current) => (
        current && (current.id === updatedSuggestion.id || current._id === updatedSuggestion._id) ? updatedSuggestion : current
      ));
      setStatusNote('');

      if (result.emailSent === false) {
        setToast({ message: `הסטטוס נשמר, אבל המייל לחייל לא נשלח. ${result.emailError || ''}`.trim(), tone: 'error' });
      } else if (result.emailSent === true) {
        setToast({ message: 'הסטטוס עודכן והמייל נשלח לחייל.', tone: 'success' });
      }
    } catch (error) {
      console.error(error);
      setToast({ message: 'לא הצלחנו לעדכן את הסטטוס כרגע.', tone: 'error' });
    } finally {
      setStatusSaving(false);
    }
  };

  // שומר את החלטת המנהל לגבי כפילות והערת ההסבר שלה.
// שומר החלטת מנהל על כפילות והערה דרך API ומעדכן את הרשומה והמודל לפי תשובת השרת.
  const handleDuplicateReviewSave = async (id) => {
    try {
      const res = await fetchAdminJson(`${API_BASE_URL}/admin/suggestions/${id}/duplicate-review`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reviewStatus: duplicateDecision,
          reviewNote: duplicateNote
        })
      });

      if (!res.ok) {
        const errorBody = await res.json().catch(() => ({}));
        if (res.status === 401 || res.status === 403) {
          navigate('/admin', { replace: true });
        } else {
          setToast({ message: errorBody.error || 'שמירת החלטת הכפילות נכשלה.', tone: 'error' });
        }
        return;
      }

      // כאן נשמרת החלטת המנהל על הכפילות כדי שהמערכת תישאר מוסברת ומתועדת.
      const updatedSuggestion = await res.json();
      setSuggestions((prev) => prev.map((s) => (
        s.id === updatedSuggestion.id || s._id === updatedSuggestion._id ? updatedSuggestion : s
      )));
      setSelectedSuggestion(updatedSuggestion);
    } catch (error) {
      console.error(error);
      setToast({ message: 'שמירת החלטת הכפילות נכשלה.', tone: 'error' });
    }
  };

// שומר החלטת ישימות נפרדת מסטטוס ההצעה. מקבלת id ומחזירה עדכון רשומה והיסטוריה ב-API.
  const handleFeasibilitySave = async (id) => {
    setFeasibilitySaving(true);
    try {
      const response = await fetchAdminJson(`${API_BASE_URL}/admin/suggestions/${id}/feasibility`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ feasibility })
      });
      const result = await response.json();
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) navigate('/admin', { replace: true });
        else setToast({ message: result.error || 'שמירת החלטת הישימות נכשלה.', tone: 'error' });
        return;
      }
      setSuggestions((previous) => previous.map((item) => item.id === result.id ? result : item));
      setSelectedSuggestion((current) => current?.id === result.id ? result : current);
      setToast({ message: 'החלטת הישימות נשמרה.', tone: 'success' });
    } catch (error) {
      setToast({ message: 'שמירת החלטת הישימות נכשלה.', tone: 'error' });
    } finally {
      setFeasibilitySaving(false);
    }
  };

  // שומר האם ההצעה תעלה לוועדת ייעול ובאיזה תאריך.
// שומר הצגה בוועדה, תאריך והערת ועדה דרך שרת מאומת. מקבלת id ומעדכנת את הרשומה והמודל ללא שליחת הזמנה בדואר.
  // שומר הצגה בוועדה רק לאחר החלטת ישימות. ביטול הצגה או שמירת תאריך ללא הצגה אינם מחייבים ישימות.
  const handleCommitteeSave = async (id) => {
    if (committeeDecision && feasibility === 'undetermined') {
      setToast({ message: 'יש לקבוע תחילה החלטת ישימות לפני הצגת ההצעה בוועדה.', tone: 'error' });
      return;
    }
    try {
      const res = await fetchAdminJson(`${API_BASE_URL}/admin/suggestions/${id}/committee`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          displayInCommittee: committeeDecision,
          committeeDate: committeeDecision ? committeeDate : '',
          committeeNote
        })
      });

      if (!res.ok) {
        const errorBody = await res.json().catch(() => ({}));
        if (res.status === 401 || res.status === 403) {
          navigate('/admin', { replace: true });
        } else {
          setToast({ message: errorBody.error || 'שמירת החלטת הוועדה נכשלה.', tone: 'error' });
        }
        return;
      }

      // החלטת ועדת הייעול נשמרת בנפרד כדי שהמנהל יוכל לנהל הצגה לוועדה בלי לשנות סטטוס טיפול.
      const updatedSuggestion = await res.json();
      setSuggestions((prev) => prev.map((s) => (
        s.id === updatedSuggestion.id || s._id === updatedSuggestion._id ? updatedSuggestion : s
      )));
      setSelectedSuggestion(updatedSuggestion);
      setToast({ message: 'החלטת הוועדה נשמרה בהצלחה.', tone: 'success' });
    } catch (error) {
      console.error(error);
      setToast({ message: 'שמירת החלטת הוועדה נכשלה.', tone: 'error' });
    }
  };

  // מתרגם את מצב הכפילות לטקסט ברור ואחיד בממשק המנהל.
// מתרגמת מצב הכפילות לקוד תצוגה בעברית על פי החלטה/סימון. מקבלת מצב וboolean ומחזירה תווית.
  const getDuplicateDecisionLabel = (reviewStatus, isDuplicate) => {
    switch (reviewStatus) {
      case 'confirmed_duplicate':
        return 'כפילות מאושרת';
      case 'improved_version':
        return 'גרסה משופרת';
      case 'not_duplicate':
        return 'לא כפילות';
      case 'suspected':
        return 'כפילות חשודה';
      default:
        return isDuplicate ? 'כפילות חשודה' : '-';
    }
  };

  // בודק אם להצעה יש בכלל מידע רלוונטי על כפילות להצגה במסך.
// בודקת אם יש להצגה סימון או החלטה שדורשים תצוגת כפילות. מקבלת הצעה ומחזירה boolean.
  const hasDuplicateState = (suggestion) => (
    suggestion?.isDuplicate || suggestion?.duplicateReviewStatus === 'not_duplicate'
  );

  // ממפה סטטוס לצבע תצוגה עקבי בכרטיסים ובמודל.
// ממירה סטטוס למחלקת צבע לתצוגה אחידה בכרטיס ובמודל. מחזירה מחרוזת שם מחלקה.
  const getStatusClass = (status) => {
    switch (status) {
      case 'מאושר':
        return 'green';
      case 'נדחה':
        return 'red';
      case 'בטיפול':
        return 'blue';
      default:
        return 'gray';
    }
  };

  // מחשב כרטיסי סיכום מהירים לראש הדף.
  const summaryCards = useMemo(() => ([
    { label: 'סה"כ הצעות', value: suggestions.length, tone: 'neutral' },
    { label: 'בהמתנה', value: suggestions.filter((s) => s.status === 'בהמתנה').length, tone: 'gray' },
    { label: 'בטיפול', value: suggestions.filter((s) => s.status === 'בטיפול').length, tone: 'blue' },
    { label: 'כפילויות', value: suggestions.filter((s) => hasDuplicateState(s)).length, tone: 'gold' }
  ]), [suggestions]);

  const domainOptions = [...new Set(suggestions.flatMap((suggestion) => {
    const label = getDomainLabel(suggestion);
    return label.startsWith('אחר - ') ? ['אחר', label] : [label];
  }))].sort((first, second) => first.localeCompare(second, 'he'));
  const unitOptions = [...new Set(suggestions.map((suggestion) => suggestion.unit).filter(Boolean))]
    .sort((first, second) => first.localeCompare(second, 'he'));
  const invalidDateRange = Boolean(dateFrom && dateTo && dateFrom > dateTo);

// מאפס חיפוש, סטטוס, תחום, יחידה, תאריכים ומיון לערכי ברירת המחדל. אינה פוגעת בנתוני ההצעה.
  const resetFilters = () => {
    setSearchTerm('');
    setStatusFilter('הכל');
    setDomainFilter('הכל');
    setUnitFilter('הכל');
    setDateFrom('');
    setDateTo('');
    setSortBy('newest');
  };

  // מרכיב את רשימת ההצעות לאחר חיפוש, סינון ומיון.
  const filteredSuggestions = useMemo(() => {
    if (invalidDateRange) return [];
    const normalizedSearch = searchTerm.trim().toLowerCase();

    const filtered = suggestions.filter((suggestion) => {
      const matchesSearch = !normalizedSearch
        || suggestion.title?.toLowerCase().includes(normalizedSearch)
        || suggestion.soldier?.soldierName?.toLowerCase().includes(normalizedSearch)
        || suggestion.soldier?.fullName?.toLowerCase().includes(normalizedSearch)
        || suggestion.soldier?.idNumber?.includes(normalizedSearch)
        || suggestion.unit?.toLowerCase().includes(normalizedSearch);

      const matchesStatus = statusFilter === 'הכל' || suggestion.status === statusFilter;
      const domainLabel = getDomainLabel(suggestion);
      const matchesDomain = domainFilter === 'הכל'
        || domainLabel === domainFilter
        || (domainFilter === 'אחר' && domainLabel.startsWith('אחר - '));
      const matchesUnit = unitFilter === 'הכל' || suggestion.unit === unitFilter;
      const submissionDate = getSubmissionDate(suggestion);
      const matchesDate = (!dateFrom && !dateTo) || (submissionDate
        && (!dateFrom || submissionDate >= dateFrom)
        && (!dateTo || submissionDate <= dateTo));
      return matchesSearch && matchesStatus && matchesDomain && matchesUnit && matchesDate;
    });

    // המיון נותן למנהל שליטה על הסדר ולא משאיר את המסך סטטי.
    filtered.sort((a, b) => {
      if (sortBy === 'title') {
        return (a.title || '').localeCompare(b.title || '', 'he');
      }

      if (sortBy === 'updated') {
        // ממירה תאריך עדכון חזרה לערך מילישניות למיון מחדש לפי עדכון אחרון.
        const getUpdateTime = (suggestion) => {
          const value = getLastUpdate(suggestion);
          const date = /^\d{1,2}[./]\d{1,2}[./]\d{4}$/.test(String(value || '').trim())
            ? parseSubmissionDate(value)
            : value;
          return Date.parse(date) || 0;
        };
        return getUpdateTime(b) - getUpdateTime(a);
      }

      const dateOrder = getSubmissionDate(b).localeCompare(getSubmissionDate(a));
      if (dateOrder) return dateOrder;
      const firstCreated = Date.parse(a.createdAt);
      const secondCreated = Date.parse(b.createdAt);
      return Number.isNaN(firstCreated) || Number.isNaN(secondCreated) ? 0 : secondCreated - firstCreated;
    });

    return filtered;
  }, [suggestions, searchTerm, statusFilter, domainFilter, unitFilter, dateFrom, dateTo, sortBy, invalidDateRange]);

  // מנקה תווים מיוחדים לפני ייצוא HTML לאקסל.
// מנקה תווים HTML לפני הכנסת ערכים לטבלת ייצוא Excel. מקבלת ערך ומחזירה מחרוזת בטוחה.
  const escapeHtml = (value) => String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  // בונה את השורות המיוצאות לאקסל מתוך ההצעות שנבחרו.
// ממירה רשימת הצעות מסוננת לשורות תקן לייצוא Excel. מקבלת מערך ומחזירה מערך אובייקטים עם כותרות בעברית.
  const buildExcelRows = (items) => items.map((suggestion) => ({
    'מספר הצעה': suggestion.id || '',
    'שם ההצעה': suggestion.title || '',
    'מגיש': suggestion.soldier?.fullName || suggestion.soldier?.soldierName || '',
    'תעודת זהות': suggestion.soldier?.idNumber || '',
    'יחידה': suggestion.unit || '',
    'תחום': getDomainLabel(suggestion),
    'סטטוס': suggestion.status || '',
    'כפילות': hasDuplicateState(suggestion) ? getDuplicateDecisionLabel(suggestion.duplicateReviewStatus, suggestion.isDuplicate) : 'לא',
    'תאריך ועדה': suggestion.committeeDate || '',
    'תאריך הגשה': formatSubmissionDate(suggestion),
    'עדכון אחרון': formatDate(getLastUpdate(suggestion))
  }));

  // יוצר קובץ אקסל בסיסי מתוך שורות שכבר הוכנו לייצוא.
// בונה HTML-Excel מוקטן מהשורות ושומר אותו כקובץ .xls באמצעות file-saver. לא נכתב למסד.
  const exportRowsToExcel = (rows, fileName) => {
    const headers = Object.keys(rows[0] || {});
    const tableHead = headers.map((header) => `<th>${escapeHtml(header)}</th>`).join('');
    const tableRows = rows.map((row) => (
      `<tr>${headers.map((header) => `<td>${escapeHtml(row[header])}</td>`).join('')}</tr>`
    )).join('');

    const workbookHtml = `
      <html xmlns:o="urn:schemas-microsoft-com:office:office"
            xmlns:x="urn:schemas-microsoft-com:office:excel"
            xmlns="http://www.w3.org/TR/REC-html40">
        <head>
          <meta charset="utf-8" />
          <style>
            body { font-family: Arial, sans-serif; direction: rtl; }
            table { border-collapse: collapse; width: 100%; }
            th, td { border: 1px solid #cfd8e3; padding: 8px; text-align: right; }
            th { background: #e8eef7; }
          </style>
        </head>
        <body>
          <table>
            <thead><tr>${tableHead}</tr></thead>
            <tbody>${tableRows}</tbody>
          </table>
        </body>
      </html>
    `;

    const blob = new Blob(['\ufeff', workbookHtml], {
      type: 'application/vnd.ms-excel;charset=utf-8;'
    });
    saveAs(blob, `${fileName}.xls`);
  };

  // מייצא הצעה בודדת לקובץ אקסל.
// מייצאת הצעה יחידה לקובץ Excel על פי המזהה והכותרת שלה.
  const exportSuggestionToExcel = (suggestion) => {
    exportRowsToExcel(buildExcelRows([suggestion]), `IdeaForce_${suggestion.id}`);
  };

  // מייצא את כל ההצעות המוצגות כרגע לאחר סינון.
// מייצאת רק את רשימת filteredSuggestions הנוכחית, כך שהייצוא תואם לסינון ולמונה.
  const exportFilteredSuggestionsToExcel = () => {
    exportRowsToExcel(buildExcelRows(filteredSuggestions), 'IdeaForce_Suggestions');
  };

  // יוצר מסמך Word מסודר עבור הצעה אחת לצורך הדפסה או שיתוף.
// בונה מסמך Word בעברית מהצעה יחידה ומוריד אותו כ-DOCX. אינה שומרת מסמך במסד.
  const generateWordDocument = (suggestion) => {
    // יוצר פסקה מיושרת לימין עם תמיכה נוחה בעברית עבור מסמך ה-Word.
// עוזרת לבניית פסקה מימין לשמאל במסמך Word ומחזירה אובייקט Paragraph עם הכיוון והיישור הנדרשים.
    const createHebrewParagraph = (text, options = {}) => (
      new Paragraph({
        children: [new TextRun({ text, size: 24, font: 'Arial', ...options.textOptions })],
        bidirectional: true,
        alignment: AlignmentType.RIGHT,
        ...options
      })
    );

    const doc = new Document({
      sections: [{
        properties: {},
        children: [
          new Paragraph({
            text: 'טופס הצעת ייעול - IdeaForce',
            heading: HeadingLevel.HEADING_1,
            alignment: AlignmentType.CENTER,
            bidirectional: true,
            spacing: { after: 300 }
          }),
          createHebrewParagraph(`מספר ההצעה: ${suggestion.id}`),
          createHebrewParagraph(`תאריך ההגשה: ${formatSubmissionDate(suggestion)}`),
          createHebrewParagraph(`סטטוס נוכחי: ${suggestion.status}`, { spacing: { after: 300 } }),
          createHebrewParagraph('------------------------------------------------', { alignment: AlignmentType.CENTER }),
          createHebrewParagraph('פרטי המגיש:', { heading: HeadingLevel.HEADING_2 }),
          createHebrewParagraph(`שם: ${suggestion.soldier?.soldierName || suggestion.soldier?.fullName || ''}`),
          createHebrewParagraph(`ת"ז: ${suggestion.soldier?.idNumber || ''}`),
          createHebrewParagraph(`יחידה: ${suggestion.unit || ''} | גף: ${suggestion.gaf || ''}`, { spacing: { after: 300 } }),
          createHebrewParagraph('פרטי ההצעה:', { heading: HeadingLevel.HEADING_2 }),
          createHebrewParagraph('נושא:', { textOptions: { bold: true } }),
          createHebrewParagraph(suggestion.title || '', { spacing: { after: 150 } }),
          createHebrewParagraph('מצב קיים:', { textOptions: { bold: true } }),
          createHebrewParagraph(suggestion.currentState || '', { spacing: { after: 150 } }),
          createHebrewParagraph('ההצעה:', { textOptions: { bold: true } }),
          createHebrewParagraph(suggestion.proposal || '', { spacing: { after: 150 } }),
          createHebrewParagraph('תועלת צפויה:', { textOptions: { bold: true } }),
          createHebrewParagraph(suggestion.improvement || '', { spacing: { after: 300 } })
        ]
      }]
    });

    Packer.toBlob(doc).then((blob) => {
      saveAs(blob, `IdeaForce_${suggestion.id}.docx`);
    });
  };

  return (
    <div className="admin-shell">
      <AppToast message={toast.message} tone={toast.tone} onClose={() => setToast({ message: '', tone: 'info' })} />
      <header className="admin-hero">
        <div>
          <span className="admin-kicker">מרחב ניהולי</span>
          <h1>ניהול הצעות</h1>
          <p>תמונת מצב מהירה, מעבר נוח בין הצעות, וקבלת החלטות במקום אחד.</p>
        </div>

        <div className="header-actions">
          <button className="stats-btn" onClick={() => navigate('/admin/stats')}>
            מעבר לדשבורד
          </button>
          <button className="excel-btn" onClick={exportFilteredSuggestionsToExcel} disabled={invalidDateRange}>
            ייצוא לאקסל
          </button>
          <button className="logout-btn" onClick={handleLogout}>
            יציאה
          </button>
        </div>
      </header>

      <section className="admin-summary-grid">
        {summaryCards.map((card) => (
          <article key={card.label} className={`summary-card ${card.tone}`}>
            <span className="summary-card-label">{card.label}</span>
            <strong className="summary-card-value">{card.value}</strong>
          </article>
        ))}
      </section>

      <section className="admin-filters-card">
        <input
          type="text"
          placeholder="חיפוש לפי כותרת, מגיש, תעודת זהות או יחידה"
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
          className="admin-search"
        />

        <select aria-label="סינון לפי סטטוס" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="admin-filter">
          <option value="הכל">כל הסטטוסים</option>
          <option value="בהמתנה">בהמתנה</option>
          <option value="בטיפול">בטיפול</option>
          <option value="מאושר">מאושר</option>
          <option value="נדחה">נדחה</option>
        </select>

        <select aria-label="סינון לפי תחום" value={domainFilter} onChange={(e) => setDomainFilter(e.target.value)} className="admin-filter">
          <option value="הכל">כל התחומים</option>
          {domainOptions.map((domain) => <option key={domain} value={domain}>{domain}</option>)}
        </select>

        <select aria-label="סינון לפי יחידה" value={unitFilter} onChange={(e) => setUnitFilter(e.target.value)} className="admin-filter">
          <option value="הכל">כל היחידות</option>
          {unitOptions.map((unit) => <option key={unit} value={unit}>{unit}</option>)}
        </select>

        <label className="admin-date-filter">
          מתאריך הגשה
          <input type="date" aria-label="מתאריך הגשה" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} className="admin-filter" />
        </label>
        <label className="admin-date-filter">
          עד תאריך הגשה
          <input type="date" aria-label="עד תאריך הגשה" value={dateTo} onChange={(e) => setDateTo(e.target.value)} className="admin-filter" />
        </label>

        <select aria-label="מיון הצעות" value={sortBy} onChange={(e) => setSortBy(e.target.value)} className="admin-filter">
          <option value="newest">מיון: חדשות תחילה</option>
          <option value="updated">מיון: עדכון אחרון</option>
          <option value="title">מיון: כותרת א-ב</option>
        </select>

        <button type="button" className="admin-reset-filters" onClick={resetFilters}>איפוס מסננים וחיפוש</button>

        <div className="results-pill" aria-live="polite">
          מוצגות <strong>{filteredSuggestions.length}</strong> הצעות
        </div>
        {invalidDateRange && <p className="admin-filter-error" role="alert">תאריך ההתחלה חייב להיות מוקדם מתאריך הסיום או שווה לו.</p>}
      </section>

      <section className="admin-list-shell">
        {loading ? (
          <p className="admin-empty">טוען נתונים...</p>
        ) : invalidDateRange ? null : filteredSuggestions.length === 0 ? (
          <p className="admin-empty">לא נמצאו הצעות שתואמות לחיפוש ולסינון שנבחרו.</p>
        ) : (
          filteredSuggestions.map((suggestion) => (
            <article key={suggestion.id || suggestion._id} className="admin-suggestion-card">
              <div className="card-header-row">
                <div>
                  <span className="card-code">#{suggestion.id}</span>
                  <h3>{suggestion.title}</h3>
                </div>

                <div className="card-badges">
                  {hasDuplicateState(suggestion) && (
                    <span className="duplicate-badge">
                      <span className="duplicate-icon">⚠</span>
                      {getDuplicateDecisionLabel(suggestion.duplicateReviewStatus, suggestion.isDuplicate)}
                    </span>
                  )}

                  <span className={`status-badge ${getStatusClass(suggestion.status)}`}>
                    {suggestion.status}
                  </span>
                </div>
              </div>

              <div className="admin-card-grid">
                <div className="admin-meta-box">
                  <span className="meta-label">מגיש</span>
                  <span className="meta-value">{suggestion.soldier?.fullName || suggestion.soldier?.soldierName || '-'}</span>
                </div>
                <div className="admin-meta-box">
                  <span className="meta-label">תעודת זהות</span>
                  <span className="meta-value">{suggestion.soldier?.idNumber || '-'}</span>
                </div>
                <div className="admin-meta-box">
                  <span className="meta-label">יחידה</span>
                  <span className="meta-value">{suggestion.unit || '-'}</span>
                </div>
                <div className="admin-meta-box">
                  <span className="meta-label">תחום</span>
                  <span className="meta-value">{getDomainLabel(suggestion)}</span>
                </div>
                <div className="admin-meta-box">
                  <span className="meta-label">עדכון אחרון</span>
                  <span className="meta-value">{formatDate(getLastUpdate(suggestion))}</span>
                </div>
                <div className="admin-meta-box">
                  <span className="meta-label">ועדת ייעול</span>
                  <span className="meta-value">{suggestion.displayInCommittee ? 'תוצג בוועדה' : 'לא תוצג בוועדה'}</span>
                </div>
                <div className="admin-meta-box">
                  <span className="meta-label">תאריך ועדה</span>
                  <span className="meta-value">{suggestion.committeeDate || '-'}</span>
                </div>
              </div>

              <div className="admin-card-footer">
                <button className="card-action primary" onClick={() => setSelectedSuggestion(suggestion)}>
                  צפייה וניהול
                </button>
                <button className="card-action secondary" onClick={() => generateWordDocument(suggestion)}>
                  Word
                </button>
                <button className="card-action secondary" onClick={() => exportSuggestionToExcel(suggestion)}>
                  Excel
                </button>
              </div>
            </article>
          ))
        )}
      </section>

      {selectedSuggestion && (
        <div className="modal-overlay" onClick={() => setSelectedSuggestion(null)}>
          <div className="modal-content-large" onClick={(e) => e.stopPropagation()}>
            <button className="modal-close" onClick={() => setSelectedSuggestion(null)}>×</button>

            <div className="modal-header">
              <div>
                <span className="card-code">#{selectedSuggestion.id}</span>
                <h2>{selectedSuggestion.title}</h2>
                <p>הוגשה בתאריך {formatSubmissionDate(selectedSuggestion)}</p>
              </div>
              <span className={`status-badge ${getStatusClass(selectedSuggestion.status)}`}>
                {selectedSuggestion.status}
              </span>
            </div>

            <div className="modal-grid">
              <div className="modal-section">
                <div className="detail-card">
                  <h3>פרטי ההצעה</h3>
                  <div className="detail-item"><label>תחום</label><p>{getDomainLabel(selectedSuggestion)}</p></div>
                  <div className="detail-item"><label>מצב קיים</label><p>{selectedSuggestion.currentState || '-'}</p></div>
                  <div className="detail-item"><label>ההצעה</label><p>{selectedSuggestion.proposal || '-'}</p></div>
                  <div className="detail-item"><label>שיפור צפוי</label><p>{selectedSuggestion.improvement || '-'}</p></div>
                  {selectedSuggestion.attachment?.filename && (
                    <div className="detail-item">
                      <label>מסמך מצורף</label>
                      <p>{selectedSuggestion.attachment.filename}</p>
                      <button type="button" className="word-export-btn" onClick={() => handleAttachmentDownload(selectedSuggestion)}>
                        הורדת מסמך
                      </button>
                    </div>
                  )}
                </div>

                <div className="detail-card">
                  <h3>היסטוריית סטטוסים</h3>
                  {selectedSuggestion.history?.length ? (
                    selectedSuggestion.history.map((item, index) => (
                      <div className="history-row" key={`${item.date}-${index}`}>
                        <strong>{item.status || '-'}</strong>
                        <span>{formatDate(item.date)}</span>
                        {item.actorUsername && <span>בוצע על ידי: {item.actorUsername}</span>}
                        <p>{item.note || 'ללא הערה'}</p>
                      </div>
                    ))
                  ) : (
                    <p className="admin-empty compact">אין היסטוריה להצגה.</p>
                  )}
                </div>
              </div>

              <aside className="modal-sidebar">
                <div className="sidebar-box">
                  <h3>פרטי המגיש</h3>
                  <p><strong>שם:</strong> {selectedSuggestion.soldier?.fullName || selectedSuggestion.soldier?.soldierName || '-'}</p>
                  <p><strong>ת"ז:</strong> {selectedSuggestion.soldier?.idNumber || '-'}</p>
                  <p><strong>טלפון:</strong> {selectedSuggestion.soldier?.phone || '-'}</p>
                  <p><strong>יחידה:</strong> {selectedSuggestion.unit || '-'}</p>
                  <p><strong>גף:</strong> {selectedSuggestion.gaf || '-'}</p>
                </div>

                {hasDuplicateState(selectedSuggestion) && (
                  <div className="sidebar-box duplicate-box">
                    <h3>ניהול כפילויות</h3>
                    <div className="duplicate-summary-row">
                      <span className="duplicate-badge">
                        <span className="duplicate-icon">⚠</span>
                        {getDuplicateDecisionLabel(selectedSuggestion.duplicateReviewStatus, selectedSuggestion.isDuplicate)}
                      </span>
                    </div>
                    <p><strong>דומה להצעה מספר:</strong> {selectedSuggestion.duplicateOfId || '-'}</p>
                    <p><strong>כותרת הצעה דומה:</strong> {selectedSuggestion.duplicateOfTitle || '-'}</p>

                    {getRelatedSuggestion(selectedSuggestion) && (
                      <button className="related-suggestion-btn" onClick={() => openRelatedSuggestion(selectedSuggestion)}>
                        פתח הצעה קשורה
                      </button>
                    )}

                    <select
                      value={duplicateDecision}
                      onChange={(e) => setDuplicateDecision(e.target.value)}
                      className="modal-status-select"
                    >
                      <option value="suspected">כפילות חשודה</option>
                      <option value="confirmed_duplicate">כפילות מאושרת</option>
                      <option value="improved_version">גרסה משופרת</option>
                      <option value="not_duplicate">לא כפילות</option>
                    </select>

                    <textarea
                      className="duplicate-note-input"
                      rows="4"
                      value={duplicateNote}
                      onChange={(e) => setDuplicateNote(e.target.value)}
                      placeholder="הערת מנהל לגבי ההחלטה"
                    />

                    <button className="duplicate-save-btn" onClick={() => handleDuplicateReviewSave(selectedSuggestion.id || selectedSuggestion._id)}>
                      שמירת החלטת כפילות
                    </button>
                  </div>
                )}

                <div className="sidebar-box action-box">
                  <h3>פעולות ניהול</h3>
                  <label className="committee-label" htmlFor="feasibility-decision">החלטת ישימות</label>
                  <select id="feasibility-decision" className="modal-status-select" value={feasibility} onChange={(event) => setFeasibility(event.target.value)} disabled={feasibilitySaving}>
                    <option value="undetermined">טרם נקבע</option>
                    <option value="feasible">ישימה</option>
                    <option value="not_feasible">אינה ישימה</option>
                  </select>
                  <button type="button" className="committee-save-btn" disabled={feasibilitySaving} onClick={() => handleFeasibilitySave(selectedSuggestion.id)}>
                    שמירת החלטת ישימות
                  </button>
                  <label className="committee-label" htmlFor="status-note">הערת מנהל לשינוי הסטטוס (לא חובה)</label>
                  <textarea
                    id="status-note"
                    className="status-note-input"
                    rows="3"
                    maxLength={2000}
                    value={statusNote}
                    onChange={(e) => setStatusNote(e.target.value)}
                    disabled={statusSaving}
                  />
                  <select
                    aria-label="שינוי סטטוס"
                    value={selectedSuggestion.status}
                    onChange={(e) => handleStatusChange(selectedSuggestion.id || selectedSuggestion._id, e.target.value)}
                    className="modal-status-select"
                    disabled={statusSaving}
                  >
                    <option value="בהמתנה">בהמתנה</option>
                    <option value="בטיפול">בטיפול</option>
                    <option value="מאושר">מאושר</option>
                    <option value="נדחה">נדחה</option>
                  </select>

                  <div className="committee-box">
                    <span className="committee-label">הצגה בוועדת הצעת ייעול</span>
                    <div className="committee-actions">
                      <button
                        type="button"
                        className={`committee-toggle ${committeeDecision ? 'active' : ''}`}
                        onClick={() => setCommitteeDecision(true)}
                      >
                        תוצג בוועדה
                      </button>
                      <button
                        type="button"
                        className={`committee-toggle ${!committeeDecision ? 'active off' : ''}`}
                        onClick={() => setCommitteeDecision(false)}
                      >
                        לא תוצג
                      </button>
                    </div>
                    {committeeDecision && (
                      <>
                        {/* תאריך הוועדה נשמר על ההצעה כדי לאפשר אחר כך סינון נוח לפי ועדה קרובה או תאריך מסוים. */}
                        <label className="committee-date-label">
                          תאריך ועדה
                          <input
                            type="date"
                            className="committee-date-input"
                            value={committeeDate}
                            onChange={(e) => setCommitteeDate(e.target.value)}
                          />
                        </label>
                      </>
                    )}
                    <label className="committee-date-label" htmlFor="committee-note">הערת ועדה (לא חובה)</label>
                    <textarea id="committee-note" className="status-note-input" rows="3" maxLength={2000} value={committeeNote} onChange={(event) => setCommitteeNote(event.target.value)} />
                    <button
                      type="button"
                      className="committee-save-btn"
                      onClick={() => handleCommitteeSave(selectedSuggestion.id || selectedSuggestion._id)}
                    >
                      שמירת החלטת ועדה
                    </button>
                  </div>

                  <button className="word-export-btn" onClick={() => generateWordDocument(selectedSuggestion)}>
                    ייצוא ל-Word
                  </button>
                  <button className="excel-export-btn" onClick={() => exportSuggestionToExcel(selectedSuggestion)}>
                    ייצוא ל-Excel
                  </button>
                  <button className="delete-btn" onClick={() => handleDelete(selectedSuggestion.id || selectedSuggestion._id)}>
                    מחק הצעה
                  </button>
                </div>
              </aside>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default AdminDashboard;
