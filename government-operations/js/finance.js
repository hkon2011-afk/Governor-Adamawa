/* ==========================================================================
 * finance.js — the accounting engine and every financial screen.
 *
 * ENGINE RULES
 * ------------
 *  1. A transaction is either income or expense and always belongs to exactly
 *     one account.
 *  2. Account balance = opening balance + posted income - posted expenses.
 *     Voided transactions are excluded from every calculation but are never
 *     erased, so the history stays auditable.
 *  3. Amounts are integer minor units throughout (see utils.js).
 *  4. A payment can create at most one expense transaction; the link is stored
 *     on both records so a payment can never be posted twice.
 *  5. Budget spend is derived from posted expenses — it is never stored, so it
 *     can never drift out of step with the ledger.
 * ========================================================================== */
(function (global) {
  'use strict';

  var GOMS = global.GOMS = global.GOMS || {};
  var U = GOMS.Utils, DB = GOMS.DB, M = U.Money, D = U.Dates;
  var Finance = {};

  Finance.PAYMENT_METHODS = ['Cash', 'Cheque', 'Bank Transfer', 'Card', 'Mobile Money',
    'Direct Debit', 'Standing Order', 'Other'];
  Finance.ACCOUNT_TYPES = ['Main Account', 'Operating Account', 'Project Account',
    'Petty Cash', 'Bank Account', 'Revenue Account', 'Other'];
  Finance.PAYMENT_STATUSES = ['Draft', 'Submitted', 'Under Review', 'Approved', 'Rejected', 'Paid', 'Cancelled'];

  /* ===================================================== CORE SELECTORS == */

  /** Every transaction that counts towards balances (i.e. not voided). */
  Finance.posted = function () {
    return DB.filter('transactions', function (t) { return t.status !== 'void'; });
  };

  Finance.byAccount = function (accountId, includeVoid) {
    return DB.filter('transactions', function (t) {
      return t.accountId === accountId && (includeVoid || t.status !== 'void');
    });
  };

  /** Opening balance + posted income - posted expenses. */
  Finance.accountBalance = function (accountId) {
    var account = DB.get('accounts', accountId);
    if (!account) return 0;
    var balance = M.safe(account.openingBalanceMinor);
    Finance.byAccount(accountId).forEach(function (t) {
      balance += (t.type === 'income' ? 1 : -1) * M.safe(t.amountMinor);
    });
    return balance;
  };

  /** Balance at the close of a given date (inclusive) — used by statements. */
  Finance.accountBalanceAsOf = function (accountId, isoDate) {
    var account = DB.get('accounts', accountId);
    if (!account) return 0;
    var balance = M.safe(account.openingBalanceMinor);
    Finance.byAccount(accountId).forEach(function (t) {
      if (isoDate && D.dateOnly(t.date) > isoDate) return;
      balance += (t.type === 'income' ? 1 : -1) * M.safe(t.amountMinor);
    });
    return balance;
  };

  /** Combined balance of all active accounts. */
  Finance.totalBalance = function (includeClosed) {
    return DB.all('accounts')
      .filter(function (a) { return includeClosed || a.status === 'active'; })
      .reduce(function (sum, a) { return sum + Finance.accountBalance(a.id); }, 0);
  };

  Finance.totalOpeningBalance = function () {
    return M.sum(DB.all('accounts').filter(function (a) { return a.status === 'active'; }),
      function (a) { return a.openingBalanceMinor; });
  };

  /**
   * Sum posted transactions matching a filter.
   * filter = { type, from, to, accountId, category, department, project, vendorId }
   */
  Finance.total = function (filter) {
    return M.sum(Finance.query(filter), function (t) { return t.amountMinor; });
  };

  Finance.query = function (filter) {
    filter = filter || {};
    return Finance.posted().filter(function (t) {
      if (filter.type && t.type !== filter.type) return false;
      if (filter.accountId && t.accountId !== filter.accountId) return false;
      if (filter.category && t.category !== filter.category) return false;
      if (filter.department && t.department !== filter.department) return false;
      if (filter.project && t.project !== filter.project) return false;
      if (filter.vendorId && t.vendorId !== filter.vendorId) return false;
      if ((filter.from || filter.to) && !D.inRange(t.date, filter.from, filter.to)) return false;
      return true;
    });
  };

  Finance.totalIncome = function (filter) {
    return Finance.total(Object.assign({}, filter, { type: 'income' }));
  };

  Finance.totalExpense = function (filter) {
    return Finance.total(Object.assign({}, filter, { type: 'expense' }));
  };

  /* ======================================================== STATEMENTS === */

  /**
   * Bank-style account statement with a running balance.
   * Returns { account, opening, rows[], totals, closing }.
   */
  Finance.statement = function (accountId, from, to) {
    var account = DB.get('accounts', accountId);
    if (!account) return null;

    var opening = M.safe(account.openingBalanceMinor);
    var all = Finance.byAccount(accountId);

    // Everything before the window folds into the opening balance.
    all.forEach(function (t) {
      if (from && D.dateOnly(t.date) < from) {
        opening += (t.type === 'income' ? 1 : -1) * M.safe(t.amountMinor);
      }
    });

    var inWindow = all.filter(function (t) { return D.inRange(t.date, from, to); });
    inWindow.sort(function (a, b) {
      var da = D.dateOnly(a.date), db2 = D.dateOnly(b.date);
      if (da !== db2) return da < db2 ? -1 : 1;
      return String(a.createdAt || '') < String(b.createdAt || '') ? -1 : 1;
    });

    var balance = opening, debits = 0, credits = 0;
    var rows = inWindow.map(function (t) {
      var amount = M.safe(t.amountMinor);
      if (t.type === 'income') { balance += amount; credits += amount; }
      else { balance -= amount; debits += amount; }
      return {
        date: D.dateOnly(t.date),
        txnNumber: t.txnNumber,
        description: t.description,
        reference: t.reference || t.receiptNumber || t.invoiceNumber || '',
        debitMinor: t.type === 'expense' ? amount : 0,
        creditMinor: t.type === 'income' ? amount : 0,
        balanceMinor: balance,
        transaction: t
      };
    });

    return {
      account: account,
      from: from, to: to,
      openingMinor: opening,
      rows: rows,
      totalDebitMinor: debits,
      totalCreditMinor: credits,
      closingMinor: balance
    };
  };

  /* ========================================================== ANALYTICS == */

  /** Month-by-month income and expense totals between two dates. */
  Finance.monthlySeries = function (from, to, filter) {
    var months = D.monthsBetween(from, to);
    var income = months.map(function () { return 0; });
    var expense = months.map(function () { return 0; });
    var indexOf = {};
    months.forEach(function (m, i) { indexOf[m] = i; });

    Finance.query(Object.assign({}, filter, { from: from, to: to })).forEach(function (t) {
      var i = indexOf[D.monthKey(D.dateOnly(t.date))];
      if (i === undefined) return;
      if (t.type === 'income') income[i] += M.safe(t.amountMinor);
      else expense[i] += M.safe(t.amountMinor);
    });

    return { months: months, labels: months.map(D.monthLabel), income: income, expense: expense };
  };

  /** Totals grouped by category, largest first. */
  Finance.categoryTotals = function (type, filter) {
    var totals = {};
    Finance.query(Object.assign({}, filter, { type: type })).forEach(function (t) {
      var key = t.category || 'Uncategorised';
      totals[key] = (totals[key] || 0) + M.safe(t.amountMinor);
    });
    return Object.keys(totals)
      .map(function (k) { return { category: k, amountMinor: totals[k] }; })
      .sort(function (a, b) { return b.amountMinor - a.amountMinor; });
  };

  /* ============================================================ BUDGETS == */

  /**
   * Posted expenses charged against a budget line: same financial year,
   * same category, and same department (a budget for "All departments"
   * captures every department).
   */
  Finance.budgetExpenses = function (budget) {
    if (!budget) return [];
    return Finance.query({
      type: 'expense', from: budget.periodStart, to: budget.periodEnd, category: budget.category
    }).filter(function (t) {
      if (!budget.department || budget.department === 'All departments') return true;
      return t.department === budget.department;
    });
  };

  Finance.budgetStatus = function (budget) {
    var thresholds = DB.settings().budgetThresholds || { attention: 75, warning: 90 };
    var allocated = M.safe(budget.allocatedMinor);
    var spent = M.sum(Finance.budgetExpenses(budget), function (t) { return t.amountMinor; });
    var remaining = allocated - spent;
    var percent = M.percent(spent, allocated);
    var level = 'ok';
    if (allocated > 0) {
      if (percent >= 100) level = 'over';
      else if (percent >= Number(thresholds.warning || 90)) level = 'warning';
      else if (percent >= Number(thresholds.attention || 75)) level = 'attention';
    }
    return {
      allocatedMinor: allocated, spentMinor: spent, remainingMinor: remaining,
      percent: percent, level: level,
      label: { ok: 'On track', attention: 'Attention', warning: 'Warning', over: 'Over budget' }[level],
      tone: { ok: 'ok', attention: 'accent', warning: 'warn', over: 'danger' }[level]
    };
  };

  Finance.budgetTotals = function (budgets) {
    var allocated = 0, spent = 0;
    (budgets || DB.all('budgets')).forEach(function (b) {
      var s = Finance.budgetStatus(b);
      allocated += s.allocatedMinor;
      spent += s.spentMinor;
    });
    return { allocatedMinor: allocated, spentMinor: spent, remainingMinor: allocated - spent };
  };

  /** Budget lines that an expense in this category/department would hit. */
  Finance.budgetsForExpense = function (category, department, date) {
    return DB.filter('budgets', function (b) {
      if (b.category !== category) return false;
      if (b.department && b.department !== 'All departments' && b.department !== department) return false;
      return D.inRange(date, b.periodStart, b.periodEnd);
    });
  };

  /* ====================================================== WRITE ACTIONS == */

  /**
   * Validate and store a transaction. Rejects with a readable message rather
   * than writing anything questionable to the ledger.
   */
  Finance.saveTransaction = function (data, existing) {
    var type = data.type === 'income' ? 'income' : 'expense';
    var amount = M.safe(data.amountMinor);

    if (!M.isValid(data.amountMinor) || amount <= 0) {
      return Promise.reject(new Error('The amount must be a valid number greater than zero.'));
    }
    if (!D.isValidISO(D.dateOnly(data.date))) {
      return Promise.reject(new Error('Enter a valid transaction date.'));
    }
    if (!data.accountId || !DB.get('accounts', data.accountId)) {
      return Promise.reject(new Error('Select the account this transaction belongs to.'));
    }
    if (!U.Validate.required(data.description)) {
      return Promise.reject(new Error('A description is required.'));
    }

    var record = existing ? Object.assign({}, existing) : {
      id: U.uid('txn'),
      type: type,
      status: 'posted',
      enteredBy: (GOMS.Auth.currentUser() || {}).fullName || 'System',
      paymentId: null,
      receiptId: null
    };

    if (!record.txnNumber) {
      record.txnNumber = DB.nextNumber(type === 'income' ? 'income' : 'expense', {
        store: 'transactions', field: 'txnNumber', year: D.dateOnly(data.date).slice(0, 4)
      });
    }
    if (data.txnNumber && data.txnNumber !== record.txnNumber) {
      if (DB.numberExists('transactions', 'txnNumber', data.txnNumber, record.id)) {
        return Promise.reject(new Error('Transaction number ' + data.txnNumber + ' is already in use.'));
      }
      record.txnNumber = data.txnNumber;
    }

    // Duplicate protection: identical entry recorded moments ago.
    if (!existing) {
      var twinWindow = Date.now() - 120000;
      var twin = DB.find('transactions', function (t) {
        return t.status !== 'void' && t.type === type && t.accountId === data.accountId &&
          M.safe(t.amountMinor) === amount && D.dateOnly(t.date) === D.dateOnly(data.date) &&
          U.norm(t.description) === U.norm(data.description) &&
          new Date(t.createdAt).getTime() > twinWindow;
      });
      if (twin && !data.allowDuplicate) {
        return Promise.reject(new Error('An identical transaction (' + twin.txnNumber +
          ') was recorded moments ago. Tick "This is not a duplicate" to record it anyway.'));
      }
    }

    Object.assign(record, {
      type: type,
      date: D.dateOnly(data.date),
      accountId: data.accountId,
      amountMinor: amount,
      description: U.sanitise(data.description, 400),
      category: U.sanitise(data.category, 120) || 'Uncategorised',
      reference: U.sanitise(data.reference, 120),
      notes: U.sanitise(data.notes, 2000),
      department: U.sanitise(data.department, 120),
      project: U.sanitise(data.project, 160),
      attachment: data.attachment || record.attachment || null
    });

    if (type === 'income') {
      record.source = U.sanitise(data.source, 200);
      record.receiptNumber = U.sanitise(data.receiptNumber, 60);
      record.paymentMethod = data.paymentMethod || 'Bank Transfer';
    } else {
      record.vendorId = data.vendorId || null;
      record.payeeName = U.sanitise(data.payeeName, 200) || DB.vendorName(data.vendorId);
      record.invoiceNumber = U.sanitise(data.invoiceNumber, 60);
      record.paymentMethod = data.paymentMethod || 'Bank Transfer';
      record.approvedBy = U.sanitise(data.approvedBy, 120);
    }

    return DB.put('transactions', record).then(function (saved) {
      GOMS.Audit.log(existing ? 'transaction.edit' : 'transaction.create',
        type === 'income' ? 'income' : 'expenses', saved.id,
        (existing ? 'Amended ' : 'Recorded ') + type + ' ' + saved.txnNumber + ' of ' +
        M.format(saved.amountMinor) + ' on ' + DB.accountName(saved.accountId));
      return saved;
    });
  };

  /**
   * Reverse a transaction without deleting it. This is the correct way to
   * correct a posted financial record.
   */
  Finance.voidTransaction = function (id, reason) {
    var txn = DB.get('transactions', id);
    if (!txn) return Promise.reject(new Error('Transaction not found.'));
    if (txn.status === 'void') return Promise.reject(new Error('This transaction has already been voided.'));

    txn.status = 'void';
    txn.voidReason = U.sanitise(reason, 400) || 'No reason given';
    txn.voidedAt = D.now();
    txn.voidedBy = (GOMS.Auth.currentUser() || {}).fullName || 'System';

    return DB.put('transactions', txn).then(function (saved) {
      // Release the payment so it can be corrected and re-posted.
      if (saved.paymentId) {
        var payment = DB.get('payments', saved.paymentId);
        if (payment && payment.expenseTxnId === saved.id) {
          payment.expenseTxnId = null;
          payment.status = 'Approved';
          payment.history = (payment.history || []).concat([{
            at: D.now(), by: (GOMS.Auth.currentUser() || {}).fullName || 'System',
            from: 'Paid', to: 'Approved', comment: 'Posted expense voided: ' + saved.voidReason
          }]);
          DB.put('payments', payment);
        }
      }
      GOMS.Audit.log('transaction.void', saved.type === 'income' ? 'income' : 'expenses', saved.id,
        'Voided ' + saved.txnNumber + ' (' + M.format(saved.amountMinor) + '): ' + saved.voidReason);
      return saved;
    });
  };

  Finance.deleteTransaction = function (id) {
    var txn = DB.get('transactions', id);
    if (!txn) return Promise.reject(new Error('Transaction not found.'));
    if (txn.status !== 'void') {
      return Promise.reject(new Error(
        'Posted transactions cannot be deleted. Void the transaction first so the correction stays on record.'));
    }
    return DB.remove('transactions', id).then(function () {
      GOMS.Audit.log('transaction.delete', txn.type === 'income' ? 'income' : 'expenses', id,
        'Deleted voided transaction ' + txn.txnNumber);
      return true;
    });
  };

  GOMS.Finance = Finance;

  /* ======================================================================
   * SHARED FORM FRAGMENTS
   * ==================================================================== */

  function accountField(required) {
    return {
      name: 'accountId', label: 'Account', type: 'select', required: required !== false,
      options: DB.accountOptions(), placeholder: 'Select an account',
      help: 'The balance of this account will be adjusted automatically.'
    };
  }

  function categoryField(type) {
    return {
      name: 'category', label: 'Category', type: 'select', required: true,
      options: DB.categoryNames(type), placeholder: 'Select a category'
    };
  }

  function departmentField() {
    return { name: 'department', label: 'Department', type: 'select', options: DB.departments(), placeholder: 'Not specified' };
  }

  /* ======================================================================
   * MODULE: ACCOUNTS
   * ==================================================================== */

  function accountForm(existing) {
    var isNew = !existing;
    return GOMS.UI.formModal({
      title: isNew ? 'New account' : 'Edit account: ' + existing.name,
      subtitle: isNew ? 'Create a ledger account with its opening balance.' : null,
      submitLabel: isNew ? 'Create account' : 'Save changes',
      values: existing || { status: 'active', currency: DB.settings().currency, openingBalanceMinor: 0 },
      fields: [
        { name: 'name', label: 'Account name', type: 'text', required: true, placeholder: 'e.g. Main Operating Account' },
        { name: 'number', label: 'Account number', type: 'text', placeholder: 'e.g. 20481937' },
        { name: 'type', label: 'Account type', type: 'select', required: true, options: Finance.ACCOUNT_TYPES, placeholder: 'Select a type' },
        { name: 'institution', label: 'Institution / bank', type: 'text', placeholder: 'e.g. National Treasury Bank' },
        {
          name: 'openingBalanceMinor', label: 'Opening balance', type: 'money',
          required: true, nonNegative: false,
          readonly: !isNew && !GOMS.Auth.isAdmin(),
          help: isNew ? 'The starting balance before any transactions are recorded.'
            : 'Changing this restates every historical balance for this account.'
        },
        { name: 'currency', label: 'Currency', type: 'static', value: DB.settings().currency,
          help: 'Set for the whole system in Settings.' },
        { name: 'status', label: 'Status', type: 'select', required: true,
          options: [{ value: 'active', label: 'Active' }, { value: 'closed', label: 'Closed' }] },
        { name: 'notes', label: 'Notes', type: 'textarea', full: true, rows: 3 }
      ],
      onSubmit: function (values) {
        if (DB.find('accounts', function (a) {
          return U.norm(a.name) === U.norm(values.name) && a.id !== (existing && existing.id);
        })) {
          throw new Error('An account with that name already exists.');
        }
        var record = Object.assign({}, existing || { id: U.uid('acc') }, {
          name: values.name, number: values.number, type: values.type,
          institution: values.institution, status: values.status, notes: values.notes,
          currency: DB.settings().currency,
          openingBalanceMinor: M.isValid(values.openingBalanceMinor) ? values.openingBalanceMinor : 0
        });
        if (!record.accountCode) record.accountCode = DB.nextNumber('account', { store: 'accounts', field: 'accountCode' });
        return DB.put('accounts', record).then(function (saved) {
          GOMS.Audit.log(isNew ? 'account.create' : 'account.edit', 'accounts', saved.id,
            (isNew ? 'Created' : 'Updated') + ' account "' + saved.name + '" with opening balance ' +
            M.format(saved.openingBalanceMinor));
          GOMS.UI.success('Account "' + saved.name + '" saved.');
          GOMS.App.refresh();
        });
      }
    });
  }

  function accountCard(account) {
    var UI = GOMS.UI;
    var balance = Finance.accountBalance(account.id);
    var txns = Finance.byAccount(account.id);
    var income = M.sum(txns.filter(function (t) { return t.type === 'income'; }), function (t) { return t.amountMinor; });
    var expense = M.sum(txns.filter(function (t) { return t.type === 'expense'; }), function (t) { return t.amountMinor; });

    var actions = U.el('div', { class: 'ac-actions' }, [
      UI.button('Statement', function () { GOMS.App.go('statement/' + account.id); }, '', { small: true }),
      GOMS.Auth.can('accounts:edit') ? UI.button('Edit', function () { accountForm(account); }, '', { small: true }) : null,
      GOMS.Auth.can('accounts:edit') ? UI.button('Reconcile', function () { reconcileDialog(account); }, '', { small: true }) : null,
      GOMS.Auth.can('accounts:delete') ? UI.button('Delete', function () { deleteAccount(account); }, '', { small: true }) : null
    ]);

    return U.el('div', { class: 'acct-card' }, [
      U.el('div', { class: 'ac-top' }, [
        U.el('div', {}, [
          U.el('div', { class: 'ac-name', text: account.name }),
          U.el('div', { class: 'ac-num', text: (account.number || 'No account number') + (account.institution ? ' · ' + account.institution : '') })
        ]),
        UI.badge(account.status === 'active' ? 'Active' : 'Closed')
      ]),
      U.el('div', {}, [
        U.el('div', { class: 'upper-label', text: 'Current balance' }),
        U.el('div', { class: 'ac-bal' + (balance < 0 ? ' neg' : ''), text: M.format(balance) })
      ]),
      U.el('div', { class: 'ac-meta' }, [
        U.el('span', { text: 'Opening ' + M.format(account.openingBalanceMinor) }),
        U.el('span', { class: 'pos', text: '+' + M.format(income) }),
        U.el('span', { class: 'neg', text: '-' + M.format(expense) })
      ]),
      U.el('div', { class: 'ac-meta' }, [
        U.el('span', { text: U.pluralise(txns.length, 'transaction') }),
        U.el('span', { text: account.type || '' })
      ]),
      actions
    ]);
  }

  function deleteAccount(account) {
    var count = Finance.byAccount(account.id, true).length;
    if (count > 0) {
      GOMS.UI.error('This account has ' + U.pluralise(count, 'transaction') +
        ' recorded against it. Close the account instead of deleting it.', 'Cannot delete');
      return;
    }
    GOMS.UI.confirmDelete('account', 'The account "' + account.name + '" has no transactions and will be removed.')
      .then(function (ok) {
        if (!ok) return;
        DB.remove('accounts', account.id).then(function () {
          GOMS.Audit.log('account.delete', 'accounts', account.id, 'Deleted account "' + account.name + '"');
          GOMS.UI.success('Account deleted.');
          GOMS.App.refresh();
        });
      });
  }

  GOMS.modules = GOMS.modules || {};

  GOMS.modules.accounts = {
    title: 'Accounts', icon: '🏦', perm: 'accounts:view',
    subtitle: 'Ledger accounts and their live balances.',
    render: function (host) {
      var UI = GOMS.UI;
      var accounts = U.sortBy(DB.all('accounts'), 'name');

      host.appendChild(UI.pageHeader({
        title: 'Accounts',
        subtitle: 'Balances are calculated from the opening balance plus every posted transaction.',
        actions: [
          GOMS.Auth.can('accounts:create') ? UI.button('+ New account', function () { accountForm(null); }, 'btn-primary') : null,
          UI.button('Account statement', function () { GOMS.App.go('statement'); })
        ]
      }));

      if (!accounts.length) {
        host.appendChild(UI.empty({
          icon: '🏦',
          title: 'No accounts have been created yet',
          message: 'Every income and expense entry must belong to an account. Create your first account to begin recording transactions.',
          actionLabel: GOMS.Auth.can('accounts:create') ? '+ Add account' : null,
          onAction: function () { accountForm(null); }
        }));
        return;
      }

      var totals = U.el('div', { class: 'kpi-grid' }, [
        UI.kpi({ label: 'Total balance', value: M.format(Finance.totalBalance()), tone: Finance.totalBalance() < 0 ? 'danger' : 'ok', note: U.pluralise(accounts.filter(function (a) { return a.status === 'active'; }).length, 'active account') }),
        UI.kpi({ label: 'Total opening balances', value: M.format(Finance.totalOpeningBalance()), tone: 'info' }),
        UI.kpi({ label: 'Total income recorded', value: M.format(Finance.totalIncome()), tone: 'ok', onClick: function () { GOMS.App.go('income'); } }),
        UI.kpi({ label: 'Total expenditure recorded', value: M.format(Finance.totalExpense()), tone: 'danger', onClick: function () { GOMS.App.go('expenses'); } })
      ]);
      host.appendChild(totals);

      var grid = U.el('div', { class: 'grid grid-3' });
      accounts.forEach(function (a) { grid.appendChild(accountCard(a)); });
      host.appendChild(UI.panel('Account register', grid));
    }
  };

  /* ======================================================================
   * MODULE: ACCOUNT STATEMENT
   * ==================================================================== */

  var statementFilters = { accountId: '', from: '', to: '' };

  GOMS.modules.statement = {
    title: 'Account Statement', icon: '🧾', perm: 'accounts:view', hidden: true,
    render: function (host, param) {
      var UI = GOMS.UI;
      var accounts = U.sortBy(DB.all('accounts'), 'name');
      if (!accounts.length) {
        host.appendChild(UI.pageHeader({ title: 'Account statement' }));
        host.appendChild(UI.empty({
          icon: '🧾', title: 'No accounts available',
          message: 'Create an account before generating a statement.',
          actionLabel: 'Go to accounts', onAction: function () { GOMS.App.go('accounts'); }
        }));
        return;
      }

      if (param) statementFilters.accountId = param;
      if (!statementFilters.accountId || !DB.get('accounts', statementFilters.accountId)) {
        statementFilters.accountId = accounts[0].id;
      }
      var fy = DB.financialYear();
      if (!statementFilters.from) statementFilters.from = fy.start;
      if (!statementFilters.to) statementFilters.to = D.today() > fy.end ? fy.end : D.today();

      host.appendChild(UI.pageHeader({
        title: 'Account statement',
        subtitle: 'A bank-style statement with a running balance, built from posted transactions.',
        actions: [UI.button('Back to accounts', function () { GOMS.App.go('accounts'); })]
      }));

      var bar = U.el('div', { class: 'filter-bar' });
      var accSel = U.el('select', { id: 'stmt-acc' });
      accounts.forEach(function (a) {
        accSel.appendChild(U.el('option', { value: a.id, text: a.name + (a.number ? ' — ' + a.number : '') }));
      });
      accSel.value = statementFilters.accountId;
      var fromInput = U.el('input', { type: 'date', id: 'stmt-from', value: statementFilters.from });
      var toInput = U.el('input', { type: 'date', id: 'stmt-to', value: statementFilters.to });

      bar.appendChild(U.el('div', { class: 'field' }, [U.el('label', { for: 'stmt-acc', text: 'Account' }), accSel]));
      bar.appendChild(U.el('div', { class: 'field' }, [U.el('label', { for: 'stmt-from', text: 'From' }), fromInput]));
      bar.appendChild(U.el('div', { class: 'field' }, [U.el('label', { for: 'stmt-to', text: 'To' }), toInput]));

      var resultHost = U.el('div');

      function apply() {
        statementFilters.accountId = accSel.value;
        statementFilters.from = fromInput.value;
        statementFilters.to = toInput.value;
        if (statementFilters.from && statementFilters.to && statementFilters.from > statementFilters.to) {
          UI.error('The start date must be before the end date.');
          return;
        }
        draw();
      }
      bar.appendChild(U.el('div', { class: 'filter-actions' }, [
        UI.button('Generate', apply, 'btn-primary'),
        UI.button('This financial year', function () {
          fromInput.value = fy.start; toInput.value = fy.end; apply();
        })
      ]));
      host.appendChild(bar);
      host.appendChild(resultHost);

      function draw() {
        U.clear(resultHost);
        var stmt = Finance.statement(statementFilters.accountId, statementFilters.from, statementFilters.to);
        if (!stmt) return;

        resultHost.appendChild(U.el('div', { class: 'kpi-grid' }, [
          UI.kpi({ label: 'Opening balance', value: M.format(stmt.openingMinor), tone: 'info' }),
          UI.kpi({ label: 'Total credits (income)', value: M.format(stmt.totalCreditMinor), tone: 'ok' }),
          UI.kpi({ label: 'Total debits (expenditure)', value: M.format(stmt.totalDebitMinor), tone: 'danger' }),
          UI.kpi({ label: 'Closing balance', value: M.format(stmt.closingMinor), tone: stmt.closingMinor < 0 ? 'danger' : 'ok' })
        ]));

        var table = UI.dataTable({
          id: 'stmt-' + stmt.account.id,
          module: 'accounts',
          title: 'statement lines',
          rows: stmt.rows,
          stackable: true,
          pageSize: 25,
          searchFields: ['description', 'txnNumber', 'reference'],
          exportName: 'statement-' + stmt.account.name.replace(/\s+/g, '-').toLowerCase(),
          onPrint: function () { printStatement(stmt); },
          columns: [
            { key: 'date', label: 'Date', sortable: true, value: function (r) { return D.format(r.date); }, sortValue: function (r) { return r.date; }, csv: function (r) { return r.date; } },
            { key: 'txnNumber', label: 'Transaction ID', sortable: true, class: 'mono' },
            { key: 'description', label: 'Description', sortable: true },
            { key: 'reference', label: 'Reference' },
            { key: 'debitMinor', label: 'Debit', align: 'right', value: function (r) { return r.debitMinor ? M.format(r.debitMinor) : ''; }, csv: function (r) { return r.debitMinor ? M.plain(r.debitMinor) : ''; } },
            { key: 'creditMinor', label: 'Credit', align: 'right', value: function (r) { return r.creditMinor ? M.format(r.creditMinor) : ''; }, csv: function (r) { return r.creditMinor ? M.plain(r.creditMinor) : ''; } },
            { key: 'balanceMinor', label: 'Balance', align: 'right', value: function (r) { return M.format(r.balanceMinor); }, csv: function (r) { return M.plain(r.balanceMinor); } }
          ],
          onRowClick: function (r) { transactionDetail(r.transaction); },
          footer: function (rows) {
            return [
              { text: 'Totals for ' + rows.length + ' line(s)', colspan: 4 },
              { text: M.format(M.sum(rows, function (r) { return r.debitMinor; })), align: 'right' },
              { text: M.format(M.sum(rows, function (r) { return r.creditMinor; })), align: 'right' },
              { text: M.format(stmt.closingMinor), align: 'right' }
            ];
          },
          empty: {
            icon: '🧾', title: 'No transactions in this period',
            message: 'There are no posted transactions for ' + stmt.account.name + ' between the selected dates.'
          },
          toolbar: [UI.button('Print statement', function () { printStatement(stmt); }, '', { small: true })]
        });
        resultHost.appendChild(table);
      }

      draw();
    }
  };

  function printStatement(stmt) {
    var Doc = GOMS.Doc;
    var rows = stmt.rows.map(function (r) {
      return [
        D.format(r.date), r.txnNumber, U.esc(r.description), U.esc(r.reference || ''),
        { num: r.debitMinor ? M.format(r.debitMinor) : '' },
        { num: r.creditMinor ? M.format(r.creditMinor) : '' },
        { num: M.format(r.balanceMinor) }
      ];
    });
    var html = Doc.render({
      title: 'Account Statement',
      subtitle: stmt.account.name + (stmt.account.number ? ' · ' + stmt.account.number : ''),
      refLeft: 'Period: ' + (stmt.from ? D.format(stmt.from) : 'Beginning') + ' to ' + (stmt.to ? D.format(stmt.to) : 'Date'),
      refRight: 'Generated: ' + D.format(D.today()),
      bodyHtml:
        Doc.summary([
          { label: 'Opening balance', value: M.format(stmt.openingMinor) },
          { label: 'Total credits', value: M.format(stmt.totalCreditMinor) },
          { label: 'Total debits', value: M.format(stmt.totalDebitMinor) },
          { label: 'Closing balance', value: M.format(stmt.closingMinor) }
        ]) +
        Doc.table({
          columns: ['Date', 'Transaction ID', 'Description', 'Reference',
            { label: 'Debit', num: true }, { label: 'Credit', num: true }, { label: 'Balance', num: true }],
          rows: rows,
          totals: ['', '', 'TOTALS', '',
            { num: M.format(stmt.totalDebitMinor) },
            { num: M.format(stmt.totalCreditMinor) },
            { num: M.format(stmt.closingMinor) }],
          emptyText: 'No transactions in the selected period.'
        }),
      signatures: [
        { role: 'Prepared by', name: (GOMS.Auth.currentUser() || {}).fullName || '' },
        { role: 'Checked by', name: '' },
        { role: 'Approved by', name: '' }
      ],
      documentRef: 'STMT/' + stmt.account.id.slice(-6).toUpperCase()
    });
    GOMS.UI.previewDocument({
      title: 'Account statement preview',
      subtitle: stmt.account.name,
      html: html,
      audit: { module: 'accounts', id: stmt.account.id, text: 'Printed account statement for ' + stmt.account.name }
    });
  }

  /* ======================================================================
   * RECONCILIATION
   * ==================================================================== */

  function reconcileDialog(account) {
    var UI = GOMS.UI;
    var systemBalance = Finance.accountBalance(account.id);
    var host = U.el('div');

    UI.formModal({
      title: 'Reconcile: ' + account.name,
      subtitle: 'Compare the system balance with the balance shown on your bank or cash statement.',
      submitLabel: 'Record reconciliation',
      size: 'lg',
      values: { statementDate: D.today(), systemBalanceMinor: systemBalance },
      fields: [
        { name: 'statementDate', label: 'Statement date', type: 'date', required: true, notFuture: true },
        { name: 'systemBalanceMinor', label: 'System balance', type: 'static', value: M.format(systemBalance),
          help: 'Opening balance plus every posted transaction.' },
        { name: 'externalBalanceMinor', label: 'External (bank/cash) balance', type: 'money', required: true,
          help: 'The closing balance printed on the external statement.' },
        { name: 'notes', label: 'Notes', type: 'textarea', full: true, rows: 3,
          placeholder: 'Explain any difference, e.g. uncleared cheques.' },
        { name: 'createAdjustment', label: 'Post an adjustment transaction for the difference', type: 'checkbox', full: true,
          help: 'Creates an income or expense entry so the system balance matches the external balance.' }
      ],
      onSubmit: function (values) {
        var difference = M.safe(values.externalBalanceMinor) - systemBalance;
        var record = {
          id: U.uid('rec'),
          accountId: account.id,
          statementDate: values.statementDate,
          systemBalanceMinor: systemBalance,
          externalBalanceMinor: values.externalBalanceMinor,
          differenceMinor: difference,
          notes: values.notes,
          reconciledBy: (GOMS.Auth.currentUser() || {}).fullName || 'System',
          adjustmentTxnId: null,
          status: difference === 0 ? 'Balanced' : 'Difference noted'
        };

        var chain = Promise.resolve();
        if (values.createAdjustment && difference !== 0) {
          chain = Finance.saveTransaction({
            type: difference > 0 ? 'income' : 'expense',
            date: values.statementDate,
            accountId: account.id,
            amountMinor: Math.abs(difference),
            description: 'Reconciliation adjustment for ' + account.name + ' as at ' + D.format(values.statementDate),
            category: 'Reconciliation Adjustment',
            reference: 'RECON',
            notes: values.notes,
            source: 'Reconciliation',
            payeeName: 'Reconciliation',
            allowDuplicate: true
          }).then(function (txn) {
            record.adjustmentTxnId = txn.id;
            record.status = 'Adjusted';
          });
        }

        return chain.then(function () { return DB.put('reconciliations', record); })
          .then(function (saved) {
            GOMS.Audit.log('account.reconcile', 'accounts', account.id,
              'Reconciled ' + account.name + ' as at ' + D.format(saved.statementDate) +
              ': system ' + M.format(systemBalance) + ', external ' + M.format(saved.externalBalanceMinor) +
              ', difference ' + M.format(saved.differenceMinor));
            if (saved.differenceMinor === 0) UI.success('The account reconciles exactly.');
            else UI.warn('Reconciliation recorded with a difference of ' + M.format(saved.differenceMinor) + '.');
            GOMS.App.refresh();
          });
      }
    });
    return host;
  }

  Finance.reconcileDialog = reconcileDialog;

  /* ======================================================================
   * TRANSACTION DETAIL (shared by income, expenses and statements)
   * ==================================================================== */

  function transactionDetail(txn) {
    if (!txn) return;
    var UI = GOMS.UI;
    var isIncome = txn.type === 'income';
    var actions = [];

    if (GOMS.Auth.can((isIncome ? 'income' : 'expenses') + ':edit') && txn.status !== 'void') {
      actions.push(UI.button('Edit', function () {
        modal.close();
        transactionForm(txn.type, txn);
      }));
      actions.push(UI.button('Void', function () {
        modal.close();
        voidDialog(txn);
      }, 'btn-danger'));
    }
    if (isIncome && txn.status !== 'void' && GOMS.Auth.can('receipts:create')) {
      actions.push(UI.button('Receipt', function () {
        modal.close();
        GOMS.Finance.receiptForTransaction(txn);
      }));
    }

    var items = [
      { label: 'Transaction ID', value: txn.txnNumber },
      { label: 'Type', node: UI.badge(isIncome ? 'Income' : 'Expense', isIncome ? 'ok' : 'danger') },
      { label: 'Status', node: UI.badge(txn.status === 'void' ? 'Voided' : 'Posted') },
      { label: 'Date', value: D.format(txn.date) },
      { label: 'Amount', value: M.format(txn.amountMinor) },
      { label: 'Account', value: DB.accountName(txn.accountId) },
      { label: 'Category', value: txn.category },
      { label: 'Description', value: txn.description, block: true },
      { label: isIncome ? 'Source' : 'Payee', value: isIncome ? txn.source : (txn.payeeName || DB.vendorName(txn.vendorId)) },
      { label: 'Payment method', value: txn.paymentMethod },
      { label: isIncome ? 'Receipt number' : 'Invoice number', value: isIncome ? txn.receiptNumber : txn.invoiceNumber },
      { label: 'Reference', value: txn.reference },
      { label: 'Department', value: txn.department },
      { label: 'Project', value: txn.project },
      { label: 'Approved by', value: txn.approvedBy },
      { label: 'Entered by', value: txn.enteredBy },
      { label: 'Recorded at', value: D.formatDateTime(txn.createdAt) },
      { label: 'Notes', value: txn.notes, block: true }
    ];
    if (txn.status === 'void') {
      items.push({ label: 'Voided by', value: txn.voidedBy });
      items.push({ label: 'Voided at', value: D.formatDateTime(txn.voidedAt) });
      items.push({ label: 'Reason', value: txn.voidReason, block: true });
    }
    if (txn.attachment) {
      items.push({
        label: 'Attachment',
        node: U.el('a', {
          href: txn.attachment.dataUrl, download: txn.attachment.name, class: 'btn btn-sm',
          text: 'Download ' + U.truncate(txn.attachment.name, 30)
        })
      });
    }

    var modal = UI.detail({
      title: (isIncome ? 'Income' : 'Expense') + ' ' + txn.txnNumber,
      subtitle: M.format(txn.amountMinor) + ' · ' + D.format(txn.date),
      sections: [{ items: items }],
      actions: actions
    });
  }

  Finance.transactionDetail = transactionDetail;

  function voidDialog(txn) {
    return GOMS.UI.formModal({
      title: 'Void transaction ' + txn.txnNumber,
      subtitle: 'Voiding reverses the effect on the account balance but keeps the record for audit.',
      submitLabel: 'Void transaction',
      size: 'md',
      columns: 1,
      notice: 'Historic financial records are never silently changed. The transaction stays visible, marked as voided.',
      fields: [
        { name: 'reason', label: 'Reason for voiding', type: 'textarea', required: true, full: true, rows: 3,
          placeholder: 'e.g. Duplicate entry; amount corrected on TXN-2026-0042' }
      ],
      onSubmit: function (values) {
        return Finance.voidTransaction(txn.id, values.reason).then(function () {
          GOMS.UI.success('Transaction ' + txn.txnNumber + ' has been voided.');
          GOMS.App.refresh();
        });
      }
    });
  }

  /* ======================================================================
   * TRANSACTION FORM (income and expense)
   * ==================================================================== */

  function transactionForm(type, existing, presets) {
    var UI = GOMS.UI;
    var isIncome = type === 'income';
    var isNew = !existing;
    presets = presets || {};

    if (!DB.all('accounts').filter(function (a) { return a.status === 'active'; }).length) {
      UI.error('Create an active account before recording transactions.', 'No account available');
      return Promise.resolve(null);
    }

    var values = existing ? Object.assign({}, existing) : Object.assign({
      date: D.today(),
      paymentMethod: isIncome ? 'Bank Transfer' : 'Bank Transfer',
      accountId: (DB.accountOptions()[0] || {}).value,
      department: DB.settings().deptName
    }, presets);

    var fields = [
      { name: 'txnNumber', label: 'Transaction ID', type: 'text',
        readonly: !GOMS.Auth.isAdmin(),
        placeholder: isNew ? 'Generated automatically on save' : '',
        help: GOMS.Auth.isAdmin() ? 'Administrators may override the generated number.' : 'Generated automatically.' },
      { name: 'date', label: 'Date', type: 'date', required: true },
      accountField(),
      { name: 'amountMinor', label: 'Amount', type: 'money', required: true, positive: true },
      categoryField(isIncome ? 'income' : 'expense'),
      { name: 'paymentMethod', label: 'Payment method', type: 'select', options: Finance.PAYMENT_METHODS, required: true },
      { name: 'description', label: 'Description', type: 'text', required: true, full: true,
        placeholder: isIncome ? 'e.g. Quarterly capital allocation' : 'e.g. Purchase of office stationery' }
    ];

    if (isIncome) {
      fields.push({ name: 'source', label: 'Source / received from', type: 'text', required: true,
        placeholder: 'e.g. Ministry of Finance' });
      fields.push({ name: 'receiptNumber', label: 'Receipt number', type: 'text', placeholder: 'Optional' });
    } else {
      fields.push({ name: 'vendorId', label: 'Vendor / supplier', type: 'select',
        options: DB.vendorOptions(), placeholder: 'Not a registered vendor' });
      fields.push({ name: 'payeeName', label: 'Payee (if not a registered vendor)', type: 'text' });
      fields.push({ name: 'invoiceNumber', label: 'Invoice / receipt number', type: 'text' });
      fields.push({ name: 'approvedBy', label: 'Approved by', type: 'text', placeholder: 'Name of approving officer' });
      fields.push({ name: 'project', label: 'Project', type: 'text', placeholder: 'Optional project reference' });
    }

    fields.push(departmentField());
    fields.push({ name: 'reference', label: 'Reference', type: 'text', placeholder: 'Voucher, cheque or transfer reference' });
    fields.push({ name: 'notes', label: 'Notes', type: 'textarea', full: true, rows: 3 });
    fields.push({ name: 'attachment', label: 'Attachment', type: 'file', full: true,
      accept: 'image/*,application/pdf', maxSize: 2 * 1024 * 1024,
      help: 'Optional supporting document, up to 2 MB. Stored inside the local database.' });
    if (isNew) {
      fields.push({ name: 'allowDuplicate', label: 'This is not a duplicate entry', type: 'checkbox', full: true,
        help: 'Tick only if you intend to record a second, identical transaction.' });
    }

    return UI.formModal({
      title: isNew ? ('Record ' + (isIncome ? 'income' : 'expense')) : ('Edit ' + txnLabel(existing)),
      subtitle: isNew ? 'The selected account balance updates immediately once saved.' : null,
      submitLabel: isNew ? 'Save transaction' : 'Save changes',
      values: values,
      fields: fields,
      showReset: isNew,
      onSubmit: function (v) {
        v.type = type;
        return Finance.saveTransaction(v, existing).then(function (saved) {
          UI.success((isIncome ? 'Income' : 'Expense') + ' ' + saved.txnNumber + ' recorded. ' +
            DB.accountName(saved.accountId) + ' balance is now ' + M.format(Finance.accountBalance(saved.accountId)) + '.');
          if (!isIncome) warnIfBudgetBreached(saved);
          GOMS.App.refresh();
          return saved;
        });
      }
    });
  }

  function txnLabel(t) { return (t.type === 'income' ? 'income ' : 'expense ') + t.txnNumber; }

  Finance.transactionForm = transactionForm;

  /** After an expense is posted, tell the user if a budget line is now strained. */
  function warnIfBudgetBreached(txn) {
    Finance.budgetsForExpense(txn.category, txn.department, txn.date).forEach(function (budget) {
      var status = Finance.budgetStatus(budget);
      if (status.level === 'over') {
        GOMS.UI.error('Budget "' + budget.category + '" (' + budget.department + ') is now over budget by ' +
          M.format(Math.abs(status.remainingMinor)) + '.', 'Budget exceeded');
      } else if (status.level === 'warning') {
        GOMS.UI.warn('Budget "' + budget.category + '" (' + budget.department + ') is ' +
          status.percent.toFixed(0) + '% used.', 'Budget warning');
      }
    });
  }
})(window);

/* ==========================================================================
 * finance.js (part 2) — income, expenses, payments, receipts and budgets.
 * ========================================================================== */
(function (global) {
  'use strict';

  var GOMS = global.GOMS;
  var U = GOMS.Utils, DB = GOMS.DB, M = U.Money, D = U.Dates;
  var Finance = GOMS.Finance;

  /* ======================================================================
   * SHARED: approval workflow history
   * Used by payments, memos, documents, correspondence and records.
   * ==================================================================== */

  var Workflow = {};

  Workflow.push = function (record, from, to, comment) {
    record.history = (record.history || []).concat([{
      at: D.now(),
      by: (GOMS.Auth.currentUser() || {}).fullName || 'System',
      role: (GOMS.Auth.currentUser() || {}).role || 'system',
      from: from || '—',
      to: to,
      comment: U.sanitise(comment, 400)
    }]);
    return record;
  };

  Workflow.timelineEntries = function (record) {
    return (record.history || []).slice().reverse().map(function (h) {
      return {
        title: h.from + ' → ' + h.to,
        subtitle: D.formatDateTime(h.at) + ' · ' + h.by + (h.comment ? ' · ' + h.comment : '')
      };
    });
  };

  /** Dialog that advances a record through its workflow and stores the reason. */
  Workflow.advance = function (options) {
    var record = options.record;
    return GOMS.UI.formModal({
      title: options.title || ('Change status to ' + options.to),
      subtitle: options.subtitle,
      submitLabel: options.submitLabel || ('Mark as ' + options.to),
      size: 'md', columns: 1,
      fields: [
        { name: 'comment', label: options.commentLabel || 'Comment', type: 'textarea', rows: 3, full: true,
          required: !!options.commentRequired, placeholder: options.placeholder || 'Optional note for the record history' }
      ].concat(options.extraFields || []),
      onSubmit: function (values) {
        var from = record[options.statusField || 'status'];
        record[options.statusField || 'status'] = options.to;
        Workflow.push(record, from, options.to, values.comment);
        if (options.beforeSave) options.beforeSave(record, values);
        return DB.put(options.store, record).then(function (saved) {
          GOMS.Audit.log('workflow.' + options.to.toLowerCase().replace(/\s+/g, '_'), options.module,
            saved.id, (options.label || 'Record') + ' moved from ' + from + ' to ' + options.to +
            (values.comment ? ': ' + values.comment : ''));
          GOMS.UI.success((options.label || 'Record') + ' is now ' + options.to + '.');
          if (options.after) options.after(saved);
          GOMS.App.refresh();
          return saved;
        });
      }
    });
  };

  GOMS.Workflow = Workflow;

  /* ======================================================================
   * SHARED TABLE HELPERS
   * ==================================================================== */

  /** Preset date-range filter usable on any table with a `date` field. */
  function periodFilter(dateField) {
    var field = dateField || 'date';
    var fy = DB.financialYear();
    var today = D.today();
    return {
      key: '_period', label: 'Period', allLabel: 'All dates',
      options: [
        { value: 'month', label: 'This month' },
        { value: 'last', label: 'Last month' },
        { value: 'quarter', label: 'Last 90 days' },
        { value: 'fy', label: 'Financial year ' + fy.label },
        { value: 'year', label: 'This calendar year' }
      ],
      match: function (row, value) {
        var d = D.dateOnly(row[field]);
        if (!d) return false;
        if (value === 'month') return d.slice(0, 7) === today.slice(0, 7);
        if (value === 'last') return d.slice(0, 7) === D.addMonths(D.startOfMonth(today), -1).slice(0, 7);
        if (value === 'quarter') return d >= D.addDays(today, -90) && d <= today;
        if (value === 'fy') return D.inRange(d, fy.start, fy.end);
        if (value === 'year') return d.slice(0, 4) === today.slice(0, 4);
        return true;
      }
    };
  }

  function accountFilter() {
    return {
      key: 'accountId', label: 'Account', allLabel: 'All accounts',
      options: DB.accountOptions(true)
    };
  }

  function categoryFilter(type) {
    return {
      key: 'category', label: 'Category', allLabel: 'All categories',
      options: DB.categoryNames(type)
    };
  }

  function transactionColumns(type) {
    var isIncome = type === 'income';
    return [
      { key: 'txnNumber', label: 'Transaction ID', sortable: true, class: 'mono', width: '140px' },
      { key: 'date', label: 'Date', sortable: true, width: '105px',
        value: function (t) { return D.format(t.date); }, sortValue: function (t) { return t.date; },
        csv: function (t) { return t.date; } },
      { key: 'description', label: 'Description', sortable: true },
      { key: isIncome ? 'source' : 'payeeName', label: isIncome ? 'Source' : 'Payee',
        sortable: true, value: function (t) { return isIncome ? t.source : (t.payeeName || DB.vendorName(t.vendorId)); } },
      { key: 'category', label: 'Category', sortable: true },
      { key: 'accountId', label: 'Account', sortable: true, value: function (t) { return DB.accountName(t.accountId); } },
      { key: 'amountMinor', label: 'Amount', sortable: true, align: 'right',
        node: function (t) {
          return U.el('span', {
            class: 'num' + (t.status === 'void' ? ' strike' : ''),
            text: M.format(t.amountMinor)
          });
        },
        sortValue: function (t) { return M.safe(t.amountMinor); },
        csv: function (t) { return M.plain(t.amountMinor); } },
      { key: 'status', label: 'Status', sortable: true, width: '90px',
        node: function (t) { return GOMS.UI.badge(t.status === 'void' ? 'Voided' : 'Posted'); },
        csv: function (t) { return t.status; } },
      { key: '_actions', label: 'Actions' }
    ];
  }

  function transactionActions(type) {
    return [
      { label: 'View', onClick: function (t) { Finance.transactionDetail(t); } },
      { label: 'Edit', perm: type + ':edit', when: function (t) { return t.status !== 'void'; },
        onClick: function (t) { Finance.transactionForm(t.type, t); } },
      { label: 'Void', perm: type + ':edit', danger: true, when: function (t) { return t.status !== 'void'; },
        onClick: function (t) { Finance.voidDialog(t); } },
      { label: 'Delete', perm: type + ':delete', danger: true, when: function (t) { return t.status === 'void'; },
        onClick: function (t) {
          GOMS.UI.confirmDelete('voided transaction', 'Transaction ' + t.txnNumber + ' will be removed permanently.')
            .then(function (ok) {
              if (!ok) return;
              Finance.deleteTransaction(t.id).then(function () {
                GOMS.UI.success('Voided transaction deleted.');
                GOMS.App.refresh();
              }).catch(function (err) { GOMS.UI.error(err.message); });
            });
        } }
    ];
  }

  // expose the void dialog for the actions list above
  Finance.voidDialog = function (txn) {
    return GOMS.UI.formModal({
      title: 'Void transaction ' + txn.txnNumber,
      subtitle: 'Voiding reverses the balance effect but keeps the record for audit.',
      submitLabel: 'Void transaction', size: 'md', columns: 1,
      notice: 'Historic financial records are never silently changed. The transaction remains visible, marked as voided.',
      fields: [{ name: 'reason', label: 'Reason for voiding', type: 'textarea', required: true, full: true, rows: 3 }],
      onSubmit: function (values) {
        return Finance.voidTransaction(txn.id, values.reason).then(function () {
          GOMS.UI.success('Transaction ' + txn.txnNumber + ' has been voided.');
          GOMS.App.refresh();
        });
      }
    });
  };

  /* ======================================================================
   * MODULE: INCOME
   * ==================================================================== */

  GOMS.modules.income = {
    title: 'Income', icon: '📈', perm: 'income:view',
    render: function (host) {
      var UI = GOMS.UI;
      var rows = U.sortBy(DB.filter('transactions', function (t) { return t.type === 'income'; }), 'date', 'desc');
      var posted = rows.filter(function (t) { return t.status !== 'void'; });
      var fy = DB.financialYear();

      host.appendChild(UI.pageHeader({
        title: 'Income and revenue',
        subtitle: 'Every receipt of funds, posted against an account.',
        actions: [
          GOMS.Auth.can('income:create')
            ? UI.button('+ Record income', function () { Finance.transactionForm('income'); }, 'btn-primary') : null,
          UI.button('Income report', function () { GOMS.App.go('reports/income'); })
        ]
      }));

      host.appendChild(U.el('div', { class: 'kpi-grid' }, [
        UI.kpi({ label: 'Total income recorded', value: M.format(M.sum(posted, function (t) { return t.amountMinor; })), tone: 'ok' }),
        UI.kpi({ label: 'This financial year', value: M.format(Finance.totalIncome({ from: fy.start, to: fy.end })), tone: 'info', note: fy.label }),
        UI.kpi({ label: 'This month', value: M.format(Finance.totalIncome({ from: D.startOfMonth(), to: D.endOfMonth() })), tone: 'info' }),
        UI.kpi({ label: 'Entries', value: String(posted.length), note: rows.length - posted.length + ' voided' })
      ]));

      host.appendChild(UI.dataTable({
        id: 'income-table', module: 'income', title: 'income entries',
        rows: rows,
        columns: transactionColumns('income'),
        searchFields: ['txnNumber', 'description', 'source', 'category', 'reference', 'receiptNumber',
          function (t) { return DB.accountName(t.accountId); }],
        filters: [periodFilter(), accountFilter(), categoryFilter('income'),
          { key: 'status', label: 'Status', allLabel: 'All statuses',
            options: [{ value: 'posted', label: 'Posted' }, { value: 'void', label: 'Voided' }] }],
        sort: { key: 'date', dir: 'desc' },
        rowClass: function (t) { return t.status === 'void' ? 'row-void' : ''; },
        rowActions: transactionActions('income'),
        onRowClick: function (t) { Finance.transactionDetail(t); },
        exportName: 'income',
        onPrint: function (filtered) { Finance.printTransactionRegister('income', filtered); },
        footer: function (list) {
          var total = M.sum(list.filter(function (t) { return t.status !== 'void'; }), function (t) { return t.amountMinor; });
          return [{ text: 'Total (posted only)', colspan: 6 }, { text: M.format(total), align: 'right' },
            { text: '' }, { text: '' }];
        },
        empty: {
          icon: '📈', title: 'No income recorded yet',
          message: 'Record incoming funds so account balances, reports and the dashboard stay accurate.',
          actionLabel: GOMS.Auth.can('income:create') ? '+ Record income' : null,
          onAction: function () { Finance.transactionForm('income'); }
        }
      }));
    }
  };

  /* ======================================================================
   * MODULE: EXPENSES
   * ==================================================================== */

  GOMS.modules.expenses = {
    title: 'Expenses', icon: '📉', perm: 'expenses:view',
    render: function (host) {
      var UI = GOMS.UI;
      var rows = U.sortBy(DB.filter('transactions', function (t) { return t.type === 'expense'; }), 'date', 'desc');
      var posted = rows.filter(function (t) { return t.status !== 'void'; });
      var fy = DB.financialYear();

      host.appendChild(UI.pageHeader({
        title: 'Expenditure',
        subtitle: 'Every payment out, charged to an account and a budget category.',
        actions: [
          GOMS.Auth.can('expenses:create')
            ? UI.button('+ Record expense', function () { Finance.transactionForm('expense'); }, 'btn-primary') : null,
          UI.button('Expense report', function () { GOMS.App.go('reports/expense'); })
        ]
      }));

      host.appendChild(U.el('div', { class: 'kpi-grid' }, [
        UI.kpi({ label: 'Total expenditure', value: M.format(M.sum(posted, function (t) { return t.amountMinor; })), tone: 'danger' }),
        UI.kpi({ label: 'This financial year', value: M.format(Finance.totalExpense({ from: fy.start, to: fy.end })), tone: 'info', note: fy.label }),
        UI.kpi({ label: 'This month', value: M.format(Finance.totalExpense({ from: D.startOfMonth(), to: D.endOfMonth() })), tone: 'info' }),
        UI.kpi({ label: 'Entries', value: String(posted.length), note: rows.length - posted.length + ' voided' })
      ]));

      host.appendChild(UI.dataTable({
        id: 'expense-table', module: 'expenses', title: 'expense entries',
        rows: rows,
        columns: transactionColumns('expense'),
        searchFields: ['txnNumber', 'description', 'payeeName', 'category', 'reference', 'invoiceNumber', 'project',
          function (t) { return DB.accountName(t.accountId); }, function (t) { return DB.vendorName(t.vendorId); }],
        filters: [periodFilter(), accountFilter(), categoryFilter('expense'),
          { key: 'department', label: 'Department', allLabel: 'All departments', options: DB.departments() },
          { key: 'status', label: 'Status', allLabel: 'All statuses',
            options: [{ value: 'posted', label: 'Posted' }, { value: 'void', label: 'Voided' }] }],
        sort: { key: 'date', dir: 'desc' },
        rowClass: function (t) { return t.status === 'void' ? 'row-void' : ''; },
        rowActions: transactionActions('expenses'),
        onRowClick: function (t) { Finance.transactionDetail(t); },
        exportName: 'expenses',
        onPrint: function (filtered) { Finance.printTransactionRegister('expense', filtered); },
        footer: function (list) {
          var total = M.sum(list.filter(function (t) { return t.status !== 'void'; }), function (t) { return t.amountMinor; });
          return [{ text: 'Total (posted only)', colspan: 6 }, { text: M.format(total), align: 'right' },
            { text: '' }, { text: '' }];
        },
        empty: {
          icon: '📉', title: 'No expenses recorded yet',
          message: 'Record expenditure to track account balances and budget utilisation.',
          actionLabel: GOMS.Auth.can('expenses:create') ? '+ Record expense' : null,
          onAction: function () { Finance.transactionForm('expense'); }
        }
      }));
    }
  };

  /** Printable register of transactions (used by the Print button on tables). */
  Finance.printTransactionRegister = function (type, rows) {
    var Doc = GOMS.Doc;
    var isIncome = type === 'income';
    var posted = rows.filter(function (t) { return t.status !== 'void'; });
    var html = Doc.render({
      title: (isIncome ? 'Income' : 'Expenditure') + ' Register',
      refLeft: 'Entries: ' + rows.length,
      refRight: 'Printed: ' + D.format(D.today()),
      bodyHtml: Doc.table({
        columns: ['Transaction ID', 'Date', 'Description', isIncome ? 'Source' : 'Payee', 'Category', 'Account',
          { label: 'Amount', num: true }, 'Status'],
        rows: rows.map(function (t) {
          return [t.txnNumber, D.format(t.date), t.description,
            isIncome ? (t.source || '') : (t.payeeName || DB.vendorName(t.vendorId) || ''),
            t.category, DB.accountName(t.accountId),
            { num: M.format(t.amountMinor) }, t.status === 'void' ? 'VOID' : 'Posted'];
        }),
        totals: ['', '', '', '', '', 'TOTAL (posted)',
          { num: M.format(M.sum(posted, function (t) { return t.amountMinor; })) }, ''],
        emptyText: 'No transactions to display.'
      }),
      signatures: [{ role: 'Prepared by', name: (GOMS.Auth.currentUser() || {}).fullName || '' },
        { role: 'Verified by', name: '' }],
      documentRef: (isIncome ? 'INC' : 'EXP') + '/REG/' + D.today()
    });
    GOMS.UI.previewDocument({
      title: (isIncome ? 'Income' : 'Expenditure') + ' register',
      html: html,
      audit: { module: isIncome ? 'income' : 'expenses', text: 'Printed ' + type + ' register (' + rows.length + ' rows)' }
    });
  };

  /* ======================================================================
   * MODULE: PAYMENTS
   * ==================================================================== */

  function paymentForm(existing) {
    var UI = GOMS.UI;
    var isNew = !existing;
    var editable = isNew || ['Draft', 'Submitted'].indexOf(existing.status) !== -1 || GOMS.Auth.isAdmin();
    if (!editable) {
      UI.error('A payment request can only be edited while it is in Draft or Submitted status.', 'Locked');
      return;
    }

    return UI.formModal({
      title: isNew ? 'New payment request' : 'Edit ' + existing.paymentNumber,
      subtitle: 'Payment requests move through review and approval before they are paid.',
      submitLabel: isNew ? 'Create request' : 'Save changes',
      values: existing || {
        date: D.today(), status: 'Draft', department: DB.settings().deptName,
        requestedBy: (GOMS.Auth.currentUser() || {}).fullName || '',
        accountId: (DB.accountOptions()[0] || {}).value
      },
      fields: [
        { name: 'paymentNumber', label: 'Payment request number', type: 'text',
          readonly: !GOMS.Auth.isAdmin(), placeholder: isNew ? 'Generated automatically' : '' },
        { name: 'date', label: 'Date of request', type: 'date', required: true },
        { name: 'department', label: 'Requesting department', type: 'select', required: true,
          options: DB.departments(), placeholder: 'Select a department' },
        { name: 'vendorId', label: 'Payee (registered vendor)', type: 'select',
          options: DB.vendorOptions(), placeholder: 'Not a registered vendor' },
        { name: 'payeeName', label: 'Payee name', type: 'text', required: true,
          help: 'Required even when a vendor is selected, so the voucher always prints a payee.' },
        { name: 'amountMinor', label: 'Amount', type: 'money', required: true, positive: true },
        { name: 'accountId', label: 'Account to be charged', type: 'select', required: true,
          options: DB.accountOptions(), placeholder: 'Select an account' },
        { name: 'budgetCategory', label: 'Budget category', type: 'select', required: true,
          options: DB.categoryNames('expense'), placeholder: 'Select a category' },
        { name: 'description', label: 'Description / purpose', type: 'text', required: true, full: true },
        { name: 'requestedBy', label: 'Requested by', type: 'text', required: true },
        { name: 'reviewedBy', label: 'Reviewed by', type: 'text' },
        { name: 'approvedBy', label: 'Approved by', type: 'text' },
        { name: 'referenceNumber', label: 'Reference number', type: 'text', placeholder: 'Cheque or transfer reference' },
        { name: 'notes', label: 'Notes', type: 'textarea', full: true, rows: 3 },
        { name: 'attachment', label: 'Supporting document', type: 'file', full: true,
          accept: 'image/*,application/pdf', maxSize: 2 * 1024 * 1024 }
      ],
      onSubmit: function (v) {
        var record = existing ? Object.assign({}, existing) : {
          id: U.uid('pay'), status: 'Draft', history: [], expenseTxnId: null, paymentDate: null
        };
        if (!record.paymentNumber) {
          record.paymentNumber = DB.nextNumber('payment', { store: 'payments', field: 'paymentNumber' });
        }
        if (v.paymentNumber && v.paymentNumber !== record.paymentNumber) {
          if (DB.numberExists('payments', 'paymentNumber', v.paymentNumber, record.id)) {
            throw new Error('Payment number ' + v.paymentNumber + ' is already in use.');
          }
          record.paymentNumber = v.paymentNumber;
        }
        Object.assign(record, {
          date: v.date, department: v.department, vendorId: v.vendorId || null,
          payeeName: v.payeeName, amountMinor: v.amountMinor, accountId: v.accountId,
          budgetCategory: v.budgetCategory, description: v.description,
          requestedBy: v.requestedBy, reviewedBy: v.reviewedBy, approvedBy: v.approvedBy,
          referenceNumber: v.referenceNumber, notes: v.notes,
          attachment: v.attachment || record.attachment || null
        });
        if (isNew) Workflow.push(record, null, 'Draft', 'Payment request created');

        return DB.put('payments', record).then(function (saved) {
          GOMS.Audit.log(isNew ? 'payment.create' : 'payment.edit', 'payments', saved.id,
            (isNew ? 'Created' : 'Updated') + ' payment request ' + saved.paymentNumber +
            ' for ' + M.format(saved.amountMinor) + ' to ' + saved.payeeName);
          UI.success('Payment request ' + saved.paymentNumber + ' saved.');
          GOMS.App.refresh();
        });
      }
    });
  }

  /** Mark a payment as paid and optionally post the matching expense. */
  function markPaid(payment) {
    var UI = GOMS.UI;
    if (payment.expenseTxnId && DB.get('transactions', payment.expenseTxnId)) {
      UI.error('This payment has already been posted as expense ' +
        DB.get('transactions', payment.expenseTxnId).txnNumber + '.', 'Already posted');
      return;
    }
    if (payment.status !== 'Approved') {
      UI.error('Only approved payment requests can be marked as paid.', 'Not approved');
      return;
    }

    return UI.formModal({
      title: 'Mark ' + payment.paymentNumber + ' as paid',
      subtitle: M.format(payment.amountMinor) + ' to ' + payment.payeeName,
      submitLabel: 'Confirm payment',
      values: {
        paymentDate: D.today(),
        referenceNumber: payment.referenceNumber || '',
        paymentMethod: 'Bank Transfer',
        createExpense: true
      },
      fields: [
        { name: 'paymentDate', label: 'Payment date', type: 'date', required: true },
        { name: 'paymentMethod', label: 'Payment method', type: 'select', required: true, options: Finance.PAYMENT_METHODS },
        { name: 'referenceNumber', label: 'Payment reference', type: 'text',
          placeholder: 'Cheque number or transfer reference' },
        { name: 'createExpense', label: 'Create the matching expense transaction automatically', type: 'checkbox', full: true,
          help: 'Recommended. The expense is charged to ' + DB.accountName(payment.accountId) +
            ' and will reduce that balance by ' + M.format(payment.amountMinor) + '.' },
        { name: 'comment', label: 'Comment', type: 'textarea', full: true, rows: 2 }
      ],
      onSubmit: function (v) {
        var fresh = DB.get('payments', payment.id);
        if (!fresh) throw new Error('This payment request no longer exists.');
        if (fresh.expenseTxnId) throw new Error('This payment has already been posted.');

        var chain = Promise.resolve(null);
        if (v.createExpense) {
          chain = Finance.saveTransaction({
            type: 'expense',
            date: v.paymentDate,
            accountId: fresh.accountId,
            amountMinor: fresh.amountMinor,
            description: fresh.description,
            category: fresh.budgetCategory,
            vendorId: fresh.vendorId,
            payeeName: fresh.payeeName,
            department: fresh.department,
            paymentMethod: v.paymentMethod,
            reference: v.referenceNumber || fresh.paymentNumber,
            approvedBy: fresh.approvedBy,
            notes: 'Posted from payment request ' + fresh.paymentNumber,
            attachment: fresh.attachment,
            allowDuplicate: true
          });
        }

        return chain.then(function (txn) {
          var from = fresh.status;
          fresh.status = 'Paid';
          fresh.paymentDate = v.paymentDate;
          fresh.paymentMethod = v.paymentMethod;
          fresh.referenceNumber = v.referenceNumber || fresh.referenceNumber;
          fresh.expenseTxnId = txn ? txn.id : null;
          Workflow.push(fresh, from, 'Paid',
            (txn ? 'Expense ' + txn.txnNumber + ' posted. ' : 'No expense posted. ') + (v.comment || ''));
          return DB.put('payments', fresh).then(function (saved) {
            if (txn) {
              txn.paymentId = saved.id;
              return DB.put('transactions', txn).then(function () { return saved; });
            }
            return saved;
          });
        }).then(function (saved) {
          GOMS.Audit.log('payment.paid', 'payments', saved.id,
            'Payment ' + saved.paymentNumber + ' of ' + M.format(saved.amountMinor) +
            ' marked paid' + (saved.expenseTxnId ? ' and posted as an expense' : ''));
          UI.success('Payment ' + saved.paymentNumber + ' marked as paid.' +
            (saved.expenseTxnId ? ' Expense posted; ' + DB.accountName(saved.accountId) + ' balance is now ' +
              M.format(Finance.accountBalance(saved.accountId)) + '.' : ''));
          GOMS.App.refresh();
        });
      }
    });
  }

  function paymentDetail(payment) {
    var UI = GOMS.UI;
    var actions = [];
    var expense = payment.expenseTxnId ? DB.get('transactions', payment.expenseTxnId) : null;

    function act(label, to, opts) {
      actions.push(UI.button(label, function () {
        modal.close();
        Workflow.advance(Object.assign({
          record: payment, store: 'payments', module: 'payments', to: to,
          label: 'Payment ' + payment.paymentNumber
        }, opts || {}));
      }, opts && opts.variant));
    }

    if (GOMS.Auth.can('payments:edit') && payment.status === 'Draft') act('Submit', 'Submitted');
    if (GOMS.Auth.can('payments:approve') && payment.status === 'Submitted') act('Begin review', 'Under Review');
    if (GOMS.Auth.can('payments:approve') && ['Submitted', 'Under Review'].indexOf(payment.status) !== -1) {
      act('Approve', 'Approved', { variant: 'btn-ok', beforeSave: function (r) {
        r.approvedBy = (GOMS.Auth.currentUser() || {}).fullName || r.approvedBy; } });
      act('Reject', 'Rejected', { variant: 'btn-danger', commentRequired: true, commentLabel: 'Reason for rejection' });
    }
    if (GOMS.Auth.can('payments:edit') && payment.status === 'Approved') {
      actions.push(UI.button('Mark as paid', function () { modal.close(); markPaid(payment); }, 'btn-primary'));
    }
    if (GOMS.Auth.can('payments:edit') && ['Draft', 'Submitted', 'Under Review', 'Approved'].indexOf(payment.status) !== -1) {
      act('Cancel request', 'Cancelled', { variant: 'btn-danger', commentRequired: true, commentLabel: 'Reason for cancellation' });
    }
    if (GOMS.Auth.can('payments:print')) {
      actions.push(UI.button('Print voucher', function () { printPaymentVoucher(payment); }));
    }

    var modal = UI.detail({
      title: 'Payment request ' + payment.paymentNumber,
      subtitle: M.format(payment.amountMinor) + ' · ' + payment.payeeName + ' · ' + payment.status,
      actions: actions,
      sections: [
        { items: [
          { label: 'Status', node: UI.badge(payment.status) },
          { label: 'Date of request', value: D.format(payment.date) },
          { label: 'Requesting department', value: payment.department },
          { label: 'Payee', value: payment.payeeName },
          { label: 'Registered vendor', value: DB.vendorName(payment.vendorId) },
          { label: 'Amount', value: M.format(payment.amountMinor) },
          { label: 'Amount in words', value: M.inWords(payment.amountMinor), block: true },
          { label: 'Account to charge', value: DB.accountName(payment.accountId) },
          { label: 'Budget category', value: payment.budgetCategory },
          { label: 'Description', value: payment.description, block: true },
          { label: 'Requested by', value: payment.requestedBy },
          { label: 'Reviewed by', value: payment.reviewedBy },
          { label: 'Approved by', value: payment.approvedBy },
          { label: 'Payment date', value: payment.paymentDate ? D.format(payment.paymentDate) : null },
          { label: 'Reference', value: payment.referenceNumber },
          { label: 'Posted expense', node: expense
            ? U.el('button', { class: 'btn btn-sm', type: 'button', text: expense.txnNumber,
                onclick: function () { modal.close(); Finance.transactionDetail(expense); } })
            : U.el('span', { class: 'muted', text: 'Not yet posted' }) },
          { label: 'Notes', value: payment.notes, block: true },
          payment.attachment ? { label: 'Supporting document',
            node: U.el('a', { href: payment.attachment.dataUrl, download: payment.attachment.name,
              class: 'btn btn-sm', text: 'Download ' + U.truncate(payment.attachment.name, 28) }) } : null
        ] },
        { title: 'Approval history', node: UI.timeline(Workflow.timelineEntries(payment)) }
      ]
    });
  }

  function printPaymentVoucher(payment) {
    var Doc = GOMS.Doc;
    var html = Doc.render({
      title: 'Payment Request Voucher',
      documentRef: payment.paymentNumber,
      refLeft: 'Request No: ' + payment.paymentNumber,
      refRight: 'Date: ' + D.format(payment.date),
      fields: [
        ['Requesting Dept', payment.department],
        ['Payee', payment.payeeName],
        ['Account', DB.accountName(payment.accountId)],
        ['Budget Category', payment.budgetCategory],
        ['Status', payment.status]
      ],
      bodyHtml:
        '<div class="doc-section-title">Particulars</div>' +
        '<div class="doc-body">' + U.escLines(payment.description) + '</div>' +
        Doc.table({
          columns: ['Description', { label: 'Amount', num: true }],
          rows: [[payment.description, { num: M.format(payment.amountMinor) }]],
          totals: ['TOTAL', { num: M.format(payment.amountMinor) }]
        }) +
        '<p style="margin-top:8px"><strong>Amount in words:</strong> ' + U.esc(M.inWords(payment.amountMinor)) + '</p>' +
        (payment.notes ? '<div class="doc-note">' + U.escLines(payment.notes) + '</div>' : ''),
      signatures: [
        { role: 'Requested by', name: payment.requestedBy, date: D.format(payment.date) },
        { role: 'Reviewed by', name: payment.reviewedBy },
        { role: 'Approved by', name: payment.approvedBy },
        { role: 'Received by', name: payment.payeeName }
      ],
      watermark: ['Draft', 'Rejected', 'Cancelled'].indexOf(payment.status) !== -1 ? payment.status : null
    });
    GOMS.UI.previewDocument({
      title: 'Payment voucher ' + payment.paymentNumber,
      html: html,
      audit: { module: 'payments', id: payment.id, text: 'Printed payment voucher ' + payment.paymentNumber }
    });
  }

  GOMS.modules.payments = {
    title: 'Payments', icon: '💳', perm: 'payments:view',
    render: function (host) {
      var UI = GOMS.UI;
      var rows = U.sortBy(DB.all('payments'), 'date', 'desc');
      var pending = rows.filter(function (p) { return ['Draft', 'Submitted', 'Under Review', 'Approved'].indexOf(p.status) !== -1; });
      var awaitingApproval = rows.filter(function (p) { return ['Submitted', 'Under Review'].indexOf(p.status) !== -1; });
      var paid = rows.filter(function (p) { return p.status === 'Paid'; });

      host.appendChild(UI.pageHeader({
        title: 'Payment requests',
        subtitle: 'Draft → Submitted → Under Review → Approved → Paid. Approved payments post straight to the ledger.',
        actions: [GOMS.Auth.can('payments:create')
          ? UI.button('+ New payment request', function () { paymentForm(null); }, 'btn-primary') : null]
      }));

      host.appendChild(U.el('div', { class: 'kpi-grid' }, [
        UI.kpi({ label: 'Outstanding obligations', value: M.format(M.sum(pending, function (p) { return p.amountMinor; })),
          tone: 'warn', note: U.pluralise(pending.length, 'open request') }),
        UI.kpi({ label: 'Awaiting approval', value: String(awaitingApproval.length), tone: 'accent',
          note: M.format(M.sum(awaitingApproval, function (p) { return p.amountMinor; })) }),
        UI.kpi({ label: 'Paid to date', value: M.format(M.sum(paid, function (p) { return p.amountMinor; })),
          tone: 'ok', note: U.pluralise(paid.length, 'payment') }),
        UI.kpi({ label: 'Requests', value: String(rows.length) })
      ]));

      host.appendChild(UI.dataTable({
        id: 'payments-table', module: 'payments', title: 'payment requests',
        rows: rows,
        searchFields: ['paymentNumber', 'payeeName', 'description', 'department', 'referenceNumber', 'budgetCategory'],
        filters: [
          { key: 'status', label: 'Status', allLabel: 'All statuses', options: Finance.PAYMENT_STATUSES },
          { key: 'department', label: 'Department', allLabel: 'All departments', options: DB.departments() },
          periodFilter()
        ],
        sort: { key: 'date', dir: 'desc' },
        columns: [
          { key: 'paymentNumber', label: 'Request No.', sortable: true, class: 'mono', width: '140px' },
          { key: 'date', label: 'Date', sortable: true, width: '105px',
            value: function (p) { return D.format(p.date); }, sortValue: function (p) { return p.date; } },
          { key: 'payeeName', label: 'Payee', sortable: true },
          { key: 'description', label: 'Description' },
          { key: 'department', label: 'Department', sortable: true },
          { key: 'amountMinor', label: 'Amount', sortable: true, align: 'right',
            value: function (p) { return M.format(p.amountMinor); },
            sortValue: function (p) { return M.safe(p.amountMinor); },
            csv: function (p) { return M.plain(p.amountMinor); } },
          { key: 'status', label: 'Status', sortable: true, width: '110px',
            node: function (p) { return UI.badge(p.status); }, csv: function (p) { return p.status; } },
          { key: '_actions', label: 'Actions' }
        ],
        rowActions: [
          { label: 'View', onClick: paymentDetail },
          { label: 'Edit', perm: 'payments:edit',
            when: function (p) { return ['Draft', 'Submitted'].indexOf(p.status) !== -1; },
            onClick: function (p) { paymentForm(p); } },
          { label: 'Pay', perm: 'payments:edit', when: function (p) { return p.status === 'Approved'; },
            onClick: markPaid },
          { label: 'Print', perm: 'payments:print', onClick: printPaymentVoucher },
          { label: 'Delete', perm: 'payments:delete',
            when: function (p) { return p.status === 'Draft' || p.status === 'Cancelled'; }, danger: true,
            onClick: function (p) {
              UI.confirmDelete('payment request', 'Request ' + p.paymentNumber + ' will be removed.')
                .then(function (ok) {
                  if (!ok) return;
                  DB.remove('payments', p.id).then(function () {
                    GOMS.Audit.log('payment.delete', 'payments', p.id, 'Deleted payment request ' + p.paymentNumber);
                    UI.success('Payment request deleted.');
                    GOMS.App.refresh();
                  });
                });
            } }
        ],
        onRowClick: paymentDetail,
        exportName: 'payment-requests',
        footer: function (list) {
          return [{ text: 'Total of listed requests', colspan: 5 },
            { text: M.format(M.sum(list, function (p) { return p.amountMinor; })), align: 'right' },
            { text: '' }, { text: '' }];
        },
        empty: {
          icon: '💳', title: 'No payment requests yet',
          message: 'Raise a payment request to route expenditure through review and approval before it is paid.',
          actionLabel: GOMS.Auth.can('payments:create') ? '+ New payment request' : null,
          onAction: function () { paymentForm(null); }
        }
      }));
    }
  };

  Finance.paymentForm = paymentForm;

  /* ======================================================================
   * MODULE: RECEIPTS
   * ==================================================================== */

  function receiptForm(incomeTxn) {
    var UI = GOMS.UI;
    var incomeOptions = DB.filter('transactions', function (t) {
      return t.type === 'income' && t.status !== 'void' &&
        !DB.find('receipts', function (r) { return r.transactionId === t.id; });
    }).map(function (t) {
      return { value: t.id, label: t.txnNumber + ' — ' + M.format(t.amountMinor) + ' — ' + U.truncate(t.description, 40) };
    });

    var mode = incomeTxn ? 'existing' : (incomeOptions.length ? 'choose' : 'new');

    var fields = [
      { name: 'receiptNumber', label: 'Receipt number', type: 'text',
        readonly: !GOMS.Auth.isAdmin(), placeholder: 'Generated automatically' },
      { name: 'date', label: 'Date', type: 'date', required: true },
      { name: 'receivedFrom', label: 'Received from', type: 'text', required: true },
      { name: 'amountMinor', label: 'Amount', type: 'money', required: true, positive: true,
        readonly: !!incomeTxn },
      { name: 'paymentMethod', label: 'Payment method', type: 'select', required: true, options: Finance.PAYMENT_METHODS },
      { name: 'accountId', label: 'Account credited', type: 'select', required: true,
        options: DB.accountOptions(), placeholder: 'Select an account', disabled: !!incomeTxn },
      { name: 'description', label: 'Being payment for', type: 'text', required: true, full: true },
      { name: 'receivedBy', label: 'Received by', type: 'text', required: true },
      { name: 'notes', label: 'Notes', type: 'textarea', full: true, rows: 2 }
    ];

    if (!incomeTxn) {
      fields.splice(1, 0, {
        name: 'transactionId', label: 'Link to an existing income entry', type: 'select',
        options: incomeOptions, placeholder: 'Create a new income entry instead',
        full: true,
        help: incomeOptions.length
          ? 'Leave blank to record a new income transaction along with this receipt.'
          : 'No unreceipted income entries — a new income transaction will be created.'
      });
    }

    return UI.formModal({
      title: 'Issue receipt',
      subtitle: incomeTxn ? 'For income entry ' + incomeTxn.txnNumber : 'Receipts always correspond to a recorded income entry.',
      submitLabel: 'Issue receipt',
      values: incomeTxn ? {
        date: incomeTxn.date, receivedFrom: incomeTxn.source, amountMinor: incomeTxn.amountMinor,
        paymentMethod: incomeTxn.paymentMethod, accountId: incomeTxn.accountId,
        description: incomeTxn.description, receivedBy: (GOMS.Auth.currentUser() || {}).fullName || ''
      } : {
        date: D.today(), paymentMethod: 'Cash', accountId: (DB.accountOptions()[0] || {}).value,
        receivedBy: (GOMS.Auth.currentUser() || {}).fullName || ''
      },
      fields: fields,
      onSubmit: function (v) {
        var linkedId = incomeTxn ? incomeTxn.id : v.transactionId;
        var chain;

        if (linkedId) {
          var txn = DB.get('transactions', linkedId);
          if (!txn) throw new Error('The linked income entry no longer exists.');
          if (DB.find('receipts', function (r) { return r.transactionId === linkedId; })) {
            throw new Error('A receipt has already been issued for ' + txn.txnNumber + '.');
          }
          chain = Promise.resolve(txn);
        } else {
          chain = Finance.saveTransaction({
            type: 'income', date: v.date, accountId: v.accountId, amountMinor: v.amountMinor,
            description: v.description, category: 'Receipts and Fees', source: v.receivedFrom,
            paymentMethod: v.paymentMethod, notes: v.notes, allowDuplicate: true
          });
        }

        return chain.then(function (txn) {
          var receipt = {
            id: U.uid('rcp'),
            receiptNumber: v.receiptNumber && GOMS.Auth.isAdmin()
              ? v.receiptNumber : DB.nextNumber('receipt', { store: 'receipts', field: 'receiptNumber' }),
            date: v.date,
            receivedFrom: v.receivedFrom,
            amountMinor: M.safe(txn.amountMinor),
            paymentMethod: v.paymentMethod,
            accountId: txn.accountId,
            description: v.description,
            receivedBy: v.receivedBy,
            notes: v.notes,
            transactionId: txn.id
          };
          if (DB.numberExists('receipts', 'receiptNumber', receipt.receiptNumber, receipt.id)) {
            throw new Error('Receipt number ' + receipt.receiptNumber + ' is already in use.');
          }
          return DB.put('receipts', receipt).then(function (saved) {
            txn.receiptId = saved.id;
            txn.receiptNumber = saved.receiptNumber;
            return DB.put('transactions', txn).then(function () { return saved; });
          });
        }).then(function (saved) {
          GOMS.Audit.log('receipt.create', 'receipts', saved.id,
            'Issued receipt ' + saved.receiptNumber + ' for ' + M.format(saved.amountMinor) +
            ' received from ' + saved.receivedFrom);
          UI.success('Receipt ' + saved.receiptNumber + ' issued.');
          GOMS.App.refresh();
          printReceipt(saved);
        });
      }
    });
  }

  Finance.receiptForTransaction = function (txn) { return receiptForm(txn); };

  function printReceipt(receipt) {
    var Doc = GOMS.Doc;
    var settings = DB.settings();
    var html = Doc.render({
      title: 'Official Receipt',
      documentRef: receipt.receiptNumber,
      compact: true,
      bodyHtml:
        '<div class="doc-receipt">' +
        '<div class="doc-refline"><span><strong>Receipt No:</strong> ' + U.esc(receipt.receiptNumber) + '</span>' +
        '<span><strong>Date:</strong> ' + U.esc(D.format(receipt.date)) + '</span></div>' +
        '<table class="doc-fields"><tbody>' +
        '<tr><th>Received from</th><td>' + U.esc(receipt.receivedFrom) + '</td></tr>' +
        '<tr><th>Being payment for</th><td>' + U.esc(receipt.description) + '</td></tr>' +
        '<tr><th>Payment method</th><td>' + U.esc(receipt.paymentMethod) + '</td></tr>' +
        '<tr><th>Account credited</th><td>' + U.esc(DB.accountName(receipt.accountId)) + '</td></tr>' +
        '</tbody></table>' +
        '<div class="rcpt-amount">' + U.esc(M.format(receipt.amountMinor)) + '</div>' +
        '<p style="text-align:center;font-style:italic">' + U.esc(M.inWords(receipt.amountMinor)) + '</p>' +
        (receipt.notes ? '<div class="doc-note">' + U.escLines(receipt.notes) + '</div>' : '') +
        '<div class="doc-columns" style="margin-top:18px">' +
        '<div><div class="sig-line" style="border-bottom:1px solid #000;height:34px"></div>' +
        '<div class="sig-role" style="font-size:9.5pt;text-transform:uppercase;font-weight:700">Received by</div>' +
        '<div class="sig-name">' + U.esc(receipt.receivedBy) + '</div></div>' +
        '<div style="text-align:right"><div class="doc-stamp" style="margin-left:auto">Official stamp</div></div>' +
        '</div></div>',
      signatures: [],
      footerNote: settings.orgName + ' — this receipt is valid without alteration.'
    });
    GOMS.UI.previewDocument({
      title: 'Receipt ' + receipt.receiptNumber,
      html: html,
      audit: { module: 'receipts', id: receipt.id, text: 'Printed receipt ' + receipt.receiptNumber }
    });
  }

  GOMS.modules.receipts = {
    title: 'Receipts', icon: '🧾', perm: 'receipts:view',
    render: function (host) {
      var UI = GOMS.UI;
      var rows = U.sortBy(DB.all('receipts'), 'date', 'desc');

      host.appendChild(UI.pageHeader({
        title: 'Receipts',
        subtitle: 'Official receipts issued for money received. Each receipt is tied to one income entry.',
        actions: [GOMS.Auth.can('receipts:create')
          ? UI.button('+ Issue receipt', function () { receiptForm(null); }, 'btn-primary') : null]
      }));

      host.appendChild(UI.dataTable({
        id: 'receipts-table', module: 'receipts', title: 'receipts',
        rows: rows,
        searchFields: ['receiptNumber', 'receivedFrom', 'description', 'receivedBy'],
        filters: [periodFilter(), accountFilter(),
          { key: 'paymentMethod', label: 'Method', allLabel: 'All methods', options: Finance.PAYMENT_METHODS }],
        sort: { key: 'date', dir: 'desc' },
        columns: [
          { key: 'receiptNumber', label: 'Receipt No.', sortable: true, class: 'mono', width: '140px' },
          { key: 'date', label: 'Date', sortable: true, width: '105px',
            value: function (r) { return D.format(r.date); }, sortValue: function (r) { return r.date; } },
          { key: 'receivedFrom', label: 'Received from', sortable: true },
          { key: 'description', label: 'Being payment for' },
          { key: 'paymentMethod', label: 'Method', sortable: true, width: '110px' },
          { key: 'accountId', label: 'Account', value: function (r) { return DB.accountName(r.accountId); } },
          { key: 'amountMinor', label: 'Amount', sortable: true, align: 'right',
            value: function (r) { return M.format(r.amountMinor); },
            sortValue: function (r) { return M.safe(r.amountMinor); },
            csv: function (r) { return M.plain(r.amountMinor); } },
          { key: '_actions', label: 'Actions' }
        ],
        rowActions: [
          { label: 'Print', perm: 'receipts:print', onClick: printReceipt },
          { label: 'Entry', onClick: function (r) {
            var t = DB.get('transactions', r.transactionId);
            if (t) Finance.transactionDetail(t); else UI.error('The linked income entry no longer exists.');
          } },
          { label: 'Delete', perm: 'receipts:delete', danger: true, onClick: function (r) {
            UI.confirmDelete('receipt', 'Receipt ' + r.receiptNumber +
              ' will be removed. The linked income entry is not affected.').then(function (ok) {
              if (!ok) return;
              var t = DB.get('transactions', r.transactionId);
              if (t) { t.receiptId = null; DB.put('transactions', t); }
              DB.remove('receipts', r.id).then(function () {
                GOMS.Audit.log('receipt.delete', 'receipts', r.id, 'Deleted receipt ' + r.receiptNumber);
                UI.success('Receipt deleted.');
                GOMS.App.refresh();
              });
            });
          } }
        ],
        onRowClick: printReceipt,
        exportName: 'receipts',
        footer: function (list) {
          return [{ text: 'Total receipted', colspan: 6 },
            { text: M.format(M.sum(list, function (r) { return r.amountMinor; })), align: 'right' }, { text: '' }];
        },
        empty: {
          icon: '🧾', title: 'No receipts issued yet',
          message: 'Issue an official receipt whenever money is received. Receipts print on A4 with a signature and stamp area.',
          actionLabel: GOMS.Auth.can('receipts:create') ? '+ Issue receipt' : null,
          onAction: function () { receiptForm(null); }
        }
      }));
    }
  };

  /* ======================================================================
   * MODULE: BUDGETS
   * ==================================================================== */

  function budgetForm(existing) {
    var UI = GOMS.UI;
    var fy = DB.financialYear();
    var isNew = !existing;

    return UI.formModal({
      title: isNew ? 'New budget line' : 'Edit budget line',
      subtitle: 'Spending is matched to a budget by financial year, category and department.',
      submitLabel: isNew ? 'Create budget line' : 'Save changes',
      values: existing || {
        financialYear: fy.label, periodStart: fy.start, periodEnd: fy.end,
        department: 'All departments', status: 'Active'
      },
      fields: [
        { name: 'financialYear', label: 'Financial year', type: 'text', required: true,
          help: 'Label only, e.g. ' + fy.label + '. The dates below determine which expenses are counted.' },
        { name: 'department', label: 'Department', type: 'select', required: true,
          options: ['All departments'].concat(DB.departments()) },
        { name: 'category', label: 'Budget category', type: 'select', required: true,
          options: DB.categoryNames('expense'), placeholder: 'Select a category' },
        { name: 'allocatedMinor', label: 'Allocated amount', type: 'money', required: true, positive: true },
        { name: 'periodStart', label: 'Period start', type: 'date', required: true },
        { name: 'periodEnd', label: 'Period end', type: 'date', required: true,
          validate: function (value, all) {
            if (value && all.periodStart && value < all.periodStart) return 'The end date must be after the start date.';
            return null;
          } },
        { name: 'status', label: 'Status', type: 'select', required: true, options: ['Active', 'Closed'] },
        { name: 'notes', label: 'Notes', type: 'textarea', full: true, rows: 2 }
      ],
      onSubmit: function (v) {
        var clash = DB.find('budgets', function (b) {
          return b.id !== (existing && existing.id) && b.category === v.category &&
            b.department === v.department && b.financialYear === v.financialYear;
        });
        if (clash) {
          throw new Error('A budget line for "' + v.category + '" in ' + v.department +
            ' already exists for ' + v.financialYear + '. Edit that line instead.');
        }
        var record = Object.assign({}, existing || { id: U.uid('bud') }, {
          financialYear: v.financialYear, department: v.department, category: v.category,
          allocatedMinor: v.allocatedMinor, periodStart: v.periodStart, periodEnd: v.periodEnd,
          status: v.status, notes: v.notes
        });
        return DB.put('budgets', record).then(function (saved) {
          GOMS.Audit.log(isNew ? 'budget.create' : 'budget.edit', 'budgets', saved.id,
            (isNew ? 'Created' : 'Updated') + ' budget "' + saved.category + '" (' + saved.department +
            ', ' + saved.financialYear + ') allocated ' + M.format(saved.allocatedMinor));
          UI.success('Budget line saved.');
          GOMS.App.refresh();
        });
      }
    });
  }

  function budgetDetail(budget) {
    var UI = GOMS.UI;
    var status = Finance.budgetStatus(budget);
    var expenses = U.sortBy(Finance.budgetExpenses(budget), 'date', 'desc');

    var table = UI.dataTable({
      id: 'budget-exp-' + budget.id, title: 'charged expenses', pageSize: 10, stackable: false,
      rows: expenses,
      searchFields: ['txnNumber', 'description', 'payeeName'],
      columns: [
        { key: 'date', label: 'Date', sortable: true, value: function (t) { return D.format(t.date); }, sortValue: function (t) { return t.date; } },
        { key: 'txnNumber', label: 'Transaction', class: 'mono' },
        { key: 'description', label: 'Description' },
        { key: 'department', label: 'Department' },
        { key: 'amountMinor', label: 'Amount', align: 'right', sortable: true,
          value: function (t) { return M.format(t.amountMinor); }, sortValue: function (t) { return M.safe(t.amountMinor); } }
      ],
      empty: { icon: '💷', title: 'Nothing charged yet', message: 'No expenses have been charged to this budget line.' }
    });

    UI.detail({
      title: 'Budget: ' + budget.category,
      subtitle: budget.department + ' · ' + budget.financialYear,
      size: 'xl',
      actions: [
        GOMS.Auth.can('budgets:edit') ? UI.button('Edit', function () { budgetForm(budget); }) : null,
        GOMS.Auth.can('budgets:print') ? UI.button('Print', function () { printBudgetReport([budget]); }) : null
      ].filter(Boolean),
      sections: [
        { items: [
          { label: 'Allocated', value: M.format(status.allocatedMinor) },
          { label: 'Spent', value: M.format(status.spentMinor) },
          { label: 'Remaining', value: M.format(status.remainingMinor) },
          { label: 'Utilisation', node: U.el('div', {}, [
            U.el('div', { class: 'num', text: status.percent.toFixed(1) + '% — ' + status.label }),
            GOMS.Charts.progressBar(status.percent,
              status.level === 'over' ? 'danger' : status.level === 'warning' ? 'warn' : status.level === 'attention' ? 'attention' : '')
          ]) },
          { label: 'Period', value: D.format(budget.periodStart) + ' to ' + D.format(budget.periodEnd) },
          { label: 'Status', node: UI.badge(budget.status) },
          { label: 'Notes', value: budget.notes, block: true }
        ] },
        { title: 'Expenses charged to this line (' + expenses.length + ')', node: table }
      ]
    });
  }

  function printBudgetReport(budgets) {
    var Doc = GOMS.Doc;
    var totals = Finance.budgetTotals(budgets);
    var html = Doc.render({
      title: 'Budget Utilisation Report',
      refLeft: 'Financial year: ' + DB.financialYear().label,
      refRight: 'Printed: ' + D.format(D.today()),
      bodyHtml:
        Doc.summary([
          { label: 'Total allocated', value: M.format(totals.allocatedMinor) },
          { label: 'Total spent', value: M.format(totals.spentMinor) },
          { label: 'Total remaining', value: M.format(totals.remainingMinor) },
          { label: 'Utilisation', value: M.percent(totals.spentMinor, totals.allocatedMinor).toFixed(1) + '%' }
        ]) +
        Doc.table({
          columns: ['Category', 'Department', 'Year', { label: 'Allocated', num: true },
            { label: 'Spent', num: true }, { label: 'Remaining', num: true }, { label: 'Used', num: true }, 'Level'],
          rows: budgets.map(function (b) {
            var s = Finance.budgetStatus(b);
            return [b.category, b.department, b.financialYear,
              { num: M.format(s.allocatedMinor) }, { num: M.format(s.spentMinor) },
              { num: M.format(s.remainingMinor) }, { num: s.percent.toFixed(1) + '%' }, s.label];
          }),
          totals: ['TOTAL', '', '', { num: M.format(totals.allocatedMinor) },
            { num: M.format(totals.spentMinor) }, { num: M.format(totals.remainingMinor) },
            { num: M.percent(totals.spentMinor, totals.allocatedMinor).toFixed(1) + '%' }, ''],
          emptyText: 'No budget lines defined.'
        }),
      signatures: [{ role: 'Prepared by', name: (GOMS.Auth.currentUser() || {}).fullName || '' },
        { role: 'Head of Finance', name: '' }],
      documentRef: 'BUD/REP/' + D.today()
    });
    GOMS.UI.previewDocument({
      title: 'Budget report', html: html,
      audit: { module: 'budgets', text: 'Printed budget utilisation report' }
    });
  }

  GOMS.modules.budgets = {
    title: 'Budgets', icon: '📊', perm: 'budgets:view',
    render: function (host) {
      var UI = GOMS.UI;
      var budgets = U.sortBy(DB.all('budgets'), 'category');
      var totals = Finance.budgetTotals(budgets);
      var thresholds = DB.settings().budgetThresholds || { attention: 75, warning: 90 };

      host.appendChild(UI.pageHeader({
        title: 'Budgets',
        subtitle: 'Allocations by category and department. Spend is calculated live from posted expenses.',
        actions: [
          GOMS.Auth.can('budgets:create') ? UI.button('+ New budget line', function () { budgetForm(null); }, 'btn-primary') : null,
          budgets.length && GOMS.Auth.can('budgets:print') ? UI.button('Print report', function () { printBudgetReport(budgets); }) : null
        ]
      }));

      if (!budgets.length) {
        host.appendChild(UI.empty({
          icon: '📊', title: 'No budget lines defined',
          message: 'Define allocations per category and department so expenditure can be monitored against them. ' +
            'Warnings appear at ' + thresholds.attention + '% and ' + thresholds.warning + '% utilisation.',
          actionLabel: GOMS.Auth.can('budgets:create') ? '+ New budget line' : null,
          onAction: function () { budgetForm(null); }
        }));
        return;
      }

      var over = budgets.filter(function (b) { return Finance.budgetStatus(b).level === 'over'; });
      host.appendChild(U.el('div', { class: 'kpi-grid' }, [
        UI.kpi({ label: 'Total allocated', value: M.format(totals.allocatedMinor), tone: 'info' }),
        UI.kpi({ label: 'Total spent', value: M.format(totals.spentMinor), tone: 'danger' }),
        UI.kpi({ label: 'Available budget', value: M.format(totals.remainingMinor),
          tone: totals.remainingMinor < 0 ? 'danger' : 'ok' }),
        UI.kpi({ label: 'Overall utilisation',
          value: M.percent(totals.spentMinor, totals.allocatedMinor).toFixed(1) + '%',
          tone: over.length ? 'danger' : 'accent',
          note: over.length ? U.pluralise(over.length, 'line') + ' over budget' : 'All lines within allocation' })
      ]));

      var chartHost = U.el('div');
      host.appendChild(UI.panel('Budget utilisation', chartHost));
      GOMS.Charts.render(chartHost, {
        type: 'hbar',
        title: 'Budget utilisation by category',
        labels: budgets.map(function (b) { return b.category + ' (' + (b.department === 'All departments' ? 'All' : b.department) + ')'; }),
        series: [{ name: 'Spent', data: budgets.map(function (b) { return M.safe(Finance.budgetStatus(b).spentMinor); }) }],
        format: function (v) { return M.compact(v); },
        legend: false,
        height: 180
      });

      host.appendChild(UI.dataTable({
        id: 'budgets-table', module: 'budgets', title: 'budget lines',
        rows: budgets,
        searchFields: ['category', 'department', 'financialYear', 'notes'],
        filters: [
          { key: 'department', label: 'Department', allLabel: 'All departments',
            options: U.unique(budgets.map(function (b) { return b.department; })) },
          { key: 'financialYear', label: 'Year', allLabel: 'All years',
            options: U.unique(budgets.map(function (b) { return b.financialYear; })) },
          { key: '_level', label: 'Level', allLabel: 'All levels',
            options: [{ value: 'ok', label: 'On track' }, { value: 'attention', label: 'Attention' },
              { value: 'warning', label: 'Warning' }, { value: 'over', label: 'Over budget' }],
            match: function (b, v) { return Finance.budgetStatus(b).level === v; } }
        ],
        sort: { key: 'category', dir: 'asc' },
        columns: [
          { key: 'category', label: 'Category', sortable: true },
          { key: 'department', label: 'Department', sortable: true },
          { key: 'financialYear', label: 'Year', sortable: true, width: '90px' },
          { key: 'allocatedMinor', label: 'Allocated', align: 'right', sortable: true,
            value: function (b) { return M.format(b.allocatedMinor); },
            sortValue: function (b) { return M.safe(b.allocatedMinor); },
            csv: function (b) { return M.plain(b.allocatedMinor); } },
          { key: '_spent', label: 'Spent', align: 'right', sortable: true,
            value: function (b) { return M.format(Finance.budgetStatus(b).spentMinor); },
            sortValue: function (b) { return Finance.budgetStatus(b).spentMinor; },
            csv: function (b) { return M.plain(Finance.budgetStatus(b).spentMinor); } },
          { key: '_remaining', label: 'Remaining', align: 'right', sortable: true,
            node: function (b) {
              var s = Finance.budgetStatus(b);
              return U.el('span', { class: 'num' + (s.remainingMinor < 0 ? ' neg' : ''), text: M.format(s.remainingMinor) });
            },
            sortValue: function (b) { return Finance.budgetStatus(b).remainingMinor; },
            csv: function (b) { return M.plain(Finance.budgetStatus(b).remainingMinor); } },
          { key: '_used', label: 'Used', align: 'right', width: '140px',
            node: function (b) {
              var s = Finance.budgetStatus(b);
              return U.el('div', {}, [
                U.el('div', { class: 'num small', text: s.percent.toFixed(1) + '%' }),
                GOMS.Charts.progressBar(s.percent,
                  s.level === 'over' ? 'danger' : s.level === 'warning' ? 'warn' : s.level === 'attention' ? 'attention' : '')
              ]);
            },
            csv: function (b) { return Finance.budgetStatus(b).percent.toFixed(1) + '%'; } },
          { key: '_status', label: 'Level', width: '110px',
            node: function (b) { var s = Finance.budgetStatus(b); return UI.badge(s.label, s.tone); },
            csv: function (b) { return Finance.budgetStatus(b).label; } },
          { key: '_actions', label: 'Actions' }
        ],
        rowActions: [
          { label: 'View', onClick: budgetDetail },
          { label: 'Edit', perm: 'budgets:edit', onClick: budgetForm },
          { label: 'Delete', perm: 'budgets:delete', danger: true, onClick: function (b) {
            UI.confirmDelete('budget line', 'Deleting the budget does not affect any recorded expenditure.')
              .then(function (ok) {
                if (!ok) return;
                DB.remove('budgets', b.id).then(function () {
                  GOMS.Audit.log('budget.delete', 'budgets', b.id, 'Deleted budget line ' + b.category + ' (' + b.department + ')');
                  UI.success('Budget line deleted.');
                  GOMS.App.refresh();
                });
              });
          } }
        ],
        onRowClick: budgetDetail,
        exportName: 'budgets',
        onPrint: function (rows) { printBudgetReport(rows); },
        footer: function (rows) {
          var t = Finance.budgetTotals(rows);
          return [{ text: 'Totals', colspan: 3 },
            { text: M.format(t.allocatedMinor), align: 'right' },
            { text: M.format(t.spentMinor), align: 'right' },
            { text: M.format(t.remainingMinor), align: 'right' },
            { text: M.percent(t.spentMinor, t.allocatedMinor).toFixed(1) + '%', align: 'right' },
            { text: '' }, { text: '' }];
        }
      }));
    }
  };

  Finance.budgetForm = budgetForm;
  Finance.printBudgetReport = printBudgetReport;
  Finance.periodFilter = periodFilter;
})(window);
