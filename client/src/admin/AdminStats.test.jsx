import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import AdminStats from './AdminStats';

const mockNavigate = jest.fn();
jest.mock('react-router-dom', () => ({ useNavigate: () => mockNavigate }), { virtual: true });
jest.mock('recharts', () => {
  const React = require('react');
  const Container = ({ children }) => React.createElement('div', null, children);
  return Object.fromEntries(['ResponsiveContainer', 'PieChart', 'Pie', 'Cell', 'BarChart', 'Bar', 'LineChart', 'Line', 'XAxis', 'YAxis', 'CartesianGrid', 'Tooltip', 'Legend'].map((name) => [name, Container]));
});

test('calendar-quarter statistics include feasibility and legacy dates but exclude earlier quarters', async () => {
  const now = new Date();
  const quarterStart = new Date(now.getFullYear(), Math.floor(now.getMonth() / 3) * 3, 1, 12);
  const previous = new Date(quarterStart.getFullYear(), quarterStart.getMonth(), 0, 12);
  const legacyDate = `${quarterStart.getDate()}.${quarterStart.getMonth() + 1}.${quarterStart.getFullYear()}`;
  const rows = [
    { id: 'TEST-1', title: 'נוכחית', createdAt: quarterStart.toISOString(), status: 'מאושר', domain: 'הדרכה', feasibility: 'feasible' },
    { id: 'TEST-2', title: 'ישנה בתאריך מקומי', createdAt: 'invalid', date: legacyDate, status: 'בטיפול', domain: 'אחר', otherDomain: 'ציוד' },
    { id: 'TEST-3', title: 'רבעון קודם', createdAt: previous.toISOString(), status: 'נדחה', domain: 'איכות', feasibility: 'not_feasible' },
    { id: 'TEST-4', title: 'ללא תאריך', date: 'invalid', status: 'בהמתנה', domain: 'איכות' }
  ];
  global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => rows });
  render(<AdminStats />);
  await screen.findByText('נוכחית');
  expect(screen.getByText('טרם נקבע').closest('.list-row')).toHaveTextContent('2 הצעות');
  fireEvent.click(screen.getByRole('button', { name: 'רבעון קלנדרי נוכחי' }));
  const panel = screen.getByRole('heading', { name: 'החלטות ישימות' }).closest('.panel');
  expect(within(panel).getByText('ישימה').closest('.list-row')).toHaveTextContent('1 הצעות');
  expect(within(panel).getByText('אינה ישימה').closest('.list-row')).toHaveTextContent('0 הצעות');
  expect(within(panel).getByText('טרם נקבע').closest('.list-row')).toHaveTextContent('1 הצעות');
  expect(screen.queryByText('רבעון קודם')).not.toBeInTheDocument();
  delete global.fetch;
});