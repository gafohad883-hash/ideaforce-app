import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import NewSuggestionDetails from './NewSuggestionDetails';

const mockNavigate = jest.fn();
jest.mock('react-router-dom', () => ({
  useNavigate: () => mockNavigate,
  useLocation: () => ({ state: { soldier: {
    fullName: 'מגיש בדיקה', idNumber: '123456789', phone: '0501234567',
    email: 'soldier@example.invalid', rank: 'סמל', serviceType: 'חובה'
  } } })
}), { virtual: true });

// עוזרת לבדיקות ומרכיבה את רכיב הטופס במרכיב React Testing Library.
function renderForm() {
  return render(<NewSuggestionDetails />);
}

beforeEach(() => {
  sessionStorage.clear();
  mockNavigate.mockReset();
  Object.defineProperty(global, 'crypto', { configurable: true, value: { randomUUID: () => '11111111-1111-4111-8111-111111111111' } });
});

test('allows selecting, replacing and removing an optional attachment', () => {
  renderForm();
  const input = screen.getByLabelText(/מסמך מצורף/);
  fireEvent.change(input, { target: { files: [new File(['first'], 'first.pdf', { type: 'application/pdf' })] } });
  expect(screen.getByText('first.pdf')).toBeInTheDocument();
  fireEvent.change(input, { target: { files: [new File(['second'], 'second.docx')] } });
  expect(screen.queryByText('first.pdf')).not.toBeInTheDocument();
  expect(screen.getByText('second.docx')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'הסרת מסמך' }));
  expect(screen.queryByText('second.docx')).not.toBeInTheDocument();
});

test('retries with the same idempotency key and preserves the selected file', async () => {
  const fetchMock = jest.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({
    ok: true,
    json: async () => ({ duplicateInfo: { isDuplicate: false }, emailSent: true })
  });
  global.fetch = fetchMock;
  const { container } = renderForm();
  fireEvent.change(screen.getByPlaceholderText('למשל: ייעול תהליך בוקר בגף'), { target: { value: 'כותרת' } });
  fireEvent.change(screen.getByPlaceholderText('מה קורה היום ומה הבעיה...'), { target: { value: 'מצב קיים' } });
  fireEvent.change(screen.getByPlaceholderText('מה הפתרון שאתה מציע...'), { target: { value: 'פתרון' } });
  fireEvent.change(container.querySelector('[name="domain"]'), { target: { value: 'הדרכה' } });
  fireEvent.change(container.querySelector('[name="unit"]'), { target: { value: 'תחזוקה' } });
  fireEvent.change(screen.getByLabelText(/מסמך מצורף/), { target: { files: [new File(['document'], 'test.pdf', { type: 'application/pdf' })] } });

  fireEvent.click(screen.getByRole('button', { name: 'שליחת ההצעה' }));
  await screen.findByText('שגיאת תקשורת מול השרת.');
  fireEvent.click(screen.getByRole('button', { name: 'שליחת ההצעה' }));
  await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/success', expect.any(Object)));

  expect(fetchMock).toHaveBeenCalledTimes(2);
  const first = fetchMock.mock.calls[0][1];
  const second = fetchMock.mock.calls[1][1];
  expect(first.headers['Idempotency-Key']).toBe(second.headers['Idempotency-Key']);
  expect(first.body.get('attachment').name).toBe('test.pdf');
  expect(second.body.get('attachment').name).toBe('test.pdf');
  expect(sessionStorage.getItem('ideaForceSubmissionKey')).toBeNull();
  delete global.fetch;
});

test('requires confirmation before starting a new submission after a retry conflict', async () => {
  global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 409, json: async () => ({ error: 'הניסיון כבר נקלט' }) });
  const confirm = jest.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  const { container } = renderForm();
  fireEvent.change(screen.getByPlaceholderText('למשל: ייעול תהליך בוקר בגף'), { target: { value: 'כותרת' } });
  fireEvent.change(screen.getByPlaceholderText('מה קורה היום ומה הבעיה...'), { target: { value: 'מצב קיים' } });
  fireEvent.change(screen.getByPlaceholderText('מה הפתרון שאתה מציע...'), { target: { value: 'פתרון' } });
  fireEvent.change(container.querySelector('[name="domain"]'), { target: { value: 'הדרכה' } });
  fireEvent.change(container.querySelector('[name="unit"]'), { target: { value: 'תחזוקה' } });
  fireEvent.click(screen.getByRole('button', { name: 'שליחת ההצעה' }));
  const restart = await screen.findByRole('button', { name: 'התחלת הגשה חדשה' });
  fireEvent.click(restart);
  expect(sessionStorage.getItem('ideaForceSubmissionKey')).not.toBeNull();
  fireEvent.click(restart);
  expect(sessionStorage.getItem('ideaForceSubmissionKey')).toBeNull();
  confirm.mockRestore();
  delete global.fetch;
});