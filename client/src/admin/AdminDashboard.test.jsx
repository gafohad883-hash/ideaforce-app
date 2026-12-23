import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import { saveAs } from 'file-saver';
import AdminDashboard from './AdminDashboard';

const mockNavigate = jest.fn();
jest.mock('react-router-dom', () => ({ useNavigate: () => mockNavigate }), { virtual: true });
jest.mock('file-saver', () => ({ saveAs: jest.fn() }), { virtual: true });
jest.mock('docx', () => ({ Document: jest.fn(), Packer: {}, Paragraph: jest.fn(), TextRun: jest.fn(), AlignmentType: {}, HeadingLevel: {} }), { virtual: true });

const suggestions = [
  { id: 'TEST-001', title: 'הצעת הדרכה', domain: 'הדרכה', unit: 'תחזוקה', status: 'בהמתנה', date: '01.02.2025', soldier: { fullName: 'מגיש א' } },
  { id: 'TEST-002', title: 'הצעת איכות', domain: 'איכות', unit: 'מנהלה', status: 'בטיפול', date: '2/2/2025', soldier: { fullName: 'מגיש ב' } },
  { _id: 'attachment-id', id: 'TEST-003', title: 'הצעת ציוד', domain: 'אחר', otherDomain: 'ציוד', unit: 'תחזוקה', status: 'בהמתנה', date: '03.02.2025', createdAt: '2025-02-03T15:00:00Z', attachment: { filename: 'example.pdf' } },
  { id: 'TEST-004', title: 'הצעת תפעול', domain: 'אחר', otherDomain: 'תפעול', unit: 'מנהלה', status: 'בטיפול', date: '04.02.2025' },
  { id: 'TEST-005', title: 'הצעת גיבוי', domain: 'הדרכה', unit: 'תחזוקה', status: 'מאושר', date: '31.02.2025', createdAt: '2025-02-05T12:00:00Z' },
  { id: 'TEST-006', title: 'הצעת ללא תאריך', domain: 'איכות', unit: 'מנהלה', status: 'בהמתנה', date: 'לא ידוע' },
  { id: 'TEST-007', title: 'הצעת ציוד שנייה', domain: 'אחר', otherDomain: 'ציוד', unit: 'תחזוקה', status: 'בטיפול', date: '2025-02-03', createdAt: '2025-02-03T08:00:00Z' }
];

beforeEach(() => {
  jest.clearAllMocks();
  global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => suggestions });
});

afterEach(() => {
  delete global.fetch;
});

const renderDashboard = async () => {
  const view = render(<AdminDashboard />);
  await screen.findByRole('heading', { name: 'הצעת הדרכה' });
  return view;
};

const setFilter = (name, value) => {
  fireEvent.change(screen.getByLabelText(name), { target: { value } });
};

const displayedTitles = () => screen.queryAllByRole('heading', { level: 3 }).map((heading) => heading.textContent);

const readBlob = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = reject;
  reader.readAsText(blob);
});

test('filters suggestions by domain', async () => {
  await renderDashboard();
  setFilter('סינון לפי תחום', 'הדרכה');
  expect(displayedTitles()).toEqual(['הצעת גיבוי', 'הצעת הדרכה']);
  expect(screen.getByText(/מוצגות/)).toHaveTextContent('מוצגות 2 הצעות');
});

test('filters by unit and status independently', async () => {
  await renderDashboard();
  setFilter('סינון לפי יחידה', 'מנהלה');
  expect(displayedTitles()).toEqual(['הצעת תפעול', 'הצעת איכות', 'הצעת ללא תאריך']);
  setFilter('סינון לפי יחידה', 'הכל');
  setFilter('סינון לפי סטטוס', 'מאושר');
  expect(displayedTitles()).toEqual(['הצעת גיבוי']);
});

test('combines search, status, domain, unit, dates and sorting, then resets them', async () => {
  await renderDashboard();
  fireEvent.change(screen.getByPlaceholderText(/חיפוש לפי כותרת/), { target: { value: 'ציוד' } });
  setFilter('סינון לפי סטטוס', 'בהמתנה');
  setFilter('סינון לפי תחום', 'אחר');
  setFilter('סינון לפי יחידה', 'תחזוקה');
  setFilter('מתאריך הגשה', '2025-02-03');
  setFilter('עד תאריך הגשה', '2025-02-03');
  setFilter('מיון הצעות', 'title');
  expect(displayedTitles()).toEqual(['הצעת ציוד']);
  expect(screen.getByText(/מוצגות/)).toHaveTextContent('מוצגות 1 הצעות');

  fireEvent.click(screen.getByRole('button', { name: 'איפוס מסננים וחיפוש' }));
  expect(screen.getByPlaceholderText(/חיפוש לפי כותרת/)).toHaveValue('');
  ['סינון לפי סטטוס', 'סינון לפי תחום', 'סינון לפי יחידה'].forEach((label) => expect(screen.getByLabelText(label)).toHaveValue('הכל'));
  expect(screen.getByLabelText('מתאריך הגשה')).toHaveValue('');
  expect(screen.getByLabelText('עד תאריך הגשה')).toHaveValue('');
  expect(screen.getByLabelText('מיון הצעות')).toHaveValue('newest');
  expect(displayedTitles()).toHaveLength(7);
  expect(screen.getByText(/מוצגות/)).toHaveTextContent('מוצגות 7 הצעות');
});

test('includes both date boundaries and handles legacy formats and creation-date fallback', async () => {
  await renderDashboard();
  setFilter('מתאריך הגשה', '2025-02-02');
  expect(displayedTitles()).toEqual(['הצעת גיבוי', 'הצעת תפעול', 'הצעת ציוד', 'הצעת ציוד שנייה', 'הצעת איכות']);
  setFilter('עד תאריך הגשה', '2025-02-03');
  expect(displayedTitles()).toEqual(['הצעת ציוד', 'הצעת ציוד שנייה', 'הצעת איכות']);
  setFilter('מתאריך הגשה', '2025-02-03');
  expect(displayedTitles()).toEqual(['הצעת ציוד', 'הצעת ציוד שנייה']);
  setFilter('מתאריך הגשה', '');
  setFilter('עד תאריך הגשה', '2025-02-01');
  expect(displayedTitles()).toEqual(['הצעת הדרכה']);
});

test('displays and sorts legacy last-update dates in day-first order', async () => {
  await renderDashboard();
  const card = screen.getByRole('heading', { name: 'הצעת ציוד' }).closest('article');
  expect(within(card).getByText(new Date(2025, 1, 3, 12).toLocaleDateString('he-IL'))).toBeInTheDocument();
  setFilter('מיון הצעות', 'updated');
  expect(displayedTitles().slice(0, 3)).toEqual(['הצעת תפעול', 'הצעת ציוד', 'הצעת ציוד שנייה']);
});

test('shows no results and a clear error for a reversed date range', async () => {
  await renderDashboard();
  setFilter('מתאריך הגשה', '2025-02-06');
  expect(screen.getByText(/לא נמצאו הצעות/)).toBeInTheDocument();
  expect(screen.getByText(/מוצגות/)).toHaveTextContent('מוצגות 0 הצעות');
  setFilter('עד תאריך הגשה', '2025-02-05');
  expect(screen.getByRole('alert')).toHaveTextContent('תאריך ההתחלה חייב להיות מוקדם מתאריך הסיום או שווה לו');
  expect(screen.getByRole('button', { name: 'ייצוא לאקסל' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'איפוס מסננים וחיפוש' }));
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'ייצוא לאקסל' })).toBeEnabled();
});

test('filters all other domains or one detail and displays that detail', async () => {
  await renderDashboard();
  setFilter('סינון לפי תחום', 'אחר');
  expect(displayedTitles()).toEqual(['הצעת תפעול', 'הצעת ציוד', 'הצעת ציוד שנייה']);
  setFilter('סינון לפי תחום', 'אחר - ציוד');
  expect(displayedTitles()).toEqual(['הצעת ציוד', 'הצעת ציוד שנייה']);
  const card = screen.getByRole('heading', { name: 'הצעת ציוד' }).closest('article');
  expect(within(card).getByText('אחר - ציוד')).toBeInTheDocument();
  fireEvent.click(within(card).getByRole('button', { name: 'צפייה וניהול' }));
  const details = screen.getByRole('heading', { name: 'פרטי ההצעה' }).closest('.detail-card');
  expect(within(details).getByText('אחר - ציוד')).toBeInTheDocument();
});

test('exports exactly the filtered results in displayed order, including other-domain details', async () => {
  await renderDashboard();
  setFilter('סינון לפי תחום', 'אחר');
  setFilter('סינון לפי יחידה', 'תחזוקה');
  setFilter('מתאריך הגשה', '2025-02-03');
  setFilter('עד תאריך הגשה', '2025-02-03');
  setFilter('מיון הצעות', 'title');
  const titles = displayedTitles();
  expect(titles).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'ייצוא לאקסל' }));
  expect(saveAs).toHaveBeenCalledTimes(1);
  const [blob, filename] = saveAs.mock.calls[0];
  expect(filename).toBe('IdeaForce_Suggestions.xls');
  const content = await readBlob(blob);
  expect(content).toContain('אחר - ציוד');
  expect(content).toContain(titles[0]);
  expect(content).toContain(titles[1]);
  expect(content.indexOf(titles[0])).toBeLessThan(content.indexOf(titles[1]));
  expect(content).not.toContain('הצעת תפעול');
  expect(content).not.toContain('הצעת הדרכה');
  expect(screen.getByText(/מוצגות/)).toHaveTextContent('מוצגות 2 הצעות');
});

test('keeps the existing authenticated attachment download available', async () => {
  await renderDashboard();
  const blob = new Blob(['mock attachment'], { type: 'application/pdf' });
  global.fetch.mockResolvedValueOnce({ ok: true, blob: async () => blob });
  const card = screen.getByRole('heading', { name: 'הצעת ציוד' }).closest('article');
  fireEvent.click(within(card).getByRole('button', { name: 'צפייה וניהול' }));
  expect(screen.getByText('example.pdf')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'הורדת מסמך' }));
  await waitFor(() => expect(saveAs).toHaveBeenCalledWith(blob, 'example.pdf'));
  expect(global.fetch).toHaveBeenLastCalledWith(expect.stringContaining('/admin/suggestions/attachment-id/attachment'), expect.objectContaining({ credentials: 'include' }));
});

test('sends the status note and displays the saved history again after refresh', async () => {
  let saved = { ...suggestions[2], history: [] };
  global.fetch = jest.fn(async (url, options = {}) => {
    if (options.method === 'PATCH') {
      const { status, note } = JSON.parse(options.body);
      saved = { ...saved, status, history: [...saved.history, { status, note, date: '2025-02-05T12:00:00Z' }] };
      return { ok: true, json: async () => ({ suggestion: saved, emailSent: true }) };
    }
    return { ok: true, json: async () => suggestions.map((item) => item.id === saved.id ? saved : item) };
  });
  const view = await renderDashboard();
  const openSuggestion = () => {
    const card = screen.getByRole('heading', { name: 'הצעת ציוד' }).closest('article');
    fireEvent.click(within(card).getByRole('button', { name: 'צפייה וניהול' }));
  };
  openSuggestion();
  const note = screen.getByLabelText('הערת מנהל לשינוי הסטטוס (לא חובה)');
  expect(note).toHaveAttribute('maxLength', '2000');
  fireEvent.change(note, { target: { value: 'ההצעה הועברה לבדיקה' } });
  fireEvent.change(screen.getByLabelText('שינוי סטטוס'), { target: { value: 'בטיפול' } });
  await waitFor(() => expect(note).toHaveValue(''));
  expect(screen.getByText('ההצעה הועברה לבדיקה', { selector: '.history-row p' })).toBeInTheDocument();
  const patch = global.fetch.mock.calls.find(([, options]) => options?.method === 'PATCH');
  expect(patch[0]).toContain('/admin/suggestions/TEST-003/status');
  expect(JSON.parse(patch[1].body)).toEqual({ status: 'בטיפול', note: 'ההצעה הועברה לבדיקה' });
  view.unmount();
  await renderDashboard();
  openSuggestion();
  expect(screen.getByText('ההצעה הועברה לבדיקה')).toBeInTheDocument();
  expect(screen.getByLabelText('שינוי סטטוס')).toHaveValue('בטיפול');
  expect(screen.getByText('example.pdf')).toBeInTheDocument();
});

test('changes status without a note and keeps the existing default history note', async () => {
  await renderDashboard();
  let saved = { ...suggestions[2], feasibility: 'undetermined' };
  global.fetch = jest.fn(async (url, options = {}) => {
    if (options.method === 'PATCH' && url.endsWith('/feasibility')) {
      saved = { ...saved, feasibility: JSON.parse(options.body).feasibility, history: [...(saved.history || []), { status: saved.status, note: 'החלטת ישימות: ישימה' }] };
      return { ok: true, json: async () => saved };
    }
    if (options.method === 'PATCH' && url.endsWith('/status')) {
      saved = { ...saved, status: 'מאושר', history: [...(saved.history || []), { status: 'מאושר', note: 'עדכון מנהל' }] };
      return { ok: true, json: async () => ({ suggestion: saved, emailSent: true }) };
    }
    return { ok: true, json: async () => suggestions.map((item) => item.id === saved.id ? saved : item) };
  });
  const card = screen.getByRole('heading', { name: 'הצעת ציוד' }).closest('article');
  fireEvent.click(within(card).getByRole('button', { name: 'צפייה וניהול' }));
  fireEvent.change(screen.getByLabelText('החלטת ישימות'), { target: { value: 'feasible' } });
  fireEvent.click(screen.getByRole('button', { name: 'שמירת החלטת ישימות' }));
  await screen.findByText('החלטת ישימות: ישימה');
  fireEvent.change(screen.getByLabelText('שינוי סטטוס'), { target: { value: 'מאושר' } });
  await screen.findByText('עדכון מנהל');
  const patch = global.fetch.mock.calls.find(([url, options]) => url.endsWith('/status') && options?.method === 'PATCH');
  expect(JSON.parse(patch[1].body)).toEqual({ status: 'מאושר', note: '' });
});

test('keeps an unsaved note after a rejected update and clears it when switching suggestions', async () => {
  await renderDashboard();
  let saved = { ...suggestions[2], feasibility: 'undetermined' };
  global.fetch = jest.fn(async (url, options = {}) => {
    if (options.method === 'PATCH' && url.endsWith('/feasibility')) {
      saved = { ...saved, feasibility: JSON.parse(options.body).feasibility, history: [...(saved.history || []), { status: saved.status, note: 'החלטת ישימות: ישימה' }] };
      return { ok: true, json: async () => saved };
    }
    if (options.method === 'PATCH' && url.endsWith('/status')) {
      return { ok: false, status: 400, json: async () => ({ error: 'הערה לא תקינה' }) };
    }
    return { ok: true, json: async () => suggestions.map((item) => item.id === saved.id ? saved : item) };
  });
  const card = screen.getByRole('heading', { name: 'הצעת ציוד' }).closest('article');
  fireEvent.click(within(card).getByRole('button', { name: 'צפייה וניהול' }));
  const note = screen.getByLabelText('הערת מנהל לשינוי הסטטוס (לא חובה)');
  fireEvent.change(note, { target: { value: 'טקסט שטרם נשמר' } });
  fireEvent.change(screen.getByLabelText('החלטת ישימות'), { target: { value: 'feasible' } });
  fireEvent.click(screen.getByRole('button', { name: 'שמירת החלטת ישימות' }));
  await screen.findByText('החלטת ישימות: ישימה');
  fireEvent.change(screen.getByLabelText('שינוי סטטוס'), { target: { value: 'מאושר' } });
  await screen.findByText('הערה לא תקינה');
  expect(note).toHaveValue('טקסט שטרם נשמר');
  expect(screen.getByLabelText('שינוי סטטוס')).toHaveValue('בהמתנה');
  const modal = screen.getByRole('heading', { name: 'פרטי ההצעה' }).closest('.modal-content-large');
  fireEvent.click(within(modal).getByRole('button', { name: '×' }));
  const otherCard = screen.getByRole('heading', { name: 'הצעת הדרכה' }).closest('article');
  fireEvent.click(within(otherCard).getByRole('button', { name: 'צפייה וניהול' }));
  expect(screen.getByLabelText('הערת מנהל לשינוי הסטטוס (לא חובה)')).toHaveValue('');
});

test('saves feasibility and shows it with its history after reload', async () => {
  let saved = { ...suggestions[2] };
  global.fetch = jest.fn(async (url, options = {}) => {
    if (options.method === 'PATCH') {
      saved = { ...saved, feasibility: JSON.parse(options.body).feasibility, history: [{ status: saved.status, note: 'החלטת ישימות: ישימה' }] };
      return { ok: true, json: async () => saved };
    }
    return { ok: true, json: async () => suggestions.map((item) => item.id === saved.id ? saved : item) };
  });
  const view = await renderDashboard();
  const open = () => fireEvent.click(within(screen.getByRole('heading', { name: 'הצעת ציוד' }).closest('article')).getByRole('button', { name: 'צפייה וניהול' }));
  open();
  expect(screen.getByLabelText('החלטת ישימות')).toHaveValue('undetermined');
  fireEvent.change(screen.getByLabelText('החלטת ישימות'), { target: { value: 'feasible' } });
  fireEvent.click(screen.getByRole('button', { name: 'שמירת החלטת ישימות' }));
  await screen.findByText('החלטת ישימות: ישימה');
  view.unmount();
  await renderDashboard();
  open();
  expect(screen.getByLabelText('החלטת ישימות')).toHaveValue('feasible');
  expect(screen.getByText('החלטת ישימות: ישימה')).toBeInTheDocument();
  expect(screen.getByText('example.pdf')).toBeInTheDocument();
});

