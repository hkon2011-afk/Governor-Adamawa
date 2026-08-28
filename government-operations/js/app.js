/* ==========================================================================
 * app.js — application shell: boot sequence, first-run setup, sign-in,
 * navigation, routing, the dashboard, notifications and global search.
 * ========================================================================== */
(function (global) {
  'use strict';

  var GOMS = global.GOMS;
  var U = GOMS.Utils, DB = GOMS.DB, Auth = GOMS.Auth, UI = GOMS.UI;
  var M = U.Money, D = U.Dates;

  var App = {};
  GOMS.App = App;

  var currentRoute = { key: 'dashboard', param: null };
  var clockTimer = null;

  /* ======================================================================
   * NAVIGATION STRUCTURE
   * ==================================================================== */

  var NAV = [
    { label: 'Overview', items: ['dashboard'] },
    { label: 'Correspondence', items: ['memos', 'documents', 'incoming', 'outgoing', 'records'] },
    { label: 'Finance', items: ['accounts', 'income', 'expenses', 'payments', 'receipts', 'budgets'] },
    { label: 'Resources', items: ['vendors', 'staff', 'assets', 'inventory'] },
    { label: 'Operations', items: ['meetings', 'tasks'] },
    { label: 'System', items: ['reports', 'audit', 'users', 'settings'] }
  ];

  /** Small counters shown beside some navigation items. */
  function navBadge(key) {
    switch (key) {
      case 'payments':
        return DB.count('payments', function (p) {
          return ['Submitted', 'Under Review', 'Approved'].indexOf(p.status) !== -1;
        });
      case 'tasks':
        return DB.count('tasks', GOMS.Tasks.isOverdue);
      case 'incoming':
        return DB.count('incoming', function (r) { return r.status !== 'Closed'; });
      case 'memos':
        return DB.count('memos', function (m) { return m.status === 'Submitted' || m.status === 'Reviewed'; });
      default:
        return 0;
    }
  }

  function buildSidebar() {
    var nav = U.$('#sidebar-nav');
    U.clear(nav);

    NAV.forEach(function (group) {
      var visible = group.items.filter(function (key) {
        var mod = GOMS.modules[key];
        return mod && !mod.hidden && (!mod.perm || Auth.can(mod.perm));
      });
      if (!visible.length) return;

      nav.appendChild(U.el('div', { class: 'nav-group', text: group.label }));
      visible.forEach(function (key) {
        var mod = GOMS.modules[key];
        var count = navBadge(key);
        var item = U.el('a', {
          class: 'nav-item' + (currentRoute.key === key ? ' active' : ''),
          href: '#/' + key,
          'aria-current': currentRoute.key === key ? 'page' : null,
          dataset: { module: key },
          title: mod.title
        }, [
          U.el('span', { class: 'nav-ico', 'aria-hidden': 'true', text: mod.icon || '•' }),
          U.el('span', { class: 'nav-label', text: mod.title }),
          count ? U.el('span', { class: 'nav-badge', text: String(count),
            'aria-label': count + ' items needing attention' }) : null
        ]);
        item.addEventListener('click', function () { closeMobileNav(); });
        nav.appendChild(item);
      });
    });

    var fy = DB.financialYear();
    U.$('#sidebar-fy').textContent = 'FY ' + fy.label;
  }

  function closeMobileNav() {
    U.$('#screen-app').classList.remove('nav-open');
    U.$('#sidebar-backdrop').hidden = true;
  }

  /* ======================================================================
   * ROUTER
   * ==================================================================== */

  function parseHash() {
    var raw = String(global.location.hash || '').replace(/^#\/?/, '');
    var parts = raw.split('/').filter(Boolean);
    return { key: parts[0] || 'dashboard', param: parts[1] ? decodeURIComponent(parts[1]) : null };
  }

  App.go = function (path) {
    global.location.hash = '#/' + String(path).replace(/^#?\/?/, '');
  };

  App.refresh = function () {
    if (!App.isSignedIn()) return;
    renderRoute(currentRoute.key, currentRoute.param);
    buildSidebar();
    renderNotifications();
  };

  function renderRoute(key, param) {
    var view = U.$('#view');
    U.clear(view);

    var mod = GOMS.modules[key];
    if (!mod) {
      view.appendChild(UI.pageHeader({ title: 'Page not found' }));
      view.appendChild(UI.empty({
        icon: '🧭', title: 'That page does not exist',
        message: 'The address "#/' + U.esc(key) + '" does not match any module.',
        actionLabel: 'Go to the dashboard', onAction: function () { App.go('dashboard'); }
      }));
      return;
    }

    if (mod.perm && !Auth.can(mod.perm)) {
      view.appendChild(UI.pageHeader({ title: mod.title }));
      view.appendChild(UI.empty({
        icon: '🔒', title: 'Access denied',
        message: 'Your role does not have permission to view ' + mod.title + '. ' +
          'Contact an administrator if you believe this is wrong.',
        actionLabel: 'Go to the dashboard', onAction: function () { App.go('dashboard'); }
      }));
      return;
    }

    try {
      mod.render(view, param);
    } catch (err) {
      U.logError('render:' + key, err);
      U.clear(view);
      view.appendChild(UI.pageHeader({ title: mod.title }));
      view.appendChild(U.el('div', { class: 'notice notice-danger' }, [
        U.el('strong', { text: 'This screen could not be displayed.' }),
        U.el('div', { class: 'small', text: err.message }),
        U.el('div', { class: 'btn-row', style: { marginTop: '10px' } }, [
          UI.button('Try again', function () { App.refresh(); }),
          UI.button('Go to the dashboard', function () { App.go('dashboard'); })
        ])
      ]));
    }
  }

  function onHashChange() {
    if (!App.isSignedIn()) return;
    var route = parseHash();
    currentRoute = route;
    renderRoute(route.key, route.param);
    buildSidebar();
    var view = U.$('#view');
    view.scrollIntoView({ block: 'start' });
    global.scrollTo(0, 0);
  }

  /* ======================================================================
   * NOTIFICATIONS
   * ==================================================================== */

  function buildNotifications() {
    var list = [];
    var settings = DB.settings();
    var dismissed = settings.dismissedNotifications || {};

    function add(key, tone, title, text, action) {
      if (dismissed[key]) return;
      list.push({ key: key, tone: tone, title: title, text: text, action: action });
    }

    // Budgets
    DB.all('budgets').forEach(function (b) {
      var status = GOMS.Finance.budgetStatus(b);
      if (status.level === 'over') {
        add('budget-over-' + b.id + '-' + status.spentMinor, 'danger', 'Budget exceeded',
          b.category + ' (' + b.department + ') is over budget by ' +
          M.format(Math.abs(status.remainingMinor)) + '.',
          { label: 'Open budgets', go: 'budgets' });
      } else if (status.level === 'warning') {
        add('budget-warn-' + b.id + '-' + Math.round(status.percent), 'warn', 'Budget warning',
          b.category + ' (' + b.department + ') is ' + status.percent.toFixed(0) + '% used.',
          { label: 'Open budgets', go: 'budgets' });
      }
    });

    // Inventory
    var low = DB.all('inventory').filter(function (i) { return GOMS.Inventory.level(i).tone !== 'ok'; });
    if (low.length) {
      add('stock-low-' + low.length, 'warn', 'Low inventory',
        U.pluralise(low.length, 'item is', 'items are') + ' at or below the minimum stock level.',
        { label: 'Open inventory', go: 'inventory' });
    }

    // Approvals awaiting action
    var awaiting = DB.count('payments', function (p) {
      return ['Submitted', 'Under Review'].indexOf(p.status) !== -1;
    });
    if (awaiting) {
      add('pay-approve-' + awaiting, 'info', 'Payments awaiting approval',
        U.pluralise(awaiting, 'payment request needs', 'payment requests need') + ' review or approval.',
        { label: 'Open payments', go: 'payments' });
    }

    var approvedUnpaid = DB.filter('payments', function (p) { return p.status === 'Approved'; });
    if (approvedUnpaid.length) {
      add('pay-unpaid-' + approvedUnpaid.length, 'warn', 'Approved payments not yet paid',
        U.pluralise(approvedUnpaid.length, 'payment') + ' totalling ' +
        M.format(M.sum(approvedUnpaid, function (p) { return p.amountMinor; })) + ' awaiting payment.',
        { label: 'Open payments', go: 'payments' });
    }

    var memosPending = DB.count('memos', function (m) { return m.status === 'Submitted' || m.status === 'Reviewed'; });
    if (memosPending) {
      add('memo-pending-' + memosPending, 'info', 'Memos awaiting action',
        U.pluralise(memosPending, 'memo is', 'memos are') + ' awaiting review or approval.',
        { label: 'Open memos', go: 'memos' });
    }

    // Overdue tasks
    var overdue = DB.filter('tasks', GOMS.Tasks.isOverdue);
    if (overdue.length) {
      add('task-overdue-' + overdue.length, 'danger', 'Overdue tasks',
        U.pluralise(overdue.length, 'task is', 'tasks are') + ' past the due date.',
        { label: 'Open tasks', go: 'tasks' });
    }

    // Negative account balances
    DB.all('accounts').filter(function (a) { return a.status === 'active'; }).forEach(function (a) {
      var balance = GOMS.Finance.accountBalance(a.id);
      if (balance < 0) {
        add('acct-neg-' + a.id + '-' + balance, 'danger', 'Account overdrawn',
          a.name + ' has a negative balance of ' + M.format(balance) + '.',
          { label: 'Open accounts', go: 'accounts' });
      }
    });

    // Backup reminder
    var days = settings.backupReminderDays || 7;
    var last = settings.lastBackupAt;
    var age = last ? D.daysBetween(D.dateOnly(last), D.today()) : null;
    if (Auth.can('settings:manage') && (age === null || age >= days)) {
      add('backup-' + (last ? D.dateOnly(last) : 'never'), 'info', 'Backup reminder',
        last ? 'The last backup was ' + U.pluralise(age, 'day') + ' ago.'
             : 'No backup has been exported from this system yet.',
        { label: 'Export backup', run: function () { GOMS.Settings.exportBackup(); } });
    }

    return list;
  }

  function renderNotifications() {
    var items = buildNotifications();
    var badge = U.$('#notif-count');
    badge.textContent = String(items.length);
    badge.hidden = items.length === 0;
    U.$('#notif-btn').setAttribute('aria-label',
      items.length ? items.length + ' notifications' : 'Notifications — none');

    var panel = U.$('#notif-panel');
    U.clear(panel);

    panel.appendChild(U.el('div', { class: 'notif-head' }, [
      U.el('strong', { text: 'Notifications' }),
      items.length ? UI.button('Dismiss all', function () {
        var dismissed = Object.assign({}, DB.settings().dismissedNotifications || {});
        items.forEach(function (n) { dismissed[n.key] = D.now(); });
        DB.saveSettings({ dismissedNotifications: dismissed }).then(function () {
          renderNotifications();
          UI.toast('All notifications dismissed.', 'info');
        });
      }, '', { small: true }) : null
    ]));

    var listNode = U.el('div', { class: 'notif-list' });
    if (!items.length) {
      listNode.appendChild(U.el('div', { class: 'empty', style: { padding: '28px 16px' } }, [
        U.el('div', { class: 'empty-ico', 'aria-hidden': 'true', text: '✓' }),
        U.el('p', { class: 'muted', text: 'Nothing needs your attention.' })
      ]));
    } else {
      var toneColour = { danger: 'var(--danger)', warn: 'var(--warn)', info: 'var(--info)', ok: 'var(--ok)' };
      items.forEach(function (n) {
        listNode.appendChild(U.el('div', { class: 'notif-item' }, [
          U.el('span', { class: 'notif-dot', style: { background: toneColour[n.tone] || 'var(--info)' } }),
          U.el('div', { class: 'notif-body' }, [
            U.el('div', { class: 'notif-title', text: n.title }),
            U.el('div', { class: 'notif-text', text: n.text }),
            U.el('div', { class: 'notif-actions' }, [
              n.action ? UI.button(n.action.label, function () {
                closePopovers();
                if (n.action.go) App.go(n.action.go);
                else if (n.action.run) n.action.run();
              }, '', { small: true }) : null,
              UI.button('Dismiss', function () {
                var dismissed = Object.assign({}, DB.settings().dismissedNotifications || {});
                dismissed[n.key] = D.now();
                DB.saveSettings({ dismissedNotifications: dismissed }).then(renderNotifications);
              }, '', { small: true })
            ])
          ])
        ]));
      });
    }
    panel.appendChild(listNode);
  }

  /* ======================================================================
   * GLOBAL SEARCH
   * ==================================================================== */

  var SEARCH_SOURCES = [
    { store: 'memos', module: 'memos', label: 'Memos', perm: 'memos:view',
      fields: ['memoNumber', 'subject', 'from', 'to', 'department'],
      title: function (r) { return r.memoNumber + ' — ' + r.subject; },
      sub: function (r) { return 'From ' + r.from + ' to ' + r.to + ' · ' + D.format(r.date) + ' · ' + r.status; },
      open: function (r) { GOMS.Memos.detail(r); } },
    { store: 'transactions', module: 'expenses', label: 'Transactions', perm: 'expenses:view',
      fields: ['txnNumber', 'description', 'category', 'payeeName', 'source', 'reference'],
      title: function (r) { return r.txnNumber + ' — ' + r.description; },
      sub: function (r) { return (r.type === 'income' ? 'Income ' : 'Expense ') + M.format(r.amountMinor) +
        ' · ' + D.format(r.date) + ' · ' + DB.accountName(r.accountId); },
      open: function (r) { GOMS.Finance.transactionDetail(r); } },
    { store: 'payments', module: 'payments', label: 'Payment requests', perm: 'payments:view',
      fields: ['paymentNumber', 'payeeName', 'description', 'department'],
      title: function (r) { return r.paymentNumber + ' — ' + r.payeeName; },
      sub: function (r) { return M.format(r.amountMinor) + ' · ' + r.status + ' · ' + D.format(r.date); },
      open: function () { App.go('payments'); } },
    { store: 'receipts', module: 'receipts', label: 'Receipts', perm: 'receipts:view',
      fields: ['receiptNumber', 'receivedFrom', 'description'],
      title: function (r) { return r.receiptNumber + ' — ' + r.receivedFrom; },
      sub: function (r) { return M.format(r.amountMinor) + ' · ' + D.format(r.date); },
      open: function () { App.go('receipts'); } },
    { store: 'incoming', module: 'incoming', label: 'Incoming correspondence', perm: 'incoming:view',
      fields: ['regNumber', 'sender', 'subject', 'referenceNumber'],
      title: function (r) { return r.regNumber + ' — ' + r.subject; },
      sub: function (r) { return 'From ' + r.sender + ' · ' + D.format(r.dateReceived) + ' · ' + r.status; },
      open: function () { App.go('incoming'); } },
    { store: 'outgoing', module: 'outgoing', label: 'Outgoing correspondence', perm: 'outgoing:view',
      fields: ['dispatchNumber', 'recipient', 'organisation', 'subject'],
      title: function (r) { return r.dispatchNumber + ' — ' + r.subject; },
      sub: function (r) { return 'To ' + r.recipient + ' · ' + D.format(r.date) + ' · ' + r.status; },
      open: function () { App.go('outgoing'); } },
    { store: 'documents', module: 'documents', label: 'Generated documents', perm: 'documents:view',
      fields: ['docNumber', 'title', 'recipient', 'type'],
      title: function (r) { return r.docNumber + ' — ' + r.title; },
      sub: function (r) { return r.type + ' · ' + D.format(r.date) + ' · ' + r.status; },
      open: function (r) { GOMS.Documents.preview(r); } },
    { store: 'records', module: 'records', label: 'Archive records', perm: 'records:view',
      fields: ['recordNumber', 'title', 'category', 'location'],
      title: function (r) { return r.recordNumber + ' — ' + r.title; },
      sub: function (r) { return r.category + ' · ' + r.classification + ' · ' + (r.location || 'no location'); },
      open: function () { App.go('records'); } },
    { store: 'staff', module: 'staff', label: 'Staff', perm: 'staff:view',
      fields: ['staffId', 'fullName', 'position', 'department', 'email'],
      title: function (r) { return r.fullName; },
      sub: function (r) { return r.position + ' · ' + r.department + ' · ' + r.status; },
      open: function () { App.go('staff'); } },
    { store: 'vendors', module: 'vendors', label: 'Vendors', perm: 'vendors:view',
      fields: ['vendorCode', 'name', 'contactPerson', 'email'],
      title: function (r) { return r.name; },
      sub: function (r) { return r.vendorCode + ' · ' + (r.contactPerson || 'no contact'); },
      open: function () { App.go('vendors'); } },
    { store: 'assets', module: 'assets', label: 'Assets', perm: 'assets:view',
      fields: ['assetId', 'name', 'serialNumber', 'location', 'category'],
      title: function (r) { return r.assetId + ' — ' + r.name; },
      sub: function (r) { return r.category + ' · ' + (r.location || 'no location') + ' · ' + r.status; },
      open: function () { App.go('assets'); } },
    { store: 'inventory', module: 'inventory', label: 'Inventory', perm: 'inventory:view',
      fields: ['itemCode', 'name', 'category', 'location'],
      title: function (r) { return r.itemCode + ' — ' + r.name; },
      sub: function (r) { return GOMS.Inventory.quantity(r.id) + ' ' + r.unit.toLowerCase() + '(s) in stock'; },
      open: function () { App.go('inventory'); } },
    { store: 'meetings', module: 'meetings', label: 'Meetings', perm: 'meetings:view',
      fields: ['meetingNumber', 'title', 'chairperson', 'location'],
      title: function (r) { return r.meetingNumber + ' — ' + r.title; },
      sub: function (r) { return D.format(r.date) + ' ' + r.time + ' · ' + r.status; },
      open: function () { App.go('meetings'); } },
    { store: 'tasks', module: 'tasks', label: 'Tasks', perm: 'tasks:view',
      fields: ['taskId', 'title', 'assignedTo', 'department'],
      title: function (r) { return r.taskId + ' — ' + r.title; },
      sub: function (r) { return 'Assigned to ' + r.assignedTo + ' · due ' + D.format(r.dueDate) + ' · ' + r.status; },
      open: function () { App.go('tasks'); } },
    { store: 'accounts', module: 'accounts', label: 'Accounts', perm: 'accounts:view',
      fields: ['name', 'number', 'institution'],
      title: function (r) { return r.name; },
      sub: function (r) { return 'Balance ' + M.format(GOMS.Finance.accountBalance(r.id)); },
      open: function (r) { App.go('statement/' + r.id); } }
  ];

  function runGlobalSearch(query) {
    var results = [];
    if (!query || query.trim().length < 2) return results;

    SEARCH_SOURCES.forEach(function (source) {
      if (source.perm && !Auth.can(source.perm)) return;
      var matches = DB.filter(source.store, function (record) {
        return source.fields.some(function (f) { return U.matches(record[f], query); });
      }).slice(0, 6);
      if (matches.length) results.push({ label: source.label, source: source, matches: matches });
    });
    return results;
  }

  function renderSearchResults(query) {
    var box = U.$('#global-search-results');
    var input = U.$('#global-search-input');
    U.clear(box);

    if (!query || query.trim().length < 2) {
      box.hidden = true;
      input.setAttribute('aria-expanded', 'false');
      return;
    }

    var groups = runGlobalSearch(query);
    box.hidden = false;
    input.setAttribute('aria-expanded', 'true');

    if (!groups.length) {
      box.appendChild(U.el('div', { class: 'gs-empty', text: 'No records match "' + U.truncate(query, 40) + '".' }));
      return;
    }

    var total = 0;
    groups.forEach(function (group) {
      box.appendChild(U.el('div', { class: 'gs-group', text: group.label + ' (' + group.matches.length + ')' }));
      group.matches.forEach(function (record) {
        total++;
        box.appendChild(U.el('button', {
          class: 'gs-item', type: 'button', role: 'option',
          onclick: function () {
            box.hidden = true;
            input.value = '';
            input.setAttribute('aria-expanded', 'false');
            group.source.open(record);
          }
        }, [
          U.el('div', { class: 'gs-item-t', text: group.source.title(record) }),
          U.el('div', { class: 'gs-item-s', text: group.source.sub(record) })
        ]));
      });
    });
    box.setAttribute('aria-label', total + ' search results');
  }

  /* ======================================================================
   * DASHBOARD
   * ==================================================================== */

  GOMS.modules.dashboard = {
    title: 'Dashboard', icon: '🏠', perm: 'dashboard:view',
    render: function (host) {
      var Finance = GOMS.Finance;
      var settings = DB.settings();
      var fy = DB.financialYear();
      var user = Auth.currentUser() || {};

      var balance = Finance.totalBalance();
      var income = Finance.totalIncome({ from: fy.start, to: fy.end });
      var expense = Finance.totalExpense({ from: fy.start, to: fy.end });
      var budgetTotals = Finance.budgetTotals();
      var pendingMemos = DB.count('memos', function (m) { return ['Draft', 'Submitted', 'Reviewed'].indexOf(m.status) !== -1; });
      var openIncoming = DB.count('incoming', function (r) { return r.status !== 'Closed'; });
      var outgoingCount = DB.count('outgoing');
      var pendingPayments = DB.filter('payments', function (p) {
        return ['Submitted', 'Under Review', 'Approved'].indexOf(p.status) !== -1;
      });
      var obligations = DB.filter('payments', function (p) {
        return ['Draft', 'Submitted', 'Under Review', 'Approved'].indexOf(p.status) !== -1;
      });
      var activeStaff = DB.count('staff', function (s) { return s.status === 'Active'; });
      var activeAssets = DB.count('assets', function (a) { return a.status === 'Active'; });

      host.appendChild(UI.pageHeader({
        title: 'Dashboard',
        subtitle: 'Good ' + greeting() + ', ' + (user.fullName || 'officer') + '. ' +
          settings.orgName + ' — ' + settings.deptName + ' · Financial year ' + fy.label + '.',
        actions: [
          Auth.can('expenses:create') ? UI.button('+ Expense', function () { Finance.transactionForm('expense'); }) : null,
          Auth.can('income:create') ? UI.button('+ Income', function () { Finance.transactionForm('income'); }) : null,
          Auth.can('memos:create') ? UI.button('+ Memo', function () { GOMS.Memos.form(null); }, 'btn-primary') : null
        ]
      }));

      /* ---- empty state for a brand new system ---- */
      if (!DB.all('accounts').length && !DB.all('memos').length) {
        host.appendChild(UI.panel('Getting started', [
          U.el('p', { text: 'This system has no records yet. A good order to begin in:' }),
          U.el('ol', {}, [
            U.el('li', { text: '1. Create your accounts and enter their opening balances.' }),
            U.el('li', { text: '2. Check the expense and income categories in Settings.' }),
            U.el('li', { text: '3. Set your budget allocations for the financial year.' }),
            U.el('li', { text: '4. Record income and expenditure as it happens.' })
          ]),
          U.el('div', { class: 'btn-row', style: { marginTop: '14px' } }, [
            Auth.can('accounts:create') ? UI.button('Create an account', function () { App.go('accounts'); }, 'btn-primary') : null,
            Auth.isAdmin() ? UI.button('Load demonstration data', function () { GOMS.Demo.confirmAndLoad(); }) : null,
            Auth.can('settings:view') ? UI.button('Open settings', function () { App.go('settings'); }) : null
          ].filter(Boolean))
        ]));
      }

      /* ---- KPI cards ---- */
      var kpis = U.el('div', { class: 'kpi-grid' });
      function card(options) { kpis.appendChild(UI.kpi(options)); }

      card({ label: 'Current balance', value: M.format(balance), tone: balance < 0 ? 'danger' : 'ok',
        note: U.pluralise(DB.count('accounts', function (a) { return a.status === 'active'; }), 'active account'),
        onClick: Auth.can('accounts:view') ? function () { App.go('accounts'); } : null });
      card({ label: 'Total income (FY)', value: M.format(income), tone: 'ok', note: fy.label,
        onClick: Auth.can('income:view') ? function () { App.go('income'); } : null });
      card({ label: 'Total expenses (FY)', value: M.format(expense), tone: 'danger', note: fy.label,
        onClick: Auth.can('expenses:view') ? function () { App.go('expenses'); } : null });
      card({ label: 'Available budget', value: M.format(budgetTotals.remainingMinor),
        tone: budgetTotals.remainingMinor < 0 ? 'danger' : 'accent',
        note: M.format(budgetTotals.allocatedMinor) + ' allocated',
        onClick: Auth.can('budgets:view') ? function () { App.go('budgets'); } : null });
      card({ label: 'Pending memos', value: String(pendingMemos), tone: pendingMemos ? 'warn' : 'info',
        note: 'Draft, submitted or reviewed',
        onClick: Auth.can('memos:view') ? function () { App.go('memos'); } : null });
      card({ label: 'Incoming documents', value: String(openIncoming), tone: 'info', note: 'Open items',
        onClick: Auth.can('incoming:view') ? function () { App.go('incoming'); } : null });
      card({ label: 'Outgoing documents', value: String(outgoingCount), tone: 'info', note: 'Total dispatched',
        onClick: Auth.can('outgoing:view') ? function () { App.go('outgoing'); } : null });
      card({ label: 'Pending payments', value: String(pendingPayments.length),
        tone: pendingPayments.length ? 'warn' : 'ok',
        note: M.format(M.sum(pendingPayments, function (p) { return p.amountMinor; })),
        onClick: Auth.can('payments:view') ? function () { App.go('payments'); } : null });
      card({ label: 'Outstanding obligations',
        value: M.format(M.sum(obligations, function (p) { return p.amountMinor; })),
        tone: obligations.length ? 'warn' : 'ok', note: U.pluralise(obligations.length, 'open request'),
        onClick: Auth.can('payments:view') ? function () { App.go('payments'); } : null });
      card({ label: 'Staff', value: String(activeStaff), tone: 'info', note: 'Active officers',
        onClick: Auth.can('staff:view') ? function () { App.go('staff'); } : null });
      card({ label: 'Assets', value: String(activeAssets), tone: 'info',
        note: M.compact(M.sum(DB.all('assets'), function (a) { return a.currentValueMinor; })) + ' book value',
        onClick: Auth.can('assets:view') ? function () { App.go('assets'); } : null });
      card({ label: 'Inventory value', value: M.format(GOMS.Inventory.valuation()), tone: 'accent',
        note: U.pluralise(DB.count('inventory'), 'stock item'),
        onClick: Auth.can('inventory:view') ? function () { App.go('inventory'); } : null });

      host.appendChild(kpis);

      /* ---- charts ---- */
      var series = Finance.monthlySeries(D.addMonths(D.today(), -11), D.today());
      var hasFinancialData = Finance.posted().length > 0;

      var row1 = U.el('div', { class: 'grid grid-2-1' });
      var chartIncomeExpense = U.el('div');
      row1.appendChild(UI.panel('Income against expenditure — last 12 months', chartIncomeExpense));
      var chartCategories = U.el('div');
      row1.appendChild(UI.panel('Expenditure by category', chartCategories));
      host.appendChild(row1);

      GOMS.Charts.render(chartIncomeExpense, {
        type: 'bar', title: 'Income against expenditure',
        labels: series.labels,
        series: [
          { name: 'Income', data: series.income, color: '#2f7d6a' },
          { name: 'Expenditure', data: series.expense, color: '#8c3b2e' }
        ],
        format: function (v) { return M.format(v); },
        axisFormat: function (v) { return M.compact(v); },
        height: 260,
        empty: hasFinancialData ? 'No transactions in the last 12 months.' : 'No transactions recorded yet.'
      });

      var categoryTotals = Finance.categoryTotals('expense', { from: fy.start, to: fy.end });
      GOMS.Charts.render(chartCategories, {
        type: 'doughnut', title: 'Expenditure by category', centreLabel: 'Expenditure',
        labels: categoryTotals.slice(0, 8).map(function (c) { return c.category; }),
        series: [{ name: 'Spent', data: categoryTotals.slice(0, 8).map(function (c) { return c.amountMinor; }) }],
        format: function (v) { return M.format(v); },
        height: 260,
        empty: 'No expenditure recorded this financial year.'
      });

      var row2 = U.el('div', { class: 'grid grid-3' });
      var chartMonthlyExpense = U.el('div');
      var chartMonthlyIncome = U.el('div');
      var chartBudget = U.el('div');
      row2.appendChild(UI.panel('Monthly expenditure', chartMonthlyExpense));
      row2.appendChild(UI.panel('Monthly income', chartMonthlyIncome));
      row2.appendChild(UI.panel('Budget utilisation', chartBudget));
      host.appendChild(row2);

      GOMS.Charts.render(chartMonthlyExpense, {
        type: 'line', title: 'Monthly expenditure', labels: series.labels,
        series: [{ name: 'Expenditure', data: series.expense, color: '#8c3b2e' }],
        area: true, format: function (v) { return M.format(v); },
        axisFormat: function (v) { return M.compact(v); }, height: 200
      });
      GOMS.Charts.render(chartMonthlyIncome, {
        type: 'line', title: 'Monthly income', labels: series.labels,
        series: [{ name: 'Income', data: series.income, color: '#2f7d6a' }],
        area: true, format: function (v) { return M.format(v); },
        axisFormat: function (v) { return M.compact(v); }, height: 200
      });

      var budgets = DB.all('budgets');
      if (budgets.length) {
        GOMS.Charts.render(chartBudget, {
          type: 'bar', title: 'Budget utilisation',
          labels: budgets.slice(0, 8).map(function (b) { return U.truncate(b.category, 14); }),
          series: [
            { name: 'Allocated', data: budgets.slice(0, 8).map(function (b) { return M.safe(b.allocatedMinor); }), color: '#4a6fa5' },
            { name: 'Spent', data: budgets.slice(0, 8).map(function (b) { return Finance.budgetStatus(b).spentMinor; }), color: '#8c3b2e' }
          ],
          format: function (v) { return M.format(v); },
          axisFormat: function (v) { return M.compact(v); }, height: 200
        });
      } else {
        U.clear(chartBudget);
        chartBudget.appendChild(UI.empty({
          icon: '📊', title: 'No budgets set',
          message: 'Define budget allocations to monitor utilisation.',
          actionLabel: Auth.can('budgets:create') ? 'Open budgets' : null,
          onAction: function () { App.go('budgets'); }
        }));
      }

      /* ---- recent activity ---- */
      var row3 = U.el('div', { class: 'grid grid-3' });

      var recentTxns = U.sortBy(Finance.posted(), function (t) { return t.createdAt || t.date; }, 'desc').slice(0, 7);
      var txnList = U.el('div', { class: 'act-list' });
      if (recentTxns.length) {
        recentTxns.forEach(function (t) {
          txnList.appendChild(U.el('button', {
            class: 'act-item', type: 'button',
            onclick: function () { Finance.transactionDetail(t); }
          }, [
            U.el('span', { class: 'act-ico', 'aria-hidden': 'true', text: t.type === 'income' ? '↓' : '↑' }),
            U.el('span', { class: 'act-body' }, [
              U.el('span', { class: 'act-title', text: t.description }),
              U.el('span', { class: 'act-sub', text: t.txnNumber + ' · ' + D.format(t.date) + ' · ' + DB.accountName(t.accountId) })
            ]),
            U.el('span', { class: 'act-amt ' + (t.type === 'income' ? 'pos' : 'neg'),
              text: (t.type === 'income' ? '+' : '-') + M.format(t.amountMinor) })
          ]));
        });
      } else {
        txnList.appendChild(UI.empty({ icon: '💷', title: 'No transactions yet',
          message: 'Recorded income and expenditure will appear here.',
          actionLabel: Auth.can('expenses:create') ? '+ Record expense' : null,
          onAction: function () { Finance.transactionForm('expense'); } }));
      }
      row3.appendChild(UI.panel('Recent transactions', txnList, null, true));

      var recentMemos = U.sortBy(DB.all('memos'), function (m) { return m.createdAt || m.date; }, 'desc').slice(0, 7);
      var memoList = U.el('div', { class: 'act-list' });
      if (recentMemos.length) {
        recentMemos.forEach(function (m) {
          memoList.appendChild(U.el('button', {
            class: 'act-item', type: 'button', onclick: function () { GOMS.Memos.detail(m); }
          }, [
            U.el('span', { class: 'act-ico', 'aria-hidden': 'true', text: '📝' }),
            U.el('span', { class: 'act-body' }, [
              U.el('span', { class: 'act-title', text: m.subject }),
              U.el('span', { class: 'act-sub', text: m.memoNumber + ' · ' + D.format(m.date) + ' · ' + m.status })
            ])
          ]));
        });
      } else {
        memoList.appendChild(UI.empty({ icon: '📝', title: 'No memos yet',
          message: 'Memos you create will be listed here.',
          actionLabel: Auth.can('memos:create') ? '+ New memo' : null,
          onAction: function () { GOMS.Memos.form(null); } }));
      }
      row3.appendChild(UI.panel('Recent memos', memoList, null, true));

      var recentAudit = GOMS.Audit.recent(8);
      var auditList = U.el('div', { class: 'act-list' });
      if (recentAudit.length) {
        recentAudit.forEach(function (a) {
          auditList.appendChild(U.el('div', { class: 'act-item' }, [
            U.el('span', { class: 'act-ico', 'aria-hidden': 'true', text: auditIcon(a.action) }),
            U.el('span', { class: 'act-body' }, [
              U.el('span', { class: 'act-title', text: a.description || a.action }),
              U.el('span', { class: 'act-sub', text: a.userName + ' · ' + D.formatDateTime(a.at) })
            ])
          ]));
        });
      } else {
        auditList.appendChild(UI.empty({ icon: '🛡️', title: 'No activity recorded',
          message: 'System actions will appear here as they happen.' }));
      }
      row3.appendChild(UI.panel('Recent activity', auditList, null, true));

      host.appendChild(row3);
    }
  };

  function auditIcon(action) {
    if (/print/.test(action)) return '🖨️';
    if (/delete|void|purge/.test(action)) return '🗑️';
    if (/login|logout/.test(action)) return '🔑';
    if (/backup|restore/.test(action)) return '💾';
    if (/export/.test(action)) return '📤';
    if (/workflow|approve/.test(action)) return '✅';
    if (/create/.test(action)) return '➕';
    return '✏️';
  }

  function greeting() {
    var h = new Date().getHours();
    return h < 12 ? 'morning' : (h < 17 ? 'afternoon' : 'evening');
  }

  /* ======================================================================
   * SCREENS
   * ==================================================================== */

  function show(screenId) {
    ['screen-loading', 'screen-setup', 'screen-login', 'screen-app'].forEach(function (id) {
      var node = document.getElementById(id);
      if (node) node.hidden = id !== screenId;
    });
  }

  App.isSignedIn = function () { return !!Auth.currentUser(); };

  App.showLogin = function (message) {
    show('screen-login');
    var s = DB.settings();
    U.$('#login-org').textContent = s.orgName || 'Government Operations Management System';
    U.$('#login-dept').textContent = message || (s.deptName ? s.deptName + ' — please sign in to continue.' : 'Please sign in to continue.');
    var logo = U.$('#login-logo');
    U.clear(logo);
    if (s.logo && s.logo.dataUrl) logo.appendChild(U.el('img', { src: s.logo.dataUrl, alt: '' }));
    else logo.textContent = U.initials(s.orgName || 'GOMS');
    U.$('#login-error').textContent = message ? '' : '';
    U.$('#login-demo').hidden = DB.all('transactions').length > 0;
    var field = U.$('#li-user');
    if (field) setTimeout(function () { field.focus(); }, 60);
    if (clockTimer) { clearInterval(clockTimer); clockTimer = null; }
  };

  App.showApp = function () {
    show('screen-app');
    var s = DB.settings();
    U.$('#brand-org').textContent = s.orgName;
    U.$('#brand-dept').textContent = s.deptName;
    U.$('#foot-org').textContent = s.orgName + ' — ' + s.deptName;
    document.title = s.orgName + ' — Government Operations Management System';

    var brandLogo = U.$('#brand-logo');
    U.clear(brandLogo);
    if (s.logo && s.logo.dataUrl) brandLogo.appendChild(U.el('img', { src: s.logo.dataUrl, alt: '' }));
    else brandLogo.textContent = U.initials(s.orgName);

    var user = Auth.currentUser();
    U.$('#user-name').textContent = user.fullName;
    U.$('#user-role').textContent = (Auth.ROLES[user.role] || {}).label || user.role;
    U.$('#user-avatar').textContent = U.initials(user.fullName);

    startClock();
    buildSidebar();
    renderNotifications();
    onHashChange();

    if (user.mustChangePassword) {
      setTimeout(function () {
        UI.toast('You are required to change your password.', 'warn', 'Password change required');
        GOMS.Settings.changePasswordDialog();
      }, 400);
    }
  };

  function startClock() {
    var node = U.$('#topbar-clock');
    function tick() {
      var now = new Date();
      U.clear(node);
      node.appendChild(U.el('b', { text: D.format(D.toISO(now)) }));
      node.appendChild(U.el('span', { text: D.formatTime(now) }));
    }
    tick();
    if (clockTimer) clearInterval(clockTimer);
    clockTimer = setInterval(tick, 30000);
  }

  /* ======================================================================
   * FIRST-RUN SETUP
   * ==================================================================== */

  function wireSetup() {
    var form = U.$('#setup-form');
    if (!form) return;

    var year = new Date().getFullYear();
    U.$('#su-fy-start').value = year + '-04-01';
    U.$('#su-fy-end').value = (year + 1) + '-03-31';

    var logoData = null;
    U.$('#su-logo').addEventListener('change', function (ev) {
      var file = ev.target.files && ev.target.files[0];
      var preview = U.$('#su-logo-preview');
      if (!file) { logoData = null; preview.hidden = true; return; }
      U.readFileAsDataURL(file, 512 * 1024).then(function (result) {
        logoData = result;
        U.clear(preview);
        preview.hidden = false;
        preview.appendChild(U.el('img', { src: result.dataUrl, alt: 'Logo preview' }));
      }).catch(function (err) {
        logoData = null;
        preview.hidden = true;
        U.$('#setup-error').textContent = err.message;
      });
    });

    function fieldError(id, message) {
      var node = U.$('[data-error-for="' + id + '"]');
      if (node) node.textContent = message || '';
      var input = document.getElementById(id);
      if (input) input.setAttribute('aria-invalid', message ? 'true' : 'false');
      return !message;
    }

    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      U.$('#setup-error').textContent = '';

      var values = {
        orgName: U.sanitise(U.$('#su-org').value, 120),
        deptName: U.sanitise(U.$('#su-dept').value, 120),
        address: U.sanitise(U.$('#su-address').value, 200),
        fullName: U.sanitise(U.$('#su-name').value, 120),
        username: U.sanitise(U.$('#su-user').value, 40).toLowerCase(),
        password: U.$('#su-pass').value,
        password2: U.$('#su-pass2').value,
        currency: U.$('#su-currency').value,
        fyStart: U.$('#su-fy-start').value,
        fyEnd: U.$('#su-fy-end').value
      };

      var ok = true;
      ok = fieldError('su-org', values.orgName ? '' : 'The organisation name is required.') && ok;
      ok = fieldError('su-dept', values.deptName ? '' : 'The department name is required.') && ok;
      ok = fieldError('su-name', values.fullName ? '' : 'Your full name is required.') && ok;
      ok = fieldError('su-user', U.Validate.username(values.username) ? ''
        : 'Use 3–40 characters: letters, numbers, dot, dash or underscore.') && ok;
      ok = fieldError('su-pass', values.password.length >= 8 ? '' : 'The password must be at least 8 characters.') && ok;
      ok = fieldError('su-pass2', values.password === values.password2 ? '' : 'The passwords do not match.') && ok;
      ok = fieldError('su-fy-start', D.isValidISO(values.fyStart) ? '' : 'Enter a valid start date.') && ok;
      ok = fieldError('su-fy-end', D.isValidISO(values.fyEnd) && values.fyEnd > values.fyStart
        ? '' : 'The year end must be after the year start.') && ok;
      if (!ok) return;

      var submit = U.$('button[type=submit]', form);
      submit.disabled = true;
      submit.textContent = 'Creating…';

      DB.saveSettings({
        orgName: values.orgName,
        deptName: values.deptName,
        address: values.address,
        currency: values.currency,
        financialYear: {
          label: values.fyStart.slice(0, 4) + '/' + values.fyEnd.slice(2, 4),
          start: values.fyStart, end: values.fyEnd
        },
        logo: logoData,
        setupComplete: true
      }).then(function () {
        return GOMS.Settings.seedCategories();
      }).then(function () {
        return Auth.createUser({
          username: values.username, fullName: values.fullName, role: 'admin',
          password: values.password, status: 'active', department: values.deptName,
          position: 'System Administrator'
        });
      }).then(function (user) {
        GOMS.Audit.log('setup.complete', 'settings', user.id,
          'System configured for "' + values.orgName + '" with administrator "' + user.username + '"');
        return Auth.login(values.username, values.password);
      }).then(function (result) {
        if (!result.ok) throw new Error(result.message);
        UI.success('Setup complete. Welcome to ' + values.orgName + '.', 'Ready');
        App.showApp();
      }).catch(function (err) {
        U.logError('setup', err);
        U.$('#setup-error').textContent = err.message || 'Setup could not be completed.';
        submit.disabled = false;
        submit.textContent = 'Create system & administrator';
      });
    });
  }

  /* ======================================================================
   * SIGN IN
   * ==================================================================== */

  function wireLogin() {
    var form = U.$('#login-form');
    if (!form) return;

    U.$('#li-toggle').addEventListener('click', function () {
      var input = U.$('#li-pass');
      var showing = input.type === 'text';
      input.type = showing ? 'password' : 'text';
      this.textContent = showing ? 'Show' : 'Hide';
      this.setAttribute('aria-pressed', showing ? 'false' : 'true');
      this.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
      input.focus();
    });

    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var error = U.$('#login-error');
      error.textContent = '';
      var username = U.$('#li-user').value.trim();
      var password = U.$('#li-pass').value;

      if (!username || !password) {
        error.textContent = 'Enter both your username and password.';
        return;
      }

      var submit = U.$('button[type=submit]', form);
      submit.disabled = true;
      submit.textContent = 'Signing in…';

      Auth.login(username, password).then(function (result) {
        submit.disabled = false;
        submit.textContent = 'Sign in';
        if (!result.ok) {
          error.textContent = result.message;
          U.$('#li-pass').value = '';
          U.$('#li-pass').focus();
          return;
        }
        U.$('#li-pass').value = '';
        if (!global.location.hash || global.location.hash === '#') global.location.hash = '#/dashboard';
        currentRoute = parseHash();
        App.showApp();
      }).catch(function (err) {
        U.logError('login', err);
        submit.disabled = false;
        submit.textContent = 'Sign in';
        error.textContent = 'Sign-in failed: ' + err.message;
      });
    });

    U.$('#login-demo').addEventListener('click', function () {
      if (!DB.all('users').length) {
        UI.error('Complete the first-time setup before loading demonstration data.');
        return;
      }
      UI.confirm({
        title: 'Load demonstration data?',
        message: 'A complete set of fictional records will be created so you can explore the system. ' +
          'Sign in afterwards with your administrator account.',
        detail: 'Demonstration sign-in accounts (finance, records, manager) are created with the password demo1234.',
        confirmLabel: 'Load demonstration data', danger: false
      }).then(function (ok) {
        if (!ok) return;
        UI.toast('Generating demonstration data…', 'info', 'Please wait');
        GOMS.Demo.load().then(function (created) {
          UI.success('Demonstration data loaded (' + created.transactions + ' transactions). Sign in to explore.', 'Ready');
          U.$('#login-demo').hidden = true;
        }).catch(function (err) {
          UI.error('Demonstration data could not be created: ' + err.message);
        });
      });
    });

    U.$('#login-about').addEventListener('click', function () {
      var stats = DB.stats();
      UI.modal({
        title: 'About this system',
        size: 'md',
        body: U.el('div', {}, [
          U.el('p', { text: 'Government Operations Management System — a local, offline-capable administrative ' +
            'and financial records application. Version 1.0.' }),
          UI.definitionList([
            { label: 'Storage', value: stats.mode },
            { label: 'Records held', value: String(stats.total) },
            { label: 'Password storage', value: Auth.hashAlgorithmLabel() },
            { label: 'Backend', value: 'None — everything runs in this browser' }
          ]),
          U.el('p', { class: 'notice notice-warn', style: { marginTop: '14px' }, text:
            'This is not a government-certified or production-secure system. All data is held in this browser ' +
            'on this computer and anyone with access to the computer profile can read it. For official ' +
            'multi-user deployment, move to an authenticated server with a proper database, encrypted ' +
            'transport and server-side access control.' })
        ]),
        footer: [U.el('button', { class: 'btn btn-primary', type: 'button', text: 'Close',
          onclick: function () { document.querySelectorAll('.modal-backdrop').forEach(function (n) { n.remove(); }); document.body.style.overflow = ''; } })]
      });
    });
  }

  /* ======================================================================
   * TOP BAR AND SHELL WIRING
   * ==================================================================== */

  function closePopovers() {
    U.$('#notif-panel').hidden = true;
    U.$('#user-panel').hidden = true;
    U.$('#notif-btn').setAttribute('aria-expanded', 'false');
    U.$('#user-btn').setAttribute('aria-expanded', 'false');
    U.$('#global-search-results').hidden = true;
  }

  function wireShell() {
    /* sidebar */
    U.$('#sidebar-toggle').addEventListener('click', function () {
      var shell = U.$('#screen-app');
      if (global.innerWidth <= 860) {
        var open = shell.classList.toggle('nav-open');
        U.$('#sidebar-backdrop').hidden = !open;
        this.setAttribute('aria-expanded', open ? 'true' : 'false');
      } else {
        var collapsed = shell.classList.toggle('nav-collapsed');
        this.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
        try { global.localStorage.setItem('goms.navCollapsed', collapsed ? '1' : '0'); } catch (e) {}
      }
    });
    U.$('#sidebar-close').addEventListener('click', closeMobileNav);
    U.$('#sidebar-backdrop').addEventListener('click', closeMobileNav);

    try {
      if (global.localStorage.getItem('goms.navCollapsed') === '1' && global.innerWidth > 860) {
        U.$('#screen-app').classList.add('nav-collapsed');
      }
    } catch (e) { /* storage unavailable */ }

    /* notifications */
    U.$('#notif-btn').addEventListener('click', function (ev) {
      ev.stopPropagation();
      var panel = U.$('#notif-panel');
      var wasHidden = panel.hidden;
      closePopovers();
      panel.hidden = !wasHidden;
      this.setAttribute('aria-expanded', wasHidden ? 'true' : 'false');
      if (wasHidden) renderNotifications();
    });

    /* user menu */
    U.$('#user-btn').addEventListener('click', function (ev) {
      ev.stopPropagation();
      var panel = U.$('#user-panel');
      var wasHidden = panel.hidden;
      closePopovers();
      if (!wasHidden) return;
      panel.hidden = false;
      this.setAttribute('aria-expanded', 'true');
      buildUserMenu(panel);
    });

    document.addEventListener('click', function (ev) {
      if (!ev.target.closest('.popover') && !ev.target.closest('.notif-wrap') &&
          !ev.target.closest('.user-wrap') && !ev.target.closest('.global-search')) {
        closePopovers();
      }
    });

    /* global search */
    var searchInput = U.$('#global-search-input');
    searchInput.addEventListener('input', U.debounce(function () {
      renderSearchResults(searchInput.value);
    }, 180));
    searchInput.addEventListener('focus', function () {
      if (searchInput.value.trim().length >= 2) renderSearchResults(searchInput.value);
    });
    searchInput.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') {
        searchInput.value = '';
        U.$('#global-search-results').hidden = true;
        searchInput.blur();
      } else if (ev.key === 'ArrowDown') {
        var first = U.$('.gs-item', U.$('#global-search-results'));
        if (first) { ev.preventDefault(); first.focus(); }
      }
    });

    /* keyboard shortcut: "/" focuses the search box */
    document.addEventListener('keydown', function (ev) {
      var tag = (ev.target.tagName || '').toLowerCase();
      if (ev.key === '/' && tag !== 'input' && tag !== 'textarea' && tag !== 'select' && !ev.target.isContentEditable) {
        if (!App.isSignedIn()) return;
        ev.preventDefault();
        searchInput.focus();
      }
      if (ev.key === 'Escape') closePopovers();
    });

    global.addEventListener('hashchange', onHashChange);
  }

  function buildUserMenu(panel) {
    var user = Auth.currentUser();
    U.clear(panel);

    panel.appendChild(U.el('div', { class: 'up-head' }, [
      U.el('div', { style: { fontWeight: '650' }, text: user.fullName }),
      U.el('div', { class: 'small muted', text: user.username + ' · ' + ((Auth.ROLES[user.role] || {}).label || user.role) }),
      U.el('div', { class: 'small muted', text: 'Session ends after ' +
        Math.ceil(Auth.idleSecondsRemaining() / 60) + ' more minutes of inactivity' })
    ]));

    function item(icon, label, handler, danger) {
      panel.appendChild(U.el('button', {
        class: 'up-item' + (danger ? ' danger' : ''), type: 'button', role: 'menuitem',
        onclick: function () { closePopovers(); handler(); }
      }, [U.el('span', { 'aria-hidden': 'true', text: icon }), U.el('span', { text: label })]));
    }

    item('🔒', 'Change my password', function () { GOMS.Settings.changePasswordDialog(); });
    if (Auth.can('settings:view')) item('⚙️', 'Settings', function () { App.go('settings'); });
    if (Auth.can('settings:manage')) item('💾', 'Export backup', function () { GOMS.Settings.exportBackup(); });
    if (Auth.isAdmin() && !DB.settings().demoLoaded) {
      item('🧪', 'Load demonstration data', function () { GOMS.Demo.confirmAndLoad(); });
    }
    panel.appendChild(U.el('div', { class: 'up-sep' }));
    item('🚪', 'Sign out', function () {
      UI.confirm({
        title: 'Sign out?', message: 'You will need to sign in again to continue.',
        confirmLabel: 'Sign out', danger: false
      }).then(function (ok) {
        if (!ok) return;
        Auth.logout();
        App.showLogin('You have been signed out.');
      });
    }, true);
  }

  /* ======================================================================
   * BOOT
   * ==================================================================== */

  function boot() {
    var status = U.$('#boot-status');
    function say(message) { if (status) status.textContent = message; }

    wireSetup();
    wireLogin();
    wireShell();

    global.addEventListener('error', function (ev) {
      U.logError('window', ev.error || new Error(ev.message));
    });
    global.addEventListener('unhandledrejection', function (ev) {
      U.logError('promise', ev.reason || new Error('Unhandled promise rejection'));
    });

    DB.open(say).then(function (mode) {
      DB.applySettings();

      if (mode === 'memory') {
        setTimeout(function () {
          UI.warn('No persistent storage is available in this browser, so records will be lost when the page ' +
            'is closed. Export a backup before finishing.', 'Storage unavailable');
        }, 1200);
      } else if (mode === 'localstorage') {
        setTimeout(function () {
          UI.toast('IndexedDB is unavailable here, so local storage is being used instead. Everything works, ' +
            'but capacity is smaller — see the README for how to enable IndexedDB.', 'info', 'Storage notice', 9000);
        }, 1200);
      }

      if (DB.isEmpty()) {
        show('screen-setup');
        setTimeout(function () { var f = U.$('#su-org'); if (f) f.focus(); }, 80);
        return;
      }

      var restored = Auth.restoreSession();
      if (restored) {
        Auth.startIdleWatch();
        currentRoute = parseHash();
        App.showApp();
      } else {
        App.showLogin();
      }
    }).catch(function (err) {
      U.logError('boot', err);
      say('The application could not start: ' + err.message);
      var card = U.$('.boot-card');
      if (card) {
        card.appendChild(U.el('button', {
          class: 'btn btn-primary', style: { marginTop: '16px' }, type: 'button', text: 'Reload the application',
          onclick: function () { global.location.reload(); }
        }));
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})(window);
