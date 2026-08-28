/* ==========================================================================
 * reports.js — the reporting suite.
 *
 * Every report is a small definition object: which filters it accepts and a
 * build(filters) function returning summary figures, table columns, rows and
 * charts. A single generic runner then provides filtering, searching,
 * sorting, paging, CSV/JSON export and A4 printing for all of them, so a new
 * report is a few dozen lines rather than a new screen.
 *
 * All figures come from the same stored records used everywhere else in the
 * application — nothing here keeps its own copy of the data.
 * ========================================================================== */
(function (global) {
  'use strict';

  var GOMS = global.GOMS;
  var U = GOMS.Utils, DB = GOMS.DB, M = U.Money, D = U.Dates;
  var Finance = GOMS.Finance;

  var REPORTS = {};

  function money(minor) { return M.format(minor); }
  function col(label, get, opts) {
    return Object.assign({ label: label, get: get }, opts || {});
  }

  /* ======================================================================
   * FINANCIAL REPORTS
   * ==================================================================== */

  REPORTS.income = {
    title: 'Income report', group: 'Financial',
    description: 'All income received, with totals by source and category.',
    filters: ['date', 'account', 'category', 'department'],
    build: function (f) {
      var rows = U.sortBy(Finance.query({
        type: 'income', from: f.from, to: f.to, accountId: f.accountId,
        category: f.category, department: f.department
      }), 'date', 'desc');
      var total = M.sum(rows, function (t) { return t.amountMinor; });
      var byCategory = Finance.categoryTotals('income', f);

      return {
        summary: [
          { label: 'Total income', value: money(total) },
          { label: 'Entries', value: String(rows.length) },
          { label: 'Categories', value: String(byCategory.length) },
          { label: 'Average entry', value: money(rows.length ? Math.round(total / rows.length) : 0) }
        ],
        columns: [
          col('Transaction ID', function (t) { return t.txnNumber; }),
          col('Date', function (t) { return D.format(t.date); }, { sortValue: function (t) { return t.date; } }),
          col('Source', function (t) { return t.source || ''; }),
          col('Description', function (t) { return t.description; }),
          col('Category', function (t) { return t.category; }),
          col('Account', function (t) { return DB.accountName(t.accountId); }),
          col('Amount', function (t) { return money(t.amountMinor); },
            { num: true, sortValue: function (t) { return M.safe(t.amountMinor); } })
        ],
        rows: rows,
        totals: ['', '', '', '', '', 'TOTAL', { num: money(total) }],
        charts: [
          { title: 'Income by category', spec: {
            type: 'doughnut', centreLabel: 'Total income',
            labels: byCategory.map(function (c) { return c.category; }),
            series: [{ name: 'Income', data: byCategory.map(function (c) { return c.amountMinor; }) }],
            format: money, height: 260
          } }
        ]
      };
    }
  };

  REPORTS.expense = {
    title: 'Expense report', group: 'Financial',
    description: 'All expenditure, with totals by category, department and vendor.',
    filters: ['date', 'account', 'category', 'department'],
    build: function (f) {
      var rows = U.sortBy(Finance.query({
        type: 'expense', from: f.from, to: f.to, accountId: f.accountId,
        category: f.category, department: f.department
      }), 'date', 'desc');
      var total = M.sum(rows, function (t) { return t.amountMinor; });
      var byCategory = Finance.categoryTotals('expense', f);

      return {
        summary: [
          { label: 'Total expenditure', value: money(total) },
          { label: 'Entries', value: String(rows.length) },
          { label: 'Categories', value: String(byCategory.length) },
          { label: 'Largest category', value: byCategory.length ? byCategory[0].category : '—' }
        ],
        columns: [
          col('Transaction ID', function (t) { return t.txnNumber; }),
          col('Date', function (t) { return D.format(t.date); }, { sortValue: function (t) { return t.date; } }),
          col('Payee', function (t) { return t.payeeName || DB.vendorName(t.vendorId) || ''; }),
          col('Description', function (t) { return t.description; }),
          col('Category', function (t) { return t.category; }),
          col('Department', function (t) { return t.department || ''; }),
          col('Account', function (t) { return DB.accountName(t.accountId); }),
          col('Amount', function (t) { return money(t.amountMinor); },
            { num: true, sortValue: function (t) { return M.safe(t.amountMinor); } })
        ],
        rows: rows,
        totals: ['', '', '', '', '', '', 'TOTAL', { num: money(total) }],
        charts: [
          { title: 'Expenditure by category', spec: {
            type: 'hbar',
            labels: byCategory.slice(0, 12).map(function (c) { return c.category; }),
            series: [{ name: 'Spent', data: byCategory.slice(0, 12).map(function (c) { return c.amountMinor; }) }],
            format: function (v) { return M.compact(v); }, legend: false, height: 160
          } }
        ]
      };
    }
  };

  REPORTS.category = {
    title: 'Expenditure by category', group: 'Financial',
    description: 'Totals per expense category with each category as a share of the whole.',
    filters: ['date', 'account', 'department'],
    build: function (f) {
      var list = Finance.categoryTotals('expense', f);
      var total = M.sum(list, function (c) { return c.amountMinor; });
      var rows = list.map(function (c) {
        return {
          category: c.category, amountMinor: c.amountMinor,
          share: M.percent(c.amountMinor, total),
          count: Finance.query({ type: 'expense', from: f.from, to: f.to, category: c.category,
            accountId: f.accountId, department: f.department }).length
        };
      });
      return {
        summary: [
          { label: 'Total expenditure', value: money(total) },
          { label: 'Categories used', value: String(rows.length) },
          { label: 'Largest category', value: rows.length ? rows[0].category : '—' },
          { label: 'Largest share', value: rows.length ? rows[0].share.toFixed(1) + '%' : '0%' }
        ],
        columns: [
          col('Category', function (r) { return r.category; }),
          col('Entries', function (r) { return String(r.count); }, { num: true, sortValue: function (r) { return r.count; } }),
          col('Amount', function (r) { return money(r.amountMinor); },
            { num: true, sortValue: function (r) { return r.amountMinor; } }),
          col('Share', function (r) { return r.share.toFixed(1) + '%'; },
            { num: true, sortValue: function (r) { return r.share; } })
        ],
        rows: rows,
        totals: ['TOTAL', { num: String(rows.reduce(function (n, r) { return n + r.count; }, 0)) },
          { num: money(total) }, { num: '100.0%' }],
        charts: [
          { title: 'Share of expenditure', spec: {
            type: 'doughnut', centreLabel: 'Total spent',
            labels: rows.map(function (r) { return r.category; }),
            series: [{ name: 'Spent', data: rows.map(function (r) { return r.amountMinor; }) }],
            format: money, height: 280
          } }
        ]
      };
    }
  };

  REPORTS.cashflow = {
    title: 'Cash flow report', group: 'Financial',
    description: 'Month-by-month inflows, outflows and the resulting movement.',
    filters: ['date', 'account'],
    build: function (f) {
      var from = f.from || DB.financialYear().start;
      var to = f.to || DB.financialYear().end;
      var series = Finance.monthlySeries(from, to, { accountId: f.accountId });
      var opening = f.accountId
        ? Finance.accountBalanceAsOf(f.accountId, D.addDays(from, -1))
        : DB.all('accounts').reduce(function (s, a) {
            return s + Finance.accountBalanceAsOf(a.id, D.addDays(from, -1));
          }, 0);

      var running = opening;
      var rows = series.months.map(function (m, i) {
        var inflow = series.income[i], outflow = series.expense[i];
        var net = inflow - outflow;
        var start = running;
        running += net;
        return {
          month: m, label: series.labels[i], openingMinor: start,
          inflowMinor: inflow, outflowMinor: outflow, netMinor: net, closingMinor: running
        };
      });
      var totalIn = M.sum(rows, function (r) { return r.inflowMinor; });
      var totalOut = M.sum(rows, function (r) { return r.outflowMinor; });

      return {
        summary: [
          { label: 'Opening balance', value: money(opening) },
          { label: 'Total inflows', value: money(totalIn) },
          { label: 'Total outflows', value: money(totalOut) },
          { label: 'Closing balance', value: money(running) }
        ],
        columns: [
          col('Month', function (r) { return r.label; }, { sortValue: function (r) { return r.month; } }),
          col('Opening', function (r) { return money(r.openingMinor); }, { num: true, sortValue: function (r) { return r.openingMinor; } }),
          col('Inflows', function (r) { return money(r.inflowMinor); }, { num: true, sortValue: function (r) { return r.inflowMinor; } }),
          col('Outflows', function (r) { return money(r.outflowMinor); }, { num: true, sortValue: function (r) { return r.outflowMinor; } }),
          col('Net movement', function (r) { return money(r.netMinor); }, { num: true, sortValue: function (r) { return r.netMinor; } }),
          col('Closing', function (r) { return money(r.closingMinor); }, { num: true, sortValue: function (r) { return r.closingMinor; } })
        ],
        rows: rows,
        defaultSort: { key: 'c0', dir: 'asc' },
        totals: ['TOTAL', { num: money(opening) }, { num: money(totalIn) },
          { num: money(totalOut) }, { num: money(totalIn - totalOut) }, { num: money(running) }],
        charts: [
          { title: 'Inflows and outflows by month', spec: {
            type: 'bar', labels: series.labels,
            series: [
              { name: 'Inflows', data: series.income, color: '#2f7d6a' },
              { name: 'Outflows', data: series.expense, color: '#8c3b2e' }
            ],
            format: money, axisFormat: function (v) { return M.compact(v); }, height: 260
          } },
          { title: 'Closing balance trend', spec: {
            type: 'line', labels: rows.map(function (r) { return r.label; }),
            series: [{ name: 'Closing balance', data: rows.map(function (r) { return r.closingMinor; }), color: '#1b3a5c' }],
            area: true, format: money, axisFormat: function (v) { return M.compact(v); }, height: 220
          } }
        ]
      };
    }
  };

  REPORTS.monthly = {
    title: 'Monthly financial report', group: 'Financial',
    description: 'Income, expenditure and net position for each month in the period.',
    filters: ['date', 'account', 'department'],
    build: function (f) {
      var from = f.from || DB.financialYear().start;
      var to = f.to || DB.financialYear().end;
      var series = Finance.monthlySeries(from, to, { accountId: f.accountId, department: f.department });
      var rows = series.months.map(function (m, i) {
        return {
          month: m, label: series.labels[i],
          incomeMinor: series.income[i], expenseMinor: series.expense[i],
          netMinor: series.income[i] - series.expense[i]
        };
      });
      var ti = M.sum(rows, function (r) { return r.incomeMinor; });
      var te = M.sum(rows, function (r) { return r.expenseMinor; });

      return {
        summary: [
          { label: 'Total income', value: money(ti) },
          { label: 'Total expenditure', value: money(te) },
          { label: 'Net position', value: money(ti - te) },
          { label: 'Months covered', value: String(rows.length) }
        ],
        columns: [
          col('Month', function (r) { return r.label; }, { sortValue: function (r) { return r.month; } }),
          col('Income', function (r) { return money(r.incomeMinor); }, { num: true, sortValue: function (r) { return r.incomeMinor; } }),
          col('Expenditure', function (r) { return money(r.expenseMinor); }, { num: true, sortValue: function (r) { return r.expenseMinor; } }),
          col('Net', function (r) { return money(r.netMinor); }, { num: true, sortValue: function (r) { return r.netMinor; } })
        ],
        rows: rows,
        totals: ['TOTAL', { num: money(ti) }, { num: money(te) }, { num: money(ti - te) }],
        charts: [
          { title: 'Income against expenditure', spec: {
            type: 'bar', labels: series.labels,
            series: [
              { name: 'Income', data: series.income, color: '#2f7d6a' },
              { name: 'Expenditure', data: series.expense, color: '#8c3b2e' }
            ],
            format: money, axisFormat: function (v) { return M.compact(v); }, height: 260
          } }
        ]
      };
    }
  };

  REPORTS.annual = {
    title: 'Annual financial report', group: 'Financial',
    description: 'Full-year summary: accounts, income and expenditure by category, and budget performance.',
    filters: ['date'],
    build: function (f) {
      var fy = DB.financialYear();
      var from = f.from || fy.start, to = f.to || fy.end;
      var income = Finance.totalIncome({ from: from, to: to });
      var expense = Finance.totalExpense({ from: from, to: to });
      var incomeCats = Finance.categoryTotals('income', { from: from, to: to });
      var expenseCats = Finance.categoryTotals('expense', { from: from, to: to });

      var rows = [].concat(
        incomeCats.map(function (c) { return { kind: 'Income', category: c.category, amountMinor: c.amountMinor }; }),
        expenseCats.map(function (c) { return { kind: 'Expenditure', category: c.category, amountMinor: c.amountMinor }; })
      );

      var series = Finance.monthlySeries(from, to);
      return {
        summary: [
          { label: 'Total income', value: money(income) },
          { label: 'Total expenditure', value: money(expense) },
          { label: 'Net position', value: money(income - expense) },
          { label: 'Closing balance (all accounts)', value: money(Finance.totalBalance()) }
        ],
        columns: [
          col('Type', function (r) { return r.kind; }),
          col('Category', function (r) { return r.category; }),
          col('Amount', function (r) { return money(r.amountMinor); },
            { num: true, sortValue: function (r) { return r.amountMinor; } })
        ],
        rows: rows,
        totals: ['', 'NET POSITION', { num: money(income - expense) }],
        charts: [
          { title: 'Monthly income and expenditure', spec: {
            type: 'line', labels: series.labels,
            series: [
              { name: 'Income', data: series.income, color: '#2f7d6a' },
              { name: 'Expenditure', data: series.expense, color: '#8c3b2e' }
            ],
            format: money, axisFormat: function (v) { return M.compact(v); }, height: 250
          } },
          { title: 'Expenditure by category', spec: {
            type: 'doughnut', centreLabel: 'Expenditure',
            labels: expenseCats.map(function (c) { return c.category; }),
            series: [{ name: 'Spent', data: expenseCats.map(function (c) { return c.amountMinor; }) }],
            format: money, height: 260
          } }
        ]
      };
    }
  };

  REPORTS.transactions = {
    title: 'Transaction history', group: 'Financial',
    description: 'Every transaction, including voided entries, for audit purposes.',
    filters: ['date', 'account', 'category', 'department'],
    build: function (f) {
      var rows = U.sortBy(DB.filter('transactions', function (t) {
        if (f.accountId && t.accountId !== f.accountId) return false;
        if (f.category && t.category !== f.category) return false;
        if (f.department && t.department !== f.department) return false;
        return D.inRange(t.date, f.from, f.to);
      }), 'date', 'desc');

      var posted = rows.filter(function (t) { return t.status !== 'void'; });
      var income = M.sum(posted.filter(function (t) { return t.type === 'income'; }), function (t) { return t.amountMinor; });
      var expense = M.sum(posted.filter(function (t) { return t.type === 'expense'; }), function (t) { return t.amountMinor; });

      return {
        summary: [
          { label: 'Transactions', value: String(rows.length) },
          { label: 'Posted income', value: money(income) },
          { label: 'Posted expenditure', value: money(expense) },
          { label: 'Voided entries', value: String(rows.length - posted.length) }
        ],
        columns: [
          col('Transaction ID', function (t) { return t.txnNumber; }),
          col('Date', function (t) { return D.format(t.date); }, { sortValue: function (t) { return t.date; } }),
          col('Type', function (t) { return t.type === 'income' ? 'Income' : 'Expense'; }),
          col('Description', function (t) { return t.description; }),
          col('Category', function (t) { return t.category; }),
          col('Account', function (t) { return DB.accountName(t.accountId); }),
          col('Entered by', function (t) { return t.enteredBy || ''; }),
          col('Status', function (t) { return t.status === 'void' ? 'VOID' : 'Posted'; }),
          col('Amount', function (t) { return money(t.amountMinor); },
            { num: true, sortValue: function (t) { return M.safe(t.amountMinor); } })
        ],
        rows: rows,
        totals: ['', '', '', '', '', '', '', 'NET (posted)', { num: money(income - expense) }]
      };
    }
  };

  REPORTS.payments = {
    title: 'Payment report', group: 'Financial',
    description: 'Payment requests by status, with amounts outstanding and paid.',
    filters: ['date', 'department'],
    build: function (f) {
      var rows = U.sortBy(DB.filter('payments', function (p) {
        if (f.department && p.department !== f.department) return false;
        return D.inRange(p.date, f.from, f.to);
      }), 'date', 'desc');

      var paid = rows.filter(function (p) { return p.status === 'Paid'; });
      var open = rows.filter(function (p) { return ['Draft', 'Submitted', 'Under Review', 'Approved'].indexOf(p.status) !== -1; });
      var byStatus = {};
      rows.forEach(function (p) { byStatus[p.status] = (byStatus[p.status] || 0) + M.safe(p.amountMinor); });

      return {
        summary: [
          { label: 'Requests', value: String(rows.length) },
          { label: 'Total requested', value: money(M.sum(rows, function (p) { return p.amountMinor; })) },
          { label: 'Paid', value: money(M.sum(paid, function (p) { return p.amountMinor; })) },
          { label: 'Outstanding', value: money(M.sum(open, function (p) { return p.amountMinor; })) }
        ],
        columns: [
          col('Request No.', function (p) { return p.paymentNumber; }),
          col('Date', function (p) { return D.format(p.date); }, { sortValue: function (p) { return p.date; } }),
          col('Payee', function (p) { return p.payeeName; }),
          col('Description', function (p) { return p.description; }),
          col('Department', function (p) { return p.department; }),
          col('Category', function (p) { return p.budgetCategory; }),
          col('Status', function (p) { return p.status; }),
          col('Amount', function (p) { return money(p.amountMinor); },
            { num: true, sortValue: function (p) { return M.safe(p.amountMinor); } })
        ],
        rows: rows,
        totals: ['', '', '', '', '', '', 'TOTAL', { num: money(M.sum(rows, function (p) { return p.amountMinor; })) }],
        charts: [
          { title: 'Payment value by status', spec: {
            type: 'bar', labels: Object.keys(byStatus),
            series: [{ name: 'Value', data: Object.keys(byStatus).map(function (k) { return byStatus[k]; }) }],
            format: money, axisFormat: function (v) { return M.compact(v); }, legend: false, height: 220
          } }
        ]
      };
    }
  };

  REPORTS.budget = {
    title: 'Budget report', group: 'Financial',
    description: 'Allocation against actual spend for every budget line.',
    filters: ['department'],
    build: function (f) {
      var budgets = DB.all('budgets').filter(function (b) {
        return !f.department || b.department === f.department || b.department === 'All departments';
      });
      var rows = budgets.map(function (b) {
        var s = Finance.budgetStatus(b);
        return {
          category: b.category, department: b.department, financialYear: b.financialYear,
          allocatedMinor: s.allocatedMinor, spentMinor: s.spentMinor,
          remainingMinor: s.remainingMinor, percent: s.percent, level: s.label
        };
      });
      var totals = Finance.budgetTotals(budgets);

      return {
        summary: [
          { label: 'Allocated', value: money(totals.allocatedMinor) },
          { label: 'Spent', value: money(totals.spentMinor) },
          { label: 'Remaining', value: money(totals.remainingMinor) },
          { label: 'Utilisation', value: M.percent(totals.spentMinor, totals.allocatedMinor).toFixed(1) + '%' }
        ],
        columns: [
          col('Category', function (r) { return r.category; }),
          col('Department', function (r) { return r.department; }),
          col('Year', function (r) { return r.financialYear; }),
          col('Allocated', function (r) { return money(r.allocatedMinor); }, { num: true, sortValue: function (r) { return r.allocatedMinor; } }),
          col('Spent', function (r) { return money(r.spentMinor); }, { num: true, sortValue: function (r) { return r.spentMinor; } }),
          col('Remaining', function (r) { return money(r.remainingMinor); }, { num: true, sortValue: function (r) { return r.remainingMinor; } }),
          col('Used', function (r) { return r.percent.toFixed(1) + '%'; }, { num: true, sortValue: function (r) { return r.percent; } }),
          col('Level', function (r) { return r.level; })
        ],
        rows: rows,
        totals: ['TOTAL', '', '', { num: money(totals.allocatedMinor) }, { num: money(totals.spentMinor) },
          { num: money(totals.remainingMinor) },
          { num: M.percent(totals.spentMinor, totals.allocatedMinor).toFixed(1) + '%' }, ''],
        charts: [
          { title: 'Allocation against spend', spec: {
            type: 'bar', labels: rows.map(function (r) { return r.category; }),
            series: [
              { name: 'Allocated', data: rows.map(function (r) { return r.allocatedMinor; }), color: '#4a6fa5' },
              { name: 'Spent', data: rows.map(function (r) { return r.spentMinor; }), color: '#8c3b2e' }
            ],
            format: money, axisFormat: function (v) { return M.compact(v); }, height: 260
          } }
        ]
      };
    }
  };

  REPORTS.accounts = {
    title: 'Account balances', group: 'Financial',
    description: 'Opening balance, movements and current balance for every account.',
    filters: [],
    build: function () {
      var rows = U.sortBy(DB.all('accounts'), 'name').map(function (a) {
        var txns = Finance.byAccount(a.id);
        return {
          name: a.name, number: a.number || '', type: a.type || '', status: a.status,
          openingMinor: M.safe(a.openingBalanceMinor),
          incomeMinor: M.sum(txns.filter(function (t) { return t.type === 'income'; }), function (t) { return t.amountMinor; }),
          expenseMinor: M.sum(txns.filter(function (t) { return t.type === 'expense'; }), function (t) { return t.amountMinor; }),
          balanceMinor: Finance.accountBalance(a.id),
          count: txns.length
        };
      });
      return {
        summary: [
          { label: 'Accounts', value: String(rows.length) },
          { label: 'Total opening', value: money(M.sum(rows, function (r) { return r.openingMinor; })) },
          { label: 'Total current balance', value: money(M.sum(rows, function (r) { return r.balanceMinor; })) },
          { label: 'Transactions', value: String(rows.reduce(function (n, r) { return n + r.count; }, 0)) }
        ],
        columns: [
          col('Account', function (r) { return r.name; }),
          col('Number', function (r) { return r.number; }),
          col('Type', function (r) { return r.type; }),
          col('Opening', function (r) { return money(r.openingMinor); }, { num: true, sortValue: function (r) { return r.openingMinor; } }),
          col('Income', function (r) { return money(r.incomeMinor); }, { num: true, sortValue: function (r) { return r.incomeMinor; } }),
          col('Expenditure', function (r) { return money(r.expenseMinor); }, { num: true, sortValue: function (r) { return r.expenseMinor; } }),
          col('Balance', function (r) { return money(r.balanceMinor); }, { num: true, sortValue: function (r) { return r.balanceMinor; } }),
          col('Status', function (r) { return U.titleCase(r.status); })
        ],
        rows: rows,
        totals: ['TOTAL', '', '', { num: money(M.sum(rows, function (r) { return r.openingMinor; })) },
          { num: money(M.sum(rows, function (r) { return r.incomeMinor; })) },
          { num: money(M.sum(rows, function (r) { return r.expenseMinor; })) },
          { num: money(M.sum(rows, function (r) { return r.balanceMinor; })) }, ''],
        charts: [
          { title: 'Balance by account', spec: {
            type: 'hbar', labels: rows.map(function (r) { return r.name; }),
            series: [{ name: 'Balance', data: rows.map(function (r) { return r.balanceMinor; }) }],
            format: money, legend: false, height: 160
          } }
        ]
      };
    }
  };

  /* ======================================================================
   * ADMINISTRATIVE REPORTS
   * ==================================================================== */

  REPORTS.memoRegister = {
    title: 'Memo register', group: 'Administrative',
    description: 'All memos with sender, recipient, priority and status.',
    filters: ['date', 'department'],
    build: function (f) {
      var rows = U.sortBy(DB.filter('memos', function (m) {
        if (f.department && m.department !== f.department) return false;
        return D.inRange(m.date, f.from, f.to);
      }), 'date', 'desc');
      return {
        summary: [
          { label: 'Memos', value: String(rows.length) },
          { label: 'Approved', value: String(rows.filter(function (m) { return m.status === 'Approved'; }).length) },
          { label: 'Pending', value: String(rows.filter(function (m) { return ['Draft', 'Submitted', 'Reviewed'].indexOf(m.status) !== -1; }).length) },
          { label: 'Urgent', value: String(rows.filter(function (m) { return /Urgent/.test(m.priority || ''); }).length) }
        ],
        columns: [
          col('Memo No.', function (m) { return m.memoNumber; }),
          col('Date', function (m) { return D.format(m.date); }, { sortValue: function (m) { return m.date; } }),
          col('Subject', function (m) { return m.subject; }),
          col('From', function (m) { return m.from; }),
          col('To', function (m) { return m.to; }),
          col('Department', function (m) { return m.department; }),
          col('Priority', function (m) { return m.priority; }),
          col('Status', function (m) { return m.status; })
        ],
        rows: rows
      };
    }
  };

  REPORTS.incomingRegister = {
    title: 'Incoming correspondence register', group: 'Administrative',
    description: 'Documents received, their assignment and status.',
    filters: ['date', 'department'],
    build: function (f) {
      var rows = U.sortBy(DB.filter('incoming', function (r) {
        if (f.department && r.department !== f.department) return false;
        return D.inRange(r.dateReceived, f.from, f.to);
      }), 'dateReceived', 'desc');
      return {
        summary: [
          { label: 'Documents received', value: String(rows.length) },
          { label: 'Open', value: String(rows.filter(function (r) { return r.status !== 'Closed'; }).length) },
          { label: 'Closed', value: String(rows.filter(function (r) { return r.status === 'Closed'; }).length) },
          { label: 'Urgent', value: String(rows.filter(function (r) { return /Urgent/.test(r.priority || ''); }).length) }
        ],
        columns: [
          col('Reg. No.', function (r) { return r.regNumber; }),
          col('Received', function (r) { return D.format(r.dateReceived); }, { sortValue: function (r) { return r.dateReceived; } }),
          col('Sender', function (r) { return r.sender; }),
          col('Subject', function (r) { return r.subject; }),
          col('Type', function (r) { return r.docType; }),
          col('Department', function (r) { return r.department; }),
          col('Officer', function (r) { return r.officer || ''; }),
          col('Status', function (r) { return r.status; })
        ],
        rows: rows
      };
    }
  };

  REPORTS.outgoingRegister = {
    title: 'Outgoing correspondence register', group: 'Administrative',
    description: 'Documents dispatched, their delivery method and status.',
    filters: ['date', 'department'],
    build: function (f) {
      var rows = U.sortBy(DB.filter('outgoing', function (r) {
        if (f.department && r.department !== f.department) return false;
        return D.inRange(r.date, f.from, f.to);
      }), 'date', 'desc');
      return {
        summary: [
          { label: 'Documents dispatched', value: String(rows.length) },
          { label: 'Delivered', value: String(rows.filter(function (r) { return r.status === 'Delivered'; }).length) },
          { label: 'Awaiting dispatch', value: String(rows.filter(function (r) { return r.status === 'Draft' || r.status === 'Approved'; }).length) },
          { label: 'Organisations', value: String(U.unique(rows.map(function (r) { return r.organisation; })).length) }
        ],
        columns: [
          col('Dispatch No.', function (r) { return r.dispatchNumber; }),
          col('Date', function (r) { return D.format(r.date); }, { sortValue: function (r) { return r.date; } }),
          col('Recipient', function (r) { return r.recipient; }),
          col('Organisation', function (r) { return r.organisation || ''; }),
          col('Subject', function (r) { return r.subject; }),
          col('Department', function (r) { return r.department; }),
          col('Delivery', function (r) { return r.deliveryMethod; }),
          col('Status', function (r) { return r.status; })
        ],
        rows: rows
      };
    }
  };

  REPORTS.staffList = {
    title: 'Staff list', group: 'Administrative',
    description: 'Officers by department with contact details and status.',
    filters: ['department'],
    build: function (f) {
      var rows = U.sortBy(DB.filter('staff', function (s) {
        return !f.department || s.department === f.department;
      }), 'fullName');
      return {
        summary: [
          { label: 'Officers', value: String(rows.length) },
          { label: 'Active', value: String(rows.filter(function (s) { return s.status === 'Active'; }).length) },
          { label: 'On leave', value: String(rows.filter(function (s) { return s.status === 'On Leave'; }).length) },
          { label: 'Departments', value: String(U.unique(rows.map(function (s) { return s.department; })).length) }
        ],
        columns: [
          col('Staff ID', function (s) { return s.staffId; }),
          col('Name', function (s) { return s.fullName; }),
          col('Position', function (s) { return s.position; }),
          col('Department', function (s) { return s.department; }),
          col('Telephone', function (s) { return s.phone || ''; }),
          col('Email', function (s) { return s.email || ''; }),
          col('Start date', function (s) { return D.format(s.startDate); }, { sortValue: function (s) { return s.startDate; } }),
          col('Status', function (s) { return s.status; })
        ],
        rows: rows
      };
    }
  };

  REPORTS.assetRegister = {
    title: 'Asset register', group: 'Administrative',
    description: 'Fixed assets with cost, current value, custodian and condition.',
    filters: [],
    build: function () {
      var rows = U.sortBy(DB.all('assets'), 'name');
      return {
        summary: [
          { label: 'Assets', value: String(rows.length) },
          { label: 'Purchase value', value: money(M.sum(rows, function (a) { return a.purchaseCostMinor; })) },
          { label: 'Current value', value: money(M.sum(rows, function (a) { return a.currentValueMinor; })) },
          { label: 'Active', value: String(rows.filter(function (a) { return a.status === 'Active'; }).length) }
        ],
        columns: [
          col('Asset ID', function (a) { return a.assetId; }),
          col('Asset', function (a) { return a.name; }),
          col('Category', function (a) { return a.category; }),
          col('Serial No.', function (a) { return a.serialNumber || ''; }),
          col('Location', function (a) { return a.location || ''; }),
          col('Assigned to', function (a) { return DB.staffName(a.assignedStaffId) || ''; }),
          col('Cost', function (a) { return money(a.purchaseCostMinor); }, { num: true, sortValue: function (a) { return M.safe(a.purchaseCostMinor); } }),
          col('Value', function (a) { return money(a.currentValueMinor); }, { num: true, sortValue: function (a) { return M.safe(a.currentValueMinor); } }),
          col('Condition', function (a) { return a.condition; }),
          col('Status', function (a) { return a.status; })
        ],
        rows: rows,
        totals: ['', '', '', '', '', 'TOTAL',
          { num: money(M.sum(rows, function (a) { return a.purchaseCostMinor; })) },
          { num: money(M.sum(rows, function (a) { return a.currentValueMinor; })) }, '', '']
      };
    }
  };

  REPORTS.inventoryReport = {
    title: 'Inventory report', group: 'Administrative',
    description: 'Stock on hand, minimum levels and valuation.',
    filters: [],
    build: function () {
      var rows = U.sortBy(DB.all('inventory'), 'name');
      var value = GOMS.Inventory.valuation();
      return {
        summary: [
          { label: 'Items', value: String(rows.length) },
          { label: 'Total value', value: money(value) },
          { label: 'Low or out of stock', value: String(rows.filter(function (i) { return GOMS.Inventory.level(i).tone !== 'ok'; }).length) },
          { label: 'Movements', value: String(DB.all('stockMoves').length) }
        ],
        columns: [
          col('Code', function (i) { return i.itemCode; }),
          col('Item', function (i) { return i.name; }),
          col('Category', function (i) { return i.category; }),
          col('Quantity', function (i) { return String(GOMS.Inventory.quantity(i.id)); },
            { num: true, sortValue: function (i) { return GOMS.Inventory.quantity(i.id); } }),
          col('Unit', function (i) { return i.unit; }),
          col('Minimum', function (i) { return String(i.minimumStock); }, { num: true }),
          col('Unit cost', function (i) { return money(i.unitCostMinor); }, { num: true, sortValue: function (i) { return M.safe(i.unitCostMinor); } }),
          col('Value', function (i) { return money(GOMS.Inventory.value(i)); },
            { num: true, sortValue: function (i) { return GOMS.Inventory.value(i); } }),
          col('Level', function (i) { return GOMS.Inventory.level(i).label; })
        ],
        rows: rows,
        totals: ['', '', '', '', '', '', 'TOTAL', { num: money(value) }, '']
      };
    }
  };

  REPORTS.auditReport = {
    title: 'Audit report', group: 'Administrative',
    description: 'System actions recorded in the audit log for the selected period.',
    filters: ['date'],
    build: function (f) {
      var rows = U.sortBy(DB.filter('audit', function (a) {
        return D.inRange(D.dateOnly(a.at), f.from, f.to);
      }), 'at', 'desc');
      var byUser = U.groupBy(rows, 'userName');
      return {
        summary: [
          { label: 'Entries', value: String(rows.length) },
          { label: 'Users', value: String(Object.keys(byUser).length) },
          { label: 'Deletions', value: String(rows.filter(function (a) { return /delete/.test(a.action); }).length) },
          { label: 'Sign-ins', value: String(rows.filter(function (a) { return a.action === 'login'; }).length) }
        ],
        columns: [
          col('Date and time', function (a) { return D.formatDateTime(a.at); }, { sortValue: function (a) { return a.at; } }),
          col('User', function (a) { return a.userName; }),
          col('Role', function (a) { return a.userRole || ''; }),
          col('Action', function (a) { return a.action; }),
          col('Module', function (a) { return a.module; }),
          col('Description', function (a) { return a.description; })
        ],
        rows: rows
      };
    }
  };

  /* ======================================================================
   * GENERIC REPORT RUNNER
   * ==================================================================== */

  var filterState = {
    from: '', to: '', accountId: '', category: '', department: '', search: ''
  };

  function ensureDefaultDates() {
    var fy = DB.financialYear();
    if (!filterState.from) filterState.from = fy.start;
    if (!filterState.to) filterState.to = D.today() > fy.end ? fy.end : D.today();
  }

  function reportDocHTML(def, result) {
    var Doc = GOMS.Doc;
    var period = (filterState.from ? D.format(filterState.from) : 'Beginning') + ' to ' +
      (filterState.to ? D.format(filterState.to) : 'date');
    var scope = [];
    if (filterState.accountId) scope.push('Account: ' + DB.accountName(filterState.accountId));
    if (filterState.category) scope.push('Category: ' + filterState.category);
    if (filterState.department) scope.push('Department: ' + filterState.department);

    return Doc.render({
      title: def.title,
      subtitle: scope.join('  ·  '),
      refLeft: (def.filters.indexOf('date') !== -1 ? 'Period: ' + period : 'As at ' + D.format(D.today())),
      refRight: 'Printed: ' + D.format(D.today()),
      bodyHtml:
        Doc.summary(result.summary || []) +
        Doc.table({
          columns: result.columns.map(function (c) { return c.num ? { label: c.label, num: true } : c.label; }),
          rows: result.rows.map(function (row) {
            return result.columns.map(function (c) {
              var v = c.get(row);
              return c.num ? { num: v } : v;
            });
          }),
          totals: result.totals,
          emptyText: 'No records match the selected filters.'
        }),
      signatures: [
        { role: 'Prepared by', name: (GOMS.Auth.currentUser() || {}).fullName || '' },
        { role: 'Checked by', name: '' },
        { role: 'Approved by', name: '' }
      ],
      documentRef: 'RPT/' + def.title.replace(/[^A-Za-z]/g, '').slice(0, 8).toUpperCase() + '/' + D.today()
    });
  }

  function renderReport(host, key) {
    var UI = GOMS.UI;
    var def = REPORTS[key];
    if (!def) {
      host.appendChild(UI.empty({ icon: '📊', title: 'Unknown report',
        message: 'That report does not exist.', actionLabel: 'Back to reports',
        onAction: function () { GOMS.App.go('reports'); } }));
      return;
    }
    ensureDefaultDates();

    host.appendChild(UI.pageHeader({
      title: def.title,
      subtitle: def.description,
      actions: [UI.button('← All reports', function () { GOMS.App.go('reports'); })]
    }));

    var bar = U.el('div', { class: 'filter-bar' });
    var inputs = {};

    function addField(label, node, id) {
      node.id = id;
      bar.appendChild(U.el('div', { class: 'field' }, [U.el('label', { for: id, text: label }), node]));
    }

    if (def.filters.indexOf('date') !== -1) {
      inputs.from = U.el('input', { type: 'date', value: filterState.from });
      inputs.to = U.el('input', { type: 'date', value: filterState.to });
      addField('From', inputs.from, 'rf-from');
      addField('To', inputs.to, 'rf-to');
    }
    if (def.filters.indexOf('account') !== -1) {
      inputs.accountId = U.el('select');
      inputs.accountId.appendChild(U.el('option', { value: '', text: 'All accounts' }));
      DB.accountOptions(true).forEach(function (o) {
        inputs.accountId.appendChild(U.el('option', { value: o.value, text: o.label }));
      });
      inputs.accountId.value = filterState.accountId;
      addField('Account', inputs.accountId, 'rf-acc');
    }
    if (def.filters.indexOf('category') !== -1) {
      inputs.category = U.el('select');
      inputs.category.appendChild(U.el('option', { value: '', text: 'All categories' }));
      DB.categoryNames().forEach(function (c) {
        inputs.category.appendChild(U.el('option', { value: c, text: c }));
      });
      inputs.category.value = filterState.category;
      addField('Category', inputs.category, 'rf-cat');
    }
    if (def.filters.indexOf('department') !== -1) {
      inputs.department = U.el('select');
      inputs.department.appendChild(U.el('option', { value: '', text: 'All departments' }));
      DB.departments().forEach(function (d) {
        inputs.department.appendChild(U.el('option', { value: d, text: d }));
      });
      inputs.department.value = filterState.department;
      addField('Department', inputs.department, 'rf-dept');
    }

    var resultHost = U.el('div');

    function collect() {
      Object.keys(inputs).forEach(function (k) { filterState[k] = inputs[k].value; });
      if (filterState.from && filterState.to && filterState.from > filterState.to) {
        UI.error('The start date must not be after the end date.');
        return false;
      }
      return true;
    }

    if (Object.keys(inputs).length) {
      bar.appendChild(U.el('div', { class: 'filter-actions' }, [
        UI.button('Apply filters', function () { if (collect()) draw(); }, 'btn-primary'),
        UI.button('Reset', function () {
          var fy = DB.financialYear();
          filterState = { from: fy.start, to: D.today() > fy.end ? fy.end : D.today(),
            accountId: '', category: '', department: '', search: '' };
          GOMS.App.refresh();
        })
      ]));
      host.appendChild(bar);
    }
    host.appendChild(resultHost);

    function draw() {
      U.clear(resultHost);
      var result;
      try {
        result = def.build(filterState);
      } catch (err) {
        U.logError('report.build:' + key, err);
        resultHost.appendChild(U.el('p', { class: 'notice notice-danger',
          text: 'This report could not be generated: ' + err.message }));
        return;
      }

      if (result.summary && result.summary.length) {
        var kpis = U.el('div', { class: 'kpi-grid' });
        result.summary.forEach(function (s) {
          kpis.appendChild(UI.kpi({ label: s.label, value: s.value }));
        });
        resultHost.appendChild(kpis);
      }

      (result.charts || []).forEach(function (chart) {
        var chartHost = U.el('div');
        resultHost.appendChild(UI.panel(chart.title, chartHost));
        GOMS.Charts.render(chartHost, Object.assign({ title: chart.title }, chart.spec));
      });

      var columns = result.columns.map(function (c, i) {
        return {
          key: 'c' + i, label: c.label, align: c.num ? 'right' : undefined, sortable: true,
          value: c.get, csv: c.get,
          sortValue: c.sortValue || c.get
        };
      });

      resultHost.appendChild(UI.dataTable({
        id: 'report-' + key,
        module: 'reports',
        title: def.title,
        rows: result.rows,
        columns: columns,
        sort: result.defaultSort || null,
        searchFields: result.columns.map(function (c) { return c.get; }),
        searchPlaceholder: 'Search this report…',
        exportName: 'report-' + key,
        pageSize: 25,
        onPrint: function () { printReport(def, result); },
        toolbar: [UI.button('Print report', function () { printReport(def, result); }, 'btn-primary', { small: true })],
        footer: result.totals ? function () {
          return result.totals.map(function (t, i) {
            var isNum = t && typeof t === 'object';
            return { text: isNum ? t.num : t, align: (isNum || columns[i] && columns[i].align === 'right') ? 'right' : undefined };
          });
        } : null,
        empty: {
          icon: '📊', title: 'No data for this report',
          message: 'No records match the selected filters. Widen the date range or clear the filters.'
        }
      }));
    }

    function printReport(definition, result) {
      GOMS.UI.previewDocument({
        title: definition.title,
        subtitle: 'Report preview',
        html: reportDocHTML(definition, result),
        audit: { module: 'reports', id: key, text: 'Printed report: ' + definition.title }
      });
    }

    draw();
  }

  /* ======================================================================
   * REPORTS MODULE
   * ==================================================================== */

  GOMS.modules.reports = {
    title: 'Reports', icon: '📊', perm: 'reports:view',
    render: function (host, param) {
      var UI = GOMS.UI;
      if (param) return renderReport(host, param);

      host.appendChild(UI.pageHeader({
        title: 'Reports',
        subtitle: 'Financial and administrative reports. Every report can be filtered, searched, exported and printed on A4.'
      }));

      var groups = {};
      Object.keys(REPORTS).forEach(function (key) {
        var def = REPORTS[key];
        (groups[def.group] = groups[def.group] || []).push({ key: key, def: def });
      });

      Object.keys(groups).forEach(function (groupName) {
        var menu = U.el('div', { class: 'report-menu' });
        groups[groupName].forEach(function (entry) {
          menu.appendChild(U.el('button', {
            class: 'report-card', type: 'button',
            onclick: function () { GOMS.App.go('reports/' + entry.key); }
          }, [
            U.el('div', { class: 'rc-t', text: entry.def.title }),
            U.el('div', { class: 'rc-d', text: entry.def.description })
          ]));
        });
        host.appendChild(UI.panel(groupName + ' reports', menu));
      });

      var extra = U.el('div', { class: 'report-menu' });
      extra.appendChild(U.el('button', {
        class: 'report-card', type: 'button',
        onclick: function () { GOMS.App.go('statement'); }
      }, [
        U.el('div', { class: 'rc-t', text: 'Account statement' }),
        U.el('div', { class: 'rc-d', text: 'Bank-style statement for one account with a running balance.' })
      ]));
      host.appendChild(UI.panel('Statements', extra));
    }
  };

  GOMS.Reports = { definitions: REPORTS, render: renderReport };
})(window);
