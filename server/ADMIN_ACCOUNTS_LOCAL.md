# ניהול חשבונות מנהל מקומי

כלי זה מיועד תחילה למאגרי דמה מקומיים, אך מתוכנן גם לתחזוקת חשבונות אמיתיים לפי אישור מפורש ולא בקישור אוטומטי. הוא אינו מתחבר ל-Atlas, לייצור, או לבסיס שמכיל שם מסד שאינו תואם לסביבת דמה.

## הפעלה

```powershell
cd server
$env:IDEAFORCE_DEMO_MONGO_URI='mongodb://127.0.0.1:27225/<demo-database>?directConnection=true'
npm run manage-admin-accounts -- --list
npm run manage-admin-accounts -- --create --username <secretary-username>
npm run manage-admin-accounts -- --create --username <deputy-username>
npm run manage-admin-accounts -- --reset-password --username <existing-username>
npm run manage-admin-accounts -- --unlock --username <existing-username>
```

## כללי בטיחות

- הסיסמה נכנסת בדיאלוג מוסתר ולא מועברת כמחרוזת בשורת הפקודה.
- URI חיצוני לא מתקבל ללא `IDEAFORCE_ALLOW_PRODUCTION_ADMIN_CLI` ואישור מילולי אינטראקטיבי. אין שימוש ב-Atlas כעת.
- מסד דמה מקומי מוגבל לשמות מוכרים; URI חיצוני אינו מתקבל ללא אישור מפורש ואישור מילולי.
- יצירה אינה מוחקת חשבונות או הצעות קיימים.
- איפוס סיסמה נוגע לחשבון אחד בלבד ומנקה גם נעילה וניסיונות שגויים.
- אין ממשק ניהול משתמשים בשרת או בדפדפן.

## חשבונות אמיתיים לאחר אישור

```powershell
cd server
$env:IDEAFORCE_ADMIN_MONGO_URI='<מאגר-מאושר בלבד; הכנס URI דרך PowerShell ולא בצ\'אט>'
$env:IDEAFORCE_ALLOW_PRODUCTION_ADMIN_CLI='true'
npm run manage-admin-accounts -- --create --username <שם-מזכירה>
npm run manage-admin-accounts -- --create --username <שם-סגנית>
Remove-Item Env:IDEAFORCE_ADMIN_MONGO_URI, Env:IDEAFORCE_ALLOW_PRODUCTION_ADMIN_CLI -ErrorAction SilentlyContinue
```

הפקודה מבקשת אישור מילולי ומסיסמה מוסתרת. אין להריץ אותה עד אישור מפורש לניהול חשבונות אמיתיים.

## הרשאות

כל החשבונות שנוצרו מקבלים תפקיד `admin` ואותן הרשאות ניהול כמו חשבונות המנהל הקיימים. אין משתמשי `viewer` או תפקידים נפרדים כרגע.
