import React, { useEffect, useState } from 'react';
import { Routes, Route, useNavigate } from 'react-router-dom';
import './styles/App.css';

import SoldierHome from './pages/SoldierHome';
import NewSuggestion from './pages/NewSuggestion';
import NewSuggestionDetails from './pages/NewSuggestionDetails';
import SuggestionSuccess from './pages/SuggestionSuccess';
import SoldierSuggestions from './pages/SoldierSuggestions';
import SoldierSuggestionDetails from './pages/SoldierSuggestionDetails';
import AdminDashboard from './admin/AdminDashboard';
import AdminStats from './admin/AdminStats';
import AdminLogin from './admin/AdminLogin';

// רכיב מגן: מציג ילדים רק אם יש סשן מנהל תקין. בטעינה בודק `/api/admin/session` ומפנה ללוגין אם האימות נכשל.
const ProtectedRoute = ({ children }) => {
  const navigate = useNavigate();
  const [isAdmin, setIsAdmin] = useState(false);
  const [loading, setLoading] = useState(true);

  // useEffect בהפעלת ProtectedRoute מבצע בדיקת התחברות מנהל עם cookie; לא משנה הצעות ואינו שומר נתונים.
  useEffect(() => {
    let active = true;

// שולח בקשת session לפידת שרת מאומת ומעדכן state בהתאם לתשובה. קורא לניווט אם אין הרשאה.
    const checkSession = async () => {
      try {
        const response = await fetch('/api/admin/session', { credentials: 'include' });
        if (!response.ok) {
          throw new Error('Unauthorized');
        }

        const payload = await response.json();
        if (active) {
          setIsAdmin(Boolean(payload.authenticated));
        }
      } catch (error) {
        if (active) {
          setIsAdmin(false);
          navigate('/admin', { replace: true });
        }
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    };

    checkSession();
    return () => {
      active = false;
    };
  }, [navigate]);

  if (loading) {
    return null;
  }

  return isAdmin ? children : null;
};

// רכיב השורש: מגדיר את כל נתיבי הלקוח ומרכז את הודעת זכויות ולממשק החייל והמנהלי.
function App() {
  return (
    <div className="app-container">
      <Routes>
        <Route path="/" element={<SoldierHome />} />
        <Route path="/new-suggestion" element={<NewSuggestion />} />
        <Route path="/new-suggestion-details" element={<NewSuggestionDetails />} />
        <Route path="/success" element={<SuggestionSuccess />} />
        <Route path="/my-suggestions" element={<SoldierSuggestions />} />
        <Route path="/my-suggestions/details" element={<SoldierSuggestionDetails />} />

        <Route path="/admin" element={<AdminLogin />} />

        <Route
          path="/admin/dashboard"
          element={
            <ProtectedRoute>
              <AdminDashboard />
            </ProtectedRoute>
          }
        />

        <Route
          path="/admin/stats"
          element={
            <ProtectedRoute>
              <AdminStats />
            </ProtectedRoute>
          }
        />
      </Routes>

      <div className="app-copyright">
        כל הזכויות שמורות לליאור מזוז
      </div>
    </div>
  );
}

export default App;