test('saves committee details and retains existing history after reload without invitation controls', async () => {
  let saved = { ...suggestions[2], displayInCommittee: true, committeeDate: '2027-01-15', history: [{ status: 'בהמתנה', note: 'הזמנה קודמת נשמרה בהיסטוריה' }] };
  global.fetch = jest.fn(async (url, options = {}) => {
    if (options.method === 'PATCH' && url.endsWith('/feasibility')) {
      saved = { ...saved, feasibility: JSON.parse(options.body).feasibility, history: [...saved.history, { status: saved.status, note: 'החלטת ישימות: ישימה' }] };
      return { ok: true, json: async () => saved };
    }
    if (options.method === 'PATCH' && url.endsWith('/committee')) {
      saved = { ...saved, ...JSON.parse(options.body), history: [...saved.history, { status: saved.status, note: 'הערת ועדה: נא להגיע בזמן' }] };
      return { ok: true, json: async () => saved };
    }
    return { ok: true, json: async () => suggestions.map((item) => item.id === saved.id ? saved : item) };
  });
  const view = await renderDashboard();
  const open = () => fireEvent.click(within(screen.getByRole('heading', { name: 'הצעת ציוד' }).closest('article')).getByRole('button', { name: 'צפייה וניהול' }));
  open();
  expect(screen.queryByRole('button', { name: /הזמנה לוועדה|ניסיון חוזר לשליחת/ })).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('החלטת ישימות'), { target: { value: 'feasible' } });
  fireEvent.click(screen.getByRole('button', { name: 'שמירת החלטת ישימות' }));
  await screen.findByText('החלטת ישימות: ישימה');
  fireEvent.change(screen.getByLabelText('תאריך ועדה'), { target: { value: '2027-01-16' } });
  fireEvent.change(screen.getByLabelText('הערת ועדה (לא חובה)'), { target: { value: 'נא להגיע בזמן' } });
  fireEvent.click(screen.getByRole('button', { name: 'שמירת החלטת ועדה' }));
  await screen.findByText('הערת ועדה: נא להגיע בזמן');
  const request = global.fetch.mock.calls.find(([url, options]) => url.endsWith('/committee') && options?.method === 'PATCH');
  expect(request[0]).toContain('/TEST-003/committee');
  expect(JSON.parse(request[1].body)).toEqual({ displayInCommittee: true, committeeDate: '2027-01-16', committeeNote: 'נא להגיע בזמן' });
  view.unmount();
  await renderDashboard();
  open();
  expect(screen.getByLabelText('תאריך ועדה')).toHaveValue('2027-01-16');
  expect(screen.getByLabelText('הערת ועדה (לא חובה)')).toHaveValue('נא להגיע בזמן');
  expect(screen.getByText('הזמנה קודמת נשמרה בהיסטוריה')).toBeInTheDocument();
  expect(screen.getByText('הערת ועדה: נא להגיע בזמן')).toBeInTheDocument();
});

test('blocks approval and committee display until a feasibility decision exists', async () => {
  await renderDashboard();
  const card = screen.getByRole('heading', { name: 'הצעת ציוד' }).closest('article');
  fireEvent.click(within(card).getByRole('button', { name: 'צפייה וניהול' }));

  fireEvent.change(screen.getByLabelText('שינוי סטטוס'), { target: { value: 'מאושר' } });
  expect(await screen.findByText('יש לקבוע תחילה שההצעה ישימה לפני אישורה.')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'תוצג בוועדה' }));
  fireEvent.change(screen.getByLabelText('תאריך ועדה'), { target: { value: '2027-01-15' } });
  fireEvent.click(screen.getByRole('button', { name: 'שמירת החלטת ועדה' }));
  expect(await screen.findByText('יש לקבוע תחילה החלטת ישימות לפני הצגת ההצעה בוועדה.')).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText('החלטת ישימות'), { target: { value: 'feasible' } });
  fireEvent.click(screen.getByRole('button', { name: 'שמירת החלטת ישימות' }));
  fireEvent.change(screen.getByLabelText('שינוי סטטוס'), { target: { value: 'מאושר' } });
  await waitFor(() => expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/status'), expect.objectContaining({ method: 'PATCH' })));
});

test('shows the actor for new history entries and leaves legacy entries without a fake actor', async () => {
  const selected = {
    ...suggestions[2],
    history: [
      { status: 'בהמתנה', note: 'הוגשה על ידי החייל', date: '2025-02-03T12:00:00Z' },
      { status: 'מאושר', note: 'אושר על ידי המנהל', date: '2025-02-04T12:00:00Z', actorUsername: 'test-account-a' }
    ]
  };
  global.fetch.mockResolvedValueOnce({ ok: true, json: async () => suggestions.map((item) => item.id === selected.id ? selected : item) });
  await renderDashboard();
  fireEvent.click(within(screen.getByRole('heading', { name: 'הצעת ציוד' }).closest('article')).getByRole('button', { name: 'צפייה וניהול' }));
  expect(screen.queryByText(/בוצע על ידי: demo-admin/)).not.toBeInTheDocument();
  expect(screen.getByText('בוצע על ידי: test-account-a')).toBeInTheDocument();
  expect(screen.getByText('הוגשה על ידי החייל')).toBeInTheDocument();
});

test('filters, feasibility, status notes, attachments and Excel continue to work together', async () => {
  let saved = { ...suggestions[2], history: [] };
  const attachment = new Blob(['fake document'], { type: 'application/pdf' });
  global.fetch = jest.fn(async (url, options = {}) => {
    if (url.endsWith('/attachment')) return { ok: true, blob: async () => attachment };
    if (options.method === 'PATCH') {
      const body = JSON.parse(options.body);
      if (url.endsWith('/feasibility')) {
        saved = { ...saved, feasibility: body.feasibility, history: [...saved.history, { status: saved.status, note: 'החלטת ישימות: ישימה' }] };
        return { ok: true, json: async () => saved };
      }
      saved = { ...saved, status: body.status, history: [...saved.history, { status: body.status, note: body.note }] };
      return { ok: true, json: async () => ({ suggestion: saved, emailSent: true }) };
    }
    return { ok: true, json: async () => suggestions.map((item) => item.id === saved.id ? saved : item) };
  });
  await renderDashboard();
  setFilter('סינון לפי תחום', 'אחר - ציוד');
  setFilter('סינון לפי יחידה', 'תחזוקה');
  setFilter('סינון לפי סטטוס', 'בהמתנה');
  expect(displayedTitles()).toEqual(['הצעת ציוד']);
  fireEvent.click(within(screen.getByRole('heading', { name: 'הצעת ציוד' }).closest('article')).getByRole('button', { name: 'צפייה וניהול' }));
  fireEvent.click(screen.getByRole('button', { name: 'הורדת מסמך' }));
  await waitFor(() => expect(saveAs).toHaveBeenCalledWith(attachment, 'example.pdf'));
  fireEvent.change(screen.getByLabelText('החלטת ישימות'), { target: { value: 'feasible' } });
  fireEvent.click(screen.getByRole('button', { name: 'שמירת החלטת ישימות' }));
  await screen.findByText('החלטת ישימות: ישימה');
  fireEvent.change(screen.getByLabelText('הערת מנהל לשינוי הסטטוס (לא חובה)'), { target: { value: 'נבדקה בוועדה' } });
  fireEvent.change(screen.getByLabelText('שינוי סטטוס'), { target: { value: 'בטיפול' } });
  await waitFor(() => expect(screen.getByText('נבדקה בוועדה', { selector: '.history-row p' })).toBeInTheDocument());
  expect(screen.getByText(/מוצגות/)).toHaveTextContent('מוצגות 0 הצעות');
  fireEvent.click(within(screen.getByRole('heading', { name: 'פרטי ההצעה' }).closest('.modal-content-large')).getByRole('button', { name: '×' }));
  setFilter('סינון לפי סטטוס', 'הכל');
  fireEvent.click(screen.getByRole('button', { name: 'ייצוא לאקסל' }));
  const content = await readBlob(saveAs.mock.calls[1][0]);
  expect(content).toContain('הצעת ציוד');
  expect(content).toContain('אחר - ציוד');
  expect(content).not.toContain('הצעת הדרכה');
});