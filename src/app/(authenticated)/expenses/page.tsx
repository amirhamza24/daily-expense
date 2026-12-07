import React from 'react';
import { getSession } from '@/lib/auth';
import { db } from '@/lib/db';
import { redirect } from 'next/navigation';
import ExpensesClient, { type ExpenseRow } from '@/components/ExpensesClient';
import ErrorState from '@/components/ErrorState';
import { getI18n } from '@/lib/i18n/server';

export const revalidate = 0; // Disable caching

const PAGE_SIZE = 10;

interface ExpensesPageProps {
  searchParams: Promise<{
    search?: string;
    category?: string;
    dateRange?: 'today' | 'yesterday' | 'week' | 'month' | 'custom';
    startDate?: string;
    endDate?: string;
    sortBy?: 'latest' | 'highest';
    page?: string;
  }>;
}

type Params = Awaited<ExpensesPageProps['searchParams']>;

/** Inclusive date bounds for the selected range (undefined = open-ended). */
function dateBounds(p: Params): { start?: Date; end?: Date } {
  const now = new Date();
  if (p.dateRange === 'today') {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const end = new Date();
    end.setHours(23, 59, 59, 999);
    return { start, end };
  }
  if (p.dateRange === 'yesterday') {
    const start = new Date();
    start.setDate(now.getDate() - 1);
    start.setHours(0, 0, 0, 0);
    const end = new Date();
    end.setDate(now.getDate() - 1);
    end.setHours(23, 59, 59, 999);
    return { start, end };
  }
  if (p.dateRange === 'week') {
    const start = new Date();
    start.setDate(now.getDate() - 7);
    start.setHours(0, 0, 0, 0);
    return { start };
  }
  if (p.dateRange === 'month') {
    return { start: new Date(now.getFullYear(), now.getMonth(), 1) };
  }
  if (p.dateRange === 'custom' && p.startDate) {
    const start = new Date(p.startDate);
    start.setHours(0, 0, 0, 0);
    const end = p.endDate ? new Date(p.endDate) : new Date();
    end.setHours(23, 59, 59, 999);
    return { start, end };
  }
  return {};
}

/** Money coming into the wallet. */
const isInflow = (r: ExpenseRow) =>
  r.kind === 'expense' ? r.category === 'Income' : r.kind === 'borrowed' || r.kind === 'repaid';

export default async function ExpensesPage({ searchParams }: ExpensesPageProps) {
  const sessionUser = await getSession();

  // Guard: if user is not authenticated or not approved
  if (!sessionUser || sessionUser.status !== 'APPROVED') {
    redirect('/login');
  }

  const params = await searchParams;
  const { m } = await getI18n();

  let data: {
    rows: ExpenseRow[];
    allExpensesForCSV: Array<{
      title: string;
      amount: number;
      category: string;
      note: string | null;
      expenseDate: Date;
      splits: Array<{ title: string; amount: number; date: Date | null }>;
    }>;
    pagination: { page: number; totalPages: number; total: number; limit: number };
  } | null = null;

  try {
    // Everything that moved the available balance: the running balance needs
    // the full history, whatever filter is applied to the list.
    const [balance, expenses, moneyRecords] = await Promise.all([
      db.balance.findUnique({ where: { userId: sessionUser.id }, select: { totalBalance: true } }),
      db.expense.findMany({
        where: { userId: sessionUser.id },
        include: {
          splits: {
            select: { id: true, title: true, amount: true, date: true },
            orderBy: { position: 'asc' },
          },
        },
      }),
      db.moneyRecord.findMany({
        where: { userId: sessionUser.id },
        include: {
          payments: { select: { id: true, amount: true, paymentDate: true, note: true, createdAt: true } },
        },
      }),
    ]);

    type Entry = { row: ExpenseRow; createdAt: Date };
    const entries: Entry[] = [
      ...expenses.map((e) => ({
        createdAt: e.createdAt,
        row: {
          kind: 'expense' as const,
          id: e.id,
          title: e.title,
          amount: e.amount,
          category: e.category,
          note: e.note,
          expenseDate: e.expenseDate,
          splits: e.splits,
          balanceAfter: 0,
        },
      })),
      ...moneyRecords.flatMap((r) => {
        const isLent = r.type === 'LENT';
        const record: Entry = {
          createdAt: r.createdAt,
          row: {
            kind: isLent ? 'lent' : 'borrowed',
            id: `rec_${r.id}`,
            title: isLent ? m.history.lentTo(r.personName) : m.history.borrowedFrom(r.personName),
            amount: r.amount,
            note: r.note,
            expenseDate: r.date,
            person: r.personName,
            balanceAfter: 0,
          },
        };
        const payments: Entry[] = r.payments.map((p) => ({
          createdAt: p.createdAt,
          row: {
            kind: isLent ? 'repaid' : 'paidback',
            id: `pay_${p.id}`,
            title: isLent ? m.history.repaymentFrom(r.personName) : m.history.paidBackTo(r.personName),
            amount: p.amount,
            note: p.note,
            expenseDate: p.paymentDate,
            person: r.personName,
            balanceAfter: 0,
          },
        }));
        return [record, ...payments];
      }),
    ];

    // Running balance, oldest first (same order as the transaction history page)
    entries.sort(
      (a, b) =>
        a.row.expenseDate.getTime() - b.row.expenseDate.getTime() ||
        a.createdAt.getTime() - b.createdAt.getTime(),
    );
    let running = balance?.totalBalance ?? 0;
    for (const { row } of entries) {
      running += isInflow(row) ? row.amount : -row.amount;
      row.balanceAfter = Math.round(running * 100) / 100;
    }

    // Filters
    const search = params.search?.trim().toLowerCase();
    const category = params.category && params.category !== 'All' ? params.category : null;
    const { start, end } = dateBounds(params);

    const filtered = entries.filter(({ row }) => {
      if (category === 'LendBorrow') {
        if (row.kind === 'expense') return false;
      } else if (category) {
        if (row.kind !== 'expense' || row.category !== category) return false;
      }
      if (start && row.expenseDate < start) return false;
      if (end && row.expenseDate > end) return false;
      if (search) {
        const hay =
          row.kind === 'expense'
            ? [row.title, ...row.splits.map((s) => s.title)]
            : [row.title, row.person, row.note ?? ''];
        if (!hay.some((t) => t.toLowerCase().includes(search))) return false;
      }
      return true;
    });

    // Sort: newest first (default) or highest amount
    if (params.sortBy === 'highest') {
      filtered.sort((a, b) => b.row.amount - a.row.amount);
    } else {
      filtered.reverse();
    }

    const total = filtered.length;
    const totalPages = Math.ceil(total / PAGE_SIZE);
    const page = Math.max(1, parseInt(params.page ?? '1', 10) || 1);
    const rows = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map((e) => e.row);

    // CSV export: the matching expenses/income (lend & borrow has its own page)
    const allExpensesForCSV = filtered.flatMap(({ row }) =>
      row.kind === 'expense'
        ? [{
            title: row.title,
            amount: row.amount,
            category: row.category,
            note: row.note,
            expenseDate: row.expenseDate,
            splits: row.splits.map((s) => ({
              title: s.title,
              amount: s.amount,
              date: s.date ? new Date(s.date) : null,
            })),
          }]
        : [],
    );

    data = {
      rows,
      allExpensesForCSV,
      pagination: { page, totalPages, total, limit: PAGE_SIZE },
    };
  } catch (error) {
    console.error('Expenses server page error:', error);
  }

  if (!data) {
    return (
      <ErrorState
        title={m.errorState.dbTitle(m.expenses.loadError)}
        message={m.errorState.dbMessage}
      />
    );
  }

  return (
    <ExpensesClient
      rows={data.rows}
      allExpensesForCSV={data.allExpensesForCSV}
      userName={sessionUser.name}
      pagination={data.pagination}
    />
  );
}
