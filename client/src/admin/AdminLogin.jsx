import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import '../styles/AdminLogin.css';

// רכיב כניסה למנהל המציג שם משתמש וסיסמה, שולח בקשת התחברות ומעביר לדאשבורד אם הצליחה.
function AdminLogin() {
  const navigate = useNavigate();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');

// מטפל בלחיצה או Enter: מאמת שהשדות מולאו, שולח את פרטי ההתחברות ומעדכן CSRF והניווט. אינו שומר סיסמה מקומית.
  const handleLogin = async () => {
    setError('');

    try {
      const response = await fetch('/api/admin/login', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password })
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        const messages = {
          400: 'נא להזין שם משתמש וסיסמה.',
          401: 'שם משתמש או סיסמה שגויים. הגישה למורשים בלבד.',
          429: 'יותר מדי ניסיונות התחברות. נא לנסות שוב מאוחר יותר.'
        };
        throw new Error(messages[response.status] || 'ההתחברות נכשלה.');
      }

      if (data.csrfToken) {
        sessionStorage.setItem('ideaForceCsrf', data.csrfToken);
      }

      navigate('/admin/dashboard', { replace: true });
    } catch (loginError) {
      setError(loginError.message || 'ההתחברות נכשלה.');
    }
  };

  return (
    <div className="login-container">
      <div className="login-card">
        <h2>כניסת מנהל מערכת 🔒</h2>
        <p>נא להזין פרטי גישה</p>

        <input
          type="text"
          placeholder="שם משתמש"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && handleLogin()}
        />

        <input
          type="password"
          placeholder="סיסמה"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && handleLogin()}
        />

        {error && <p className="error-msg">{error}</p>}

        <button onClick={handleLogin}>כניסה</button>
        <button className="back-link" onClick={() => navigate('/')}>חזרה למסך הבית</button>
      </div>
    </div>
  );
}

export default AdminLogin;