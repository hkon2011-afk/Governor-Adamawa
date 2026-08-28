/* ==========================================================================
 * settings.js — system settings, user administration, the audit log and
 * backup / restore.
 * ========================================================================== */
(function (global) {
  'use strict';

  var GOMS = global.GOMS;
  var U = GOMS.Utils, DB = GOMS.DB, Auth = GOMS.Auth, M = U.Money, D = U.Dates;
  GOMS.modules = GOMS.modules || {};

  var Settings = {};

  /* ======================================================================
   * BACKUP AND RESTORE
   * ==================================================================== */

  function backupFilename(prefix) {
    var s = DB.settings();
    var slug = U.norm(s.orgName).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'goms';
    return (prefix || 'goms-backup') + '-' + slug + '-' + D.today() + '.json';
  }

  function exportBackup(silent) {
    var payload = DB.exportAll();
    var ok = U.exportJSON(backupFilename(), payload);
    if (ok) {
      DB.saveSettings({ lastBackupAt: D.now() });
      GOMS.Audit.log('backup.export', 'settings', '', 'Exported a full data backup (' +
        payload.counts.transactions + ' transactions, ' + payload.counts.memos + ' memos)');
      if (!silent) GOMS.UI.success('Backup file downloaded. Store it somewhere safe.', 'Backup complete');
    } else if (!silent) {
      GOMS.UI.error('The backup file could not be created.');
    }
    return ok;
  }

  function restoreDialog() {
    var UI = GOMS.UI;
    var fileInput = U.el('input', { type: 'file', accept: 'application/json,.json', id: 'restore-file' });
    var report = U.el('div');
    var parsed = null;

    var body = U.el('div', {}, [
      U.el('p', { class: 'notice notice-danger', html:
        '<strong>Warning:</strong> restoring replaces every record currently in this system — accounts, ' +
        'transactions, memos, correspondence, staff, settings and audit history. This cannot be undone from ' +
        'inside the application.' }),
      U.el('p', { text: 'A backup of the current data is downloaded automatically before anything is replaced.' }),
      U.el('div', { class: 'field' }, [
        U.el('label', { for: 'restore-file', text: 'Backup file (.json)' }),
        fileInput
      ]),
      report
    ]);

    fileInput.addEventListener('change', function () {
      U.clear(report);
      parsed = null;
      var file = fileInput.files && fileInput.files[0];
      if (!file) return;
      U.readFileAsText(file).then(function (text) {
        var payload;
        try {
          payload = JSON.parse(text);
        } catch (err) {
          report.appendChild(U.el('p', { class: 'notice notice-danger',
            text: 'That file is not valid JSON and cannot be read as a backup.' }));
          return;
        }
        var check = DB.validateBackup(payload);
        var lines = [];
        Object.keys(check.counts).forEach(function (k) {
          if (check.counts[k]) lines.push(k + ': ' + check.counts[k]);
        });

        report.appendChild(U.el('div', { class: 'notice ' + (check.ok ? 'notice-ok' : 'notice-danger') }, [
          U.el('strong', { text: check.ok ? 'Backup structure is valid.' : 'This backup cannot be restored.' }),
          U.el('div', { class: 'small', text: check.ok
            ? ('Exported ' + (payload.exportedAt ? D.formatDateTime(payload.exportedAt) : 'at an unknown time') +
               ' by ' + (payload.exportedBy || 'unknown') + '.')
            : check.errors.join(' ') })
        ]));
        if (check.warnings.length) {
          report.appendChild(U.el('p', { class: 'notice notice-warn', text: check.warnings.join(' ') }));
        }
        if (lines.length) {
          report.appendChild(U.el('p', { class: 'small muted', text: 'Contents — ' + lines.join(', ') }));
        }
        parsed = check.ok ? payload : null;
        confirmBtn.disabled = !parsed;
      }).catch(function (err) {
        report.appendChild(U.el('p', { class: 'notice notice-danger', text: err.message }));
      });
    });

    var confirmBtn = U.el('button', {
      class: 'btn btn-danger', type: 'button', text: 'Replace all data', disabled: true,
      onclick: function () {
        if (!parsed) return;
        UI.confirm({
          title: 'Replace all data?',
          message: 'Every current record will be permanently replaced by the contents of the backup file.',
          detail: 'A safety copy of the current data will be downloaded first.',
          warning: 'You will be signed out and must sign in with an account from the restored backup.',
          confirmLabel: 'Yes, restore the backup'
        }).then(function (ok) {
          if (!ok) return;
          exportBackup(true);          // safety copy of what is about to be replaced
          setTimeout(function () {
            DB.restore(parsed).then(function () {
              GOMS.Audit.log('backup.restore', 'settings', '',
                'Restored the database from a backup exported ' + (parsed.exportedAt || 'unknown'));
              modal.close();
              Auth.logout('database restored');
              UI.success('Data restored. Please sign in again.', 'Restore complete');
              GOMS.App.showLogin('The database has been restored. Sign in with an account from the backup.');
            }).catch(function (err) {
              U.logError('restore', err);
              UI.error('The backup could not be restored: ' + err.message);
            });
          }, 700);
        });
      }
    });

    var modal = UI.modal({
      title: 'Restore from backup',
      subtitle: 'Import a previously exported JSON backup file.',
      size: 'lg',
      body: body,
      footer: [
        U.el('span', { class: 'spacer' }),
        U.el('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: function () { modal.close(); } }),
        confirmBtn
      ]
    });
  }

  Settings.exportBackup = exportBackup;
  Settings.restoreDialog = restoreDialog;

  /* ======================================================================
   * CATEGORIES
   * ==================================================================== */

  var DEFAULT_CATEGORIES = [
    ['Salaries and Allowances', 'expense'], ['Office Supplies', 'expense'], ['Transport', 'expense'],
    ['Utilities', 'expense'], ['Maintenance and Repairs', 'expense'], ['Fuel', 'expense'],
    ['Communication', 'expense'], ['Travel and Subsistence', 'expense'], ['Equipment', 'expense'],
    ['Training and Development', 'expense'], ['Projects and Capital Works', 'expense'], ['Rent', 'expense'],
    ['Professional Services', 'expense'], ['Security Services', 'expense'], ['Welfare', 'expense'],
    ['Other Expenditure', 'expense'],
    ['Government Allocation', 'income'], ['Internally Generated Revenue', 'income'],
    ['Grants and Donations', 'income'], ['Receipts and Fees', 'income'], ['Licences and Permits', 'income'],
    ['Refunds', 'income'], ['Other Income', 'income'],
    ['Reconciliation Adjustment', 'both']
  ];

  Settings.seedCategories = function () {
    if (DB.all('categories').length) return Promise.resolve([]);
    var rows = DEFAULT_CATEGORIES.map(function (pair) {
      return { id: U.uid('cat'), name: pair[0], type: pair[1], active: true, system: true };
    });
    return DB.putMany('categories', rows);
  };

  function categoryForm(existing) {
    return GOMS.UI.formModal({
      title: existing ? 'Edit category' : 'New category',
      submitLabel: existing ? 'Save changes' : 'Add category',
      size: 'md', columns: 1,
      values: existing || { type: 'expense', active: true },
      fields: [
        { name: 'name', label: 'Category name', type: 'text', required: true, full: true },
        { name: 'type', label: 'Applies to', type: 'select', required: true, full: true,
          options: [{ value: 'expense', label: 'Expenditure' }, { value: 'income', label: 'Income' },
            { value: 'both', label: 'Both' }] },
        { name: 'active', label: 'Active (available when recording transactions)', type: 'checkbox', full: true }
      ],
      onSubmit: function (v) {
        if (DB.find('categories', function (c) {
          return U.norm(c.name) === U.norm(v.name) && c.id !== (existing && existing.id);
        })) throw new Error('A category with that name already exists.');

        var oldName = existing && existing.name;
        var record = Object.assign({}, existing || { id: U.uid('cat'), system: false }, {
          name: v.name, type: v.type, active: !!v.active
        });
        return DB.put('categories', record).then(function (saved) {
          // Keep historic transactions and budgets pointing at the renamed category.
          if (oldName && oldName !== saved.name) {
            DB.filter('transactions', function (t) { return t.category === oldName; })
              .forEach(function (t) { t.category = saved.name; DB.put('transactions', t); });
            DB.filter('budgets', function (b) { return b.category === oldName; })
              .forEach(function (b) { b.category = saved.name; DB.put('budgets', b); });
          }
          GOMS.Audit.log(existing ? 'category.edit' : 'category.create', 'settings', saved.id,
            (existing ? 'Renamed category to "' : 'Created category "') + saved.name + '"');
          GOMS.UI.success('Category saved.');
          GOMS.App.refresh();
        });
      }
    });
  }

  function categoriesPanel() {
    var UI = GOMS.UI;
    var rows = U.sortBy(DB.all('categories'), 'name');

    return UI.dataTable({
      id: 'categories-table', module: 'settings', title: 'categories',
      rows: rows, pageSize: 10,
      searchFields: ['name', 'type'],
      filters: [{ key: 'type', label: 'Type', allLabel: 'All types',
        options: [{ value: 'expense', label: 'Expenditure' }, { value: 'income', label: 'Income' },
          { value: 'both', label: 'Both' }] }],
      sort: { key: 'name', dir: 'asc' },
      columns: [
        { key: 'name', label: 'Category', sortable: true },
        { key: 'type', label: 'Applies to', sortable: true,
          value: function (c) { return { expense: 'Expenditure', income: 'Income', both: 'Both' }[c.type] || c.type; } },
        { key: '_used', label: 'Transactions', align: 'right',
          value: function (c) { return String(DB.count('transactions', function (t) { return t.category === c.name; })); } },
        { key: 'active', label: 'Status', width: '100px',
          node: function (c) { return UI.badge(c.active === false ? 'Inactive' : 'Active'); },
          csv: function (c) { return c.active === false ? 'Inactive' : 'Active'; } },
        { key: '_actions', label: 'Actions' }
      ],
      rowActions: [
        { label: 'Edit', perm: 'settings:manage', onClick: categoryForm },
        { label: 'Delete', perm: 'settings:manage', danger: true, onClick: function (c) {
          var used = DB.count('transactions', function (t) { return t.category === c.name; }) +
            DB.count('budgets', function (b) { return b.category === c.name; });
          if (used) {
            UI.error('This category is used by ' + U.pluralise(used, 'record') +
              '. Mark it inactive instead of deleting it.', 'Cannot delete');
            return;
          }
          UI.confirmDelete('category', 'The category "' + c.name + '" is not used by any record.')
            .then(function (ok) {
              if (!ok) return;
              DB.remove('categories', c.id).then(function () {
                GOMS.Audit.log('category.delete', 'settings', c.id, 'Deleted category "' + c.name + '"');
                UI.success('Category deleted.');
                GOMS.App.refresh();
              });
            });
        } }
      ],
      toolbar: [Auth.can('settings:manage')
        ? UI.button('+ New category', function () { categoryForm(null); }, 'btn-primary', { small: true }) : null],
      exportName: 'categories',
      empty: { icon: '🏷️', title: 'No categories', message: 'Add categories so transactions can be classified.',
        actionLabel: '+ New category', onAction: function () { categoryForm(null); } }
    });
  }

  /* ======================================================================
   * SETTINGS FORMS
   * ==================================================================== */

  function organisationForm() {
    var s = DB.settings();
    return GOMS.UI.formModal({
      title: 'Organisation details',
      subtitle: 'These appear on the letterhead of every printed document.',
      submitLabel: 'Save details',
      values: s,
      fields: [
        { name: 'orgName', label: 'Organisation name', type: 'text', required: true, full: true },
        { name: 'deptName', label: 'Department / office', type: 'text', required: true, full: true },
        { name: 'address', label: 'Address', type: 'text', full: true },
        { name: 'phone', label: 'Telephone', type: 'tel' },
        { name: 'email', label: 'Email', type: 'email' },
        { name: 'website', label: 'Website', type: 'text' },
        { name: 'logo', label: 'Logo / crest', type: 'file', full: true,
          accept: 'image/png,image/jpeg,image/svg+xml,image/webp', maxSize: 512 * 1024,
          help: 'PNG, JPEG, SVG or WebP up to 512 KB. Printed at the top-left of documents.' }
      ],
      onSubmit: function (v) {
        return DB.saveSettings({
          orgName: v.orgName, deptName: v.deptName, address: v.address,
          phone: v.phone, email: v.email, website: v.website,
          logo: v.logo || s.logo || null
        }).then(function () {
          GOMS.Audit.log('settings.organisation', 'settings', '', 'Updated organisation details');
          GOMS.UI.success('Organisation details saved.');
          GOMS.App.refresh();
        });
      }
    });
  }

  function financialForm() {
    var s = DB.settings();
    var fy = DB.financialYear();
    return GOMS.UI.formModal({
      title: 'Financial configuration',
      subtitle: 'Currency, financial year and budget warning thresholds.',
      submitLabel: 'Save configuration',
      values: {
        currency: s.currency, dateFormat: s.dateFormat,
        fyLabel: fy.label, fyStart: fy.start, fyEnd: fy.end,
        attention: (s.budgetThresholds || {}).attention || 75,
        warning: (s.budgetThresholds || {}).warning || 90
      },
      fields: [
        { name: 'currency', label: 'Currency', type: 'select', required: true,
          options: ['GBP', 'USD', 'EUR', 'NGN', 'GHS', 'KES', 'ZAR', 'CAD', 'AUD', 'INR', 'JPY'].map(function (c) {
            return { value: c, label: c + ' — ' + M.symbolFor(c) };
          }),
          help: 'Applies everywhere immediately. Existing amounts are not converted.' },
        { name: 'dateFormat', label: 'Date format', type: 'select', required: true,
          options: ['DD/MM/YYYY', 'MM/DD/YYYY', 'YYYY-MM-DD', 'D MMM YYYY'] },
        { name: 'fyLabel', label: 'Financial year label', type: 'text', required: true, placeholder: 'e.g. 2026/27' },
        { name: 'fyStart', label: 'Financial year start', type: 'date', required: true },
        { name: 'fyEnd', label: 'Financial year end', type: 'date', required: true,
          validate: function (value, all) {
            if (value && all.fyStart && value <= all.fyStart) return 'The year end must be after the year start.';
            return null;
          } },
        { type: 'section', label: 'Budget warning thresholds' },
        { name: 'attention', label: 'Attention threshold (%)', type: 'number', required: true,
          min: 1, max: 100, integer: true, help: 'Budget lines are flagged for attention at this utilisation.' },
        { name: 'warning', label: 'Warning threshold (%)', type: 'number', required: true,
          min: 1, max: 200, integer: true,
          validate: function (value, all) {
            if (Number(value) <= Number(all.attention)) return 'The warning threshold must be above the attention threshold.';
            return null;
          } }
      ],
      onSubmit: function (v) {
        return DB.saveSettings({
          currency: v.currency, dateFormat: v.dateFormat,
          financialYear: { label: v.fyLabel, start: v.fyStart, end: v.fyEnd },
          budgetThresholds: { attention: Number(v.attention), warning: Number(v.warning) }
        }).then(function () {
          GOMS.Audit.log('settings.financial', 'settings', '',
            'Updated financial configuration: currency ' + v.currency + ', financial year ' + v.fyLabel);
          GOMS.UI.success('Financial configuration saved.');
          GOMS.App.refresh();
        });
      }
    });
  }

  function numberingForm() {
    var s = DB.settings();
    var n = s.numbering || DB.defaultSettings().numbering;
    var series = [
      ['memo', 'Memos'], ['expense', 'Expenses'], ['income', 'Income'], ['payment', 'Payment requests'],
      ['receipt', 'Receipts'], ['incoming', 'Incoming mail'], ['outgoing', 'Outgoing mail'],
      ['record', 'Archive records'], ['document', 'Generated documents'], ['asset', 'Assets'],
      ['item', 'Inventory items'], ['meeting', 'Meetings'], ['task', 'Tasks'],
      ['vendor', 'Vendors'], ['staff', 'Staff'], ['account', 'Accounts']
    ];

    return GOMS.UI.formModal({
      title: 'Document numbering',
      subtitle: 'Prefixes used when numbers are generated, e.g. MEMO-' + new Date().getFullYear() + '-0001.',
      submitLabel: 'Save numbering',
      values: Object.assign({ pad: n.pad, includeYear: n.includeYear !== false },
        series.reduce(function (acc, pair) { acc[pair[0]] = n[pair[0]] || pair[0].toUpperCase(); return acc; }, {})),
      fields: [].concat(
        series.map(function (pair) {
          return { name: pair[0], label: pair[1] + ' prefix', type: 'text', required: true, maxlength: 10 };
        }),
        [
          { type: 'section', label: 'Format' },
          { name: 'pad', label: 'Digits in the sequence', type: 'number', required: true, min: 2, max: 8, integer: true },
          { name: 'includeYear', label: 'Include the year in generated numbers', type: 'checkbox', full: true }
        ]
      ),
      onSubmit: function (v) {
        var numbering = { pad: Number(v.pad), includeYear: !!v.includeYear };
        series.forEach(function (pair) { numbering[pair[0]] = U.sanitise(v[pair[0]], 10).toUpperCase(); });
        return DB.saveSettings({ numbering: numbering }).then(function () {
          GOMS.Audit.log('settings.numbering', 'settings', '', 'Updated document numbering formats');
          GOMS.UI.success('Numbering settings saved. Existing numbers are unchanged.');
          GOMS.App.refresh();
        });
      }
    });
  }

  function securityForm() {
    var s = DB.settings();
    var sec = s.security || {};
    return GOMS.UI.formModal({
      title: 'Security and approvals',
      submitLabel: 'Save settings',
      size: 'md',
      values: {
        sessionTimeoutMinutes: sec.sessionTimeoutMinutes || 30,
        requireApprovalForPayment: sec.requireApprovalForPayment !== false,
        requireReviewForMemo: sec.requireReviewForMemo !== false,
        backupReminderDays: s.backupReminderDays || 7
      },
      fields: [
        { name: 'sessionTimeoutMinutes', label: 'Session timeout (minutes)', type: 'number', required: true,
          min: 1, max: 480, integer: true, full: true,
          help: 'The user is signed out automatically after this period of inactivity.' },
        { name: 'backupReminderDays', label: 'Backup reminder after (days)', type: 'number', required: true,
          min: 1, max: 90, integer: true, full: true,
          help: 'A notification appears when the last backup is older than this.' },
        { name: 'requireApprovalForPayment', label: 'Payment requests must be approved before they can be paid',
          type: 'checkbox', full: true },
        { name: 'requireReviewForMemo', label: 'Memos should be reviewed before approval', type: 'checkbox', full: true }
      ],
      onSubmit: function (v) {
        return DB.saveSettings({
          security: {
            sessionTimeoutMinutes: Number(v.sessionTimeoutMinutes),
            requireApprovalForPayment: !!v.requireApprovalForPayment,
            requireReviewForMemo: !!v.requireReviewForMemo
          },
          backupReminderDays: Number(v.backupReminderDays)
        }).then(function () {
          GOMS.Audit.log('settings.security', 'settings', '', 'Updated security and approval settings');
          GOMS.UI.success('Security settings saved.');
          GOMS.App.refresh();
        });
      }
    });
  }

  function templateForm() {
    var s = DB.settings();
    return GOMS.UI.formModal({
      title: 'Default memo template',
      subtitle: 'Pre-filled into the body of every new memo.',
      submitLabel: 'Save template',
      size: 'lg', columns: 1,
      values: { memoTemplate: s.memoTemplate },
      fields: [
        { name: 'memoTemplate', label: 'Memo body template', type: 'textarea', full: true, tall: true, rows: 14 }
      ],
      onSubmit: function (v) {
        return DB.saveSettings({ memoTemplate: v.memoTemplate }).then(function () {
          GOMS.Audit.log('settings.template', 'settings', '', 'Updated the default memo template');
          GOMS.UI.success('Memo template saved.');
        });
      }
    });
  }

  /* ======================================================================
   * SETTINGS MODULE
   * ==================================================================== */

  GOMS.modules.settings = {
    title: 'Settings', icon: '⚙️', perm: 'settings:view',
    render: function (host) {
      var UI = GOMS.UI;
      var s = DB.settings();
      var fy = DB.financialYear();
      var canManage = Auth.can('settings:manage');
      var stats = DB.stats();

      host.appendChild(UI.pageHeader({
        title: 'Settings',
        subtitle: 'System configuration, categories, data backup and diagnostics.'
      }));

      /* -- organisation -- */
      host.appendChild(UI.panel('Organisation', [
        UI.definitionList([
          { label: 'Organisation', value: s.orgName },
          { label: 'Department', value: s.deptName },
          { label: 'Address', value: s.address },
          { label: 'Telephone', value: s.phone },
          { label: 'Email', value: s.email },
          { label: 'Website', value: s.website },
          { label: 'Logo', node: s.logo && s.logo.dataUrl
            ? U.el('img', { src: s.logo.dataUrl, alt: 'Organisation logo', style: { maxHeight: '52px' } })
            : U.el('span', { class: 'muted', text: 'Not set — initials are printed instead' }) }
        ])
      ], canManage ? UI.button('Edit organisation', organisationForm, 'btn-primary', { small: true }) : null));

      /* -- financial -- */
      host.appendChild(UI.panel('Financial configuration', [
        UI.definitionList([
          { label: 'Currency', value: s.currency + '  (' + M.symbolFor(s.currency) + ')' },
          { label: 'Date format', value: s.dateFormat },
          { label: 'Financial year', value: fy.label + ' — ' + D.format(fy.start) + ' to ' + D.format(fy.end) },
          { label: 'Budget attention threshold', value: (s.budgetThresholds || {}).attention + '%' },
          { label: 'Budget warning threshold', value: (s.budgetThresholds || {}).warning + '%' }
        ])
      ], canManage ? UI.button('Edit financial settings', financialForm, 'btn-primary', { small: true }) : null));

      /* -- numbering -- */
      var n = s.numbering || {};
      var sample = function (key) {
        return (n[key] || key.toUpperCase()) + '-' + (n.includeYear !== false ? new Date().getFullYear() + '-' : '') +
          String(1).padStart(Number(n.pad) || 4, '0');
      };
      host.appendChild(UI.panel('Document numbering', [
        UI.definitionList([
          { label: 'Memos', value: sample('memo') },
          { label: 'Expenses', value: sample('expense') },
          { label: 'Income', value: sample('income') },
          { label: 'Payments', value: sample('payment') },
          { label: 'Receipts', value: sample('receipt') },
          { label: 'Sequence digits', value: String(n.pad || 4) },
          { label: 'Year included', value: n.includeYear !== false ? 'Yes' : 'No' }
        ])
      ], canManage ? UI.button('Edit numbering', numberingForm, 'btn-primary', { small: true }) : null));

      /* -- security -- */
      var sec = s.security || {};
      host.appendChild(UI.panel('Security and approvals', [
        UI.definitionList([
          { label: 'Session timeout', value: (sec.sessionTimeoutMinutes || 30) + ' minutes of inactivity' },
          { label: 'Password storage', value: Auth.hashAlgorithmLabel() },
          { label: 'Payment approval required', value: sec.requireApprovalForPayment !== false ? 'Yes' : 'No' },
          { label: 'Memo review expected', value: sec.requireReviewForMemo !== false ? 'Yes' : 'No' },
          { label: 'Backup reminder', value: 'After ' + (s.backupReminderDays || 7) + ' days' }
        ]),
        U.el('p', { class: 'notice notice-warn', text:
          'This application stores everything in this browser on this computer. It is not equivalent to a ' +
          'secure multi-user government server. Anyone with access to this computer profile can read the ' +
          'underlying database directly. See the README before using it for official records.' })
      ], canManage ? UI.button('Edit security settings', securityForm, 'btn-primary', { small: true }) : null));

      /* -- templates -- */
      host.appendChild(UI.panel('Default memo template', [
        U.el('pre', { class: 'small', style: { whiteSpace: 'pre-wrap', margin: 0, color: 'var(--ink-mid)' },
          text: U.truncate(s.memoTemplate || '(empty)', 400) })
      ], canManage ? UI.button('Edit template', templateForm, 'btn-primary', { small: true }) : null));

      /* -- categories -- */
      host.appendChild(UI.panel('Transaction categories', [categoriesPanel()], null, true));

      /* -- backup -- */
      var lastBackup = s.lastBackupAt
        ? D.formatDateTime(s.lastBackupAt) + ' (' + U.pluralise(Math.max(0, D.daysBetween(D.dateOnly(s.lastBackupAt), D.today())), 'day') + ' ago)'
        : 'Never';
      host.appendChild(UI.panel('Backup and restore', [
        UI.definitionList([
          { label: 'Storage backend', value: stats.mode },
          { label: 'Records stored', value: String(stats.total) },
          { label: 'Approximate size', value: U.formatBytes(stats.approxBytes) },
          { label: 'Last backup', value: lastBackup }
        ]),
        U.el('p', { class: 'notice notice-info', text:
          'A backup is a single JSON file containing every record and setting. Keep copies outside this computer. ' +
          'Restoring replaces all current data and downloads a safety copy first.' }),
        U.el('div', { class: 'btn-row' }, [
          Auth.can('settings:manage') ? UI.button('Export backup', function () { exportBackup(); }, 'btn-primary') : null,
          Auth.isAdmin() ? UI.button('Restore from backup', restoreDialog, 'btn-danger') : null
        ].filter(Boolean))
      ]));

      /* -- diagnostics -- */
      var errorRows = U.errorLog.slice().reverse();
      host.appendChild(UI.panel('Diagnostics', [
        UI.definitionList(DB.STORES.map(function (store) {
          return { label: store, value: String(stats.stores[store]) };
        })),
        U.el('h3', { class: 'upper-label', style: { marginTop: '18px' }, text: 'Recent application errors' }),
        errorRows.length
          ? U.el('div', { class: 'split-list' }, errorRows.slice(0, 8).map(function (e) {
              return U.el('div', {}, [
                U.el('div', { class: 'small', text: D.formatDateTime(e.at) + ' — ' + e.context }),
                U.el('div', { class: 'small muted', text: e.message })
              ]);
            }))
          : U.el('p', { class: 'muted', text: 'No errors recorded in this session.' })
      ]));

      /* -- danger zone -- */
      if (Auth.isAdmin()) {
        host.appendChild(UI.panel('Danger zone', [
          U.el('p', { class: 'notice notice-danger', text:
            'These actions permanently remove data from this computer. Export a backup first.' }),
          U.el('div', { class: 'btn-row' }, [
            UI.button('Clear demonstration data', function () {
              UI.confirm({
                title: 'Clear all operational data?',
                message: 'Every account, transaction, memo, document, staff record, asset and log entry will be ' +
                  'deleted. User accounts and settings are kept so you can sign in again.',
                detail: 'Use this to clear demonstration data before entering real records.',
                warning: 'Export a backup first if you might need this data again.',
                confirmLabel: 'Delete all operational data'
              }).then(function (ok) {
                if (!ok) return;
                DB.clearAll(['users', 'settings', 'counters']).then(function () {
                  return Settings.seedCategories();
                }).then(function () {
                  return DB.saveSettings({ demoLoaded: false });
                }).then(function () {
                  GOMS.Audit.log('settings.purge', 'settings', '', 'Cleared all operational data');
                  UI.success('Operational data cleared.');
                  GOMS.App.go('dashboard');
                });
              });
            }, 'btn-danger'),
            UI.button('Purge audit entries older than 12 months', function () {
              var cutoff = D.addMonths(D.today(), -12);
              var doomed = DB.filter('audit', function (a) { return D.dateOnly(a.at) < cutoff; });
              if (!doomed.length) { UI.toast('There are no audit entries older than 12 months.', 'info'); return; }
              UI.confirm({
                title: 'Purge ' + doomed.length + ' audit entries?',
                message: 'Audit entries recorded before ' + D.format(cutoff) + ' will be permanently removed.',
                confirmLabel: 'Purge entries'
              }).then(function (ok) {
                if (!ok) return;
                DB.removeWhere('audit', function (a) { return D.dateOnly(a.at) < cutoff; }).then(function (count) {
                  GOMS.Audit.log('audit.purge', 'settings', '', 'Purged ' + count + ' audit entries older than ' + cutoff);
                  UI.success(count + ' audit entries purged.');
                  GOMS.App.refresh();
                });
              });
            }, 'btn-danger')
          ])
        ]));
      }
    }
  };

  /* ======================================================================
   * USERS AND ROLES
   * ==================================================================== */

  function permissionEditor(user, currentPermissions) {
    var table = U.el('table');
    var head = U.el('tr', {}, [U.el('th', { text: 'Module', scope: 'col' })]);
    Auth.ACTIONS.forEach(function (a) {
      head.appendChild(U.el('th', { scope: 'col', text: U.titleCase(a) }));
    });
    table.appendChild(U.el('thead', {}, [head]));

    var body = U.el('tbody');
    var boxes = [];
    Auth.MODULES.forEach(function (mod) {
      var tr = U.el('tr', {}, [U.el('th', { scope: 'row', text: mod.label })]);
      Auth.ACTIONS.forEach(function (action) {
        var key = mod.key + ':' + action;
        var cb = U.el('input', {
          type: 'checkbox', 'aria-label': mod.label + ' — ' + action,
          checked: currentPermissions.indexOf('*') !== -1 || currentPermissions.indexOf(key) !== -1
        });
        cb.dataset.perm = key;
        boxes.push(cb);
        tr.appendChild(U.el('td', {}, [cb]));
      });
      body.appendChild(tr);
    });
    table.appendChild(body);

    return {
      node: U.el('div', { class: 'perm-grid' }, [table]),
      read: function () {
        return boxes.filter(function (b) { return b.checked; }).map(function (b) { return b.dataset.perm; });
      },
      setAll: function (permissions) {
        boxes.forEach(function (b) {
          b.checked = permissions.indexOf('*') !== -1 || permissions.indexOf(b.dataset.perm) !== -1;
        });
      }
    };
  }

  function userForm(existing) {
    var UI = GOMS.UI;
    var isNew = !existing;
    var roleOptions = Object.keys(Auth.ROLES).map(function (r) {
      return { value: r, label: Auth.ROLES[r].label };
    });

    var fields = [
      { name: 'fullName', label: 'Full name', type: 'text', required: true },
      { name: 'username', label: 'Username', type: 'text', required: true, readonly: !isNew,
        help: isNew ? 'Letters, numbers, dot, dash and underscore. Cannot be changed later.' : 'Usernames cannot be changed.' },
      { name: 'role', label: 'Role', type: 'select', required: true, options: roleOptions,
        help: 'The role sets the default permissions, which can then be adjusted individually.' },
      { name: 'position', label: 'Position', type: 'text' },
      { name: 'department', label: 'Department', type: 'select', options: DB.departments(), placeholder: 'Not specified' },
      { name: 'email', label: 'Email', type: 'email' },
      { name: 'phone', label: 'Telephone', type: 'tel' },
      { name: 'status', label: 'Status', type: 'select', required: true,
        options: [{ value: 'active', label: 'Active' }, { value: 'disabled', label: 'Disabled' }] }
    ];
    if (isNew) {
      fields.push({ name: 'password', label: 'Initial password', type: 'password', required: true, minlength: 8,
        help: 'At least 8 characters. Stored only as a salted hash.' });
      fields.push({ name: 'password2', label: 'Confirm password', type: 'password', required: true,
        validate: function (value, all) { return value === all.password ? null : 'The passwords do not match.'; } });
      fields.push({ name: 'mustChangePassword', label: 'Require a password change at first sign-in', type: 'checkbox', full: true });
    }

    var current = existing ? Auth.permissionsFor(existing) : Auth.defaultPermissions('user');
    var editor = permissionEditor(existing, current);
    var customise = { on: existing ? Array.isArray(existing.permissions) && existing.permissions.length > 0 : false };

    var permBlock = U.el('div', { class: 'field field-full' }, [
      U.el('div', { class: 'lbl', text: 'Permissions' }),
      U.el('p', { class: 'field-hint',
        text: 'Leave as role defaults, or tick individual permissions to override them for this user.' }),
      U.el('div', { class: 'btn-row', style: { marginBottom: '8px' } }, [
        UI.button('Use role defaults', function () {
          var roleSel = U.$('select[name=role]', form);
          editor.setAll(Auth.defaultPermissions(roleSel ? roleSel.value : 'user'));
          customise.on = false;
          UI.toast('Permissions reset to the role defaults.', 'info');
        }, '', { small: true }),
        UI.button('Customise', function () {
          customise.on = true;
          UI.toast('Individual permissions will now be saved for this user.', 'info');
        }, '', { small: true })
      ]),
      editor.node
    ]);

    var form = null;

    return UI.formModal({
      title: isNew ? 'New user account' : 'Edit user: ' + existing.username,
      subtitle: isNew ? 'Create a sign-in account with a role and permissions.' : null,
      submitLabel: isNew ? 'Create user' : 'Save changes',
      size: 'xl',
      values: existing || { role: 'user', status: 'active', mustChangePassword: true },
      fields: fields,
      onSubmit: function (v) {
        var permissions = customise.on ? editor.read() : null;

        if (isNew) {
          return Auth.createUser({
            username: v.username, fullName: v.fullName, role: v.role, position: v.position,
            department: v.department, email: v.email, phone: v.phone, status: v.status,
            password: v.password, mustChangePassword: v.mustChangePassword,
            permissions: permissions
          }).then(function (user) {
            GOMS.Audit.log('user.create', 'users', user.id,
              'Created user "' + user.username + '" with role ' + user.role);
            UI.success('User account created for ' + user.fullName + '.');
            GOMS.App.refresh();
          });
        }

        var me = Auth.currentUser();
        if (me && me.id === existing.id && v.status === 'disabled') {
          throw new Error('You cannot disable your own account.');
        }
        if (me && me.id === existing.id && v.role !== 'admin' && existing.role === 'admin') {
          var otherAdmins = DB.filter('users', function (u) {
            return u.role === 'admin' && u.status === 'active' && u.id !== existing.id;
          });
          if (!otherAdmins.length) throw new Error('There must be at least one active administrator.');
        }

        var record = Object.assign({}, existing, {
          fullName: v.fullName, role: v.role, position: v.position, department: v.department,
          email: v.email, phone: v.phone, status: v.status,
          permissions: permissions
        });
        return DB.put('users', record).then(function (saved) {
          GOMS.Audit.log('user.edit', 'users', saved.id,
            'Updated user "' + saved.username + '": role ' + saved.role + ', status ' + saved.status);
          UI.success('User account updated.');
          GOMS.App.refresh();
        });
      },
      extraFooter: []
    }).then(function (result) {
      return result;
    });
  }

  function resetPasswordDialog(user) {
    return GOMS.UI.formModal({
      title: 'Reset password for ' + user.username,
      subtitle: 'The user should change this password after signing in.',
      submitLabel: 'Set new password',
      size: 'md', columns: 1,
      fields: [
        { name: 'password', label: 'New password', type: 'password', required: true, minlength: 8, full: true },
        { name: 'password2', label: 'Confirm password', type: 'password', required: true, full: true,
          validate: function (value, all) { return value === all.password ? null : 'The passwords do not match.'; } }
      ],
      onSubmit: function (v) {
        return Auth.setPassword(user.id, v.password).then(function () {
          GOMS.UI.success('Password reset for ' + user.username + '.');
        });
      }
    });
  }

  Settings.changePasswordDialog = function () {
    var user = Auth.currentUser();
    if (!user) return;
    return GOMS.UI.formModal({
      title: 'Change your password',
      submitLabel: 'Change password',
      size: 'md', columns: 1,
      fields: [
        { name: 'current', label: 'Current password', type: 'password', required: true, full: true },
        { name: 'password', label: 'New password', type: 'password', required: true, minlength: 8, full: true },
        { name: 'password2', label: 'Confirm new password', type: 'password', required: true, full: true,
          validate: function (value, all) { return value === all.password ? null : 'The passwords do not match.'; } }
      ],
      onSubmit: function (v) {
        return Auth.verifyPassword(v.current, user.credential).then(function (valid) {
          if (!valid) throw new Error('Your current password is incorrect.');
          return Auth.setPassword(user.id, v.password);
        }).then(function () {
          GOMS.UI.success('Your password has been changed.');
        });
      }
    });
  };

  GOMS.modules.users = {
    title: 'Users & Roles', icon: '🔑', perm: 'users:view',
    render: function (host) {
      var UI = GOMS.UI;
      var rows = U.sortBy(DB.all('users'), 'fullName');
      var me = Auth.currentUser();

      host.appendChild(UI.pageHeader({
        title: 'Users and roles',
        subtitle: 'Sign-in accounts, roles and granular permissions.',
        actions: [Auth.can('users:create')
          ? UI.button('+ New user', function () { userForm(null); }, 'btn-primary') : null]
      }));

      var roleCards = U.el('div', { class: 'grid grid-3' });
      Object.keys(Auth.ROLES).forEach(function (key) {
        var role = Auth.ROLES[key];
        var count = rows.filter(function (u) { return u.role === key; }).length;
        roleCards.appendChild(U.el('div', { class: 'acct-card' }, [
          U.el('div', { class: 'ac-top' }, [
            U.el('div', { class: 'ac-name', text: role.label }),
            UI.badge(U.pluralise(count, 'user'))
          ]),
          U.el('p', { class: 'small muted', text: role.description }),
          U.el('p', { class: 'small mid', text: key === 'admin' ? 'All permissions'
            : U.pluralise(Auth.defaultPermissions(key).length, 'default permission') })
        ]));
      });
      host.appendChild(UI.panel('Roles', roleCards));

      host.appendChild(UI.dataTable({
        id: 'users-table', module: 'users', title: 'users',
        rows: rows,
        searchFields: ['username', 'fullName', 'email', 'department', 'position'],
        filters: [
          { key: 'role', label: 'Role', allLabel: 'All roles',
            options: Object.keys(Auth.ROLES).map(function (r) { return { value: r, label: Auth.ROLES[r].label }; }) },
          { key: 'status', label: 'Status', allLabel: 'All statuses',
            options: [{ value: 'active', label: 'Active' }, { value: 'disabled', label: 'Disabled' }] }
        ],
        sort: { key: 'fullName', dir: 'asc' },
        columns: [
          { key: 'username', label: 'Username', sortable: true, class: 'mono' },
          { key: 'fullName', label: 'Full name', sortable: true },
          { key: 'role', label: 'Role', sortable: true,
            value: function (u) { return (Auth.ROLES[u.role] || {}).label || u.role; } },
          { key: 'department', label: 'Department', sortable: true },
          { key: 'email', label: 'Email' },
          { key: '_perms', label: 'Permissions',
            value: function (u) {
              return Array.isArray(u.permissions) && u.permissions.length
                ? 'Custom (' + u.permissions.length + ')' : 'Role defaults';
            } },
          { key: 'lastLoginAt', label: 'Last sign-in', sortable: true,
            value: function (u) { return u.lastLoginAt ? D.formatDateTime(u.lastLoginAt) : 'Never'; },
            sortValue: function (u) { return u.lastLoginAt || ''; } },
          { key: 'status', label: 'Status', sortable: true, width: '95px',
            node: function (u) { return UI.badge(U.titleCase(u.status)); },
            csv: function (u) { return u.status; } },
          { key: '_actions', label: 'Actions' }
        ],
        rowActions: [
          { label: 'Edit', perm: 'users:edit', onClick: function (u) { userForm(u); } },
          { label: 'Reset password', perm: 'users:manage', onClick: resetPasswordDialog },
          { label: 'Delete', perm: 'users:delete', danger: true, onClick: function (u) {
            if (me && me.id === u.id) { UI.error('You cannot delete your own account.', 'Not allowed'); return; }
            var admins = DB.filter('users', function (x) { return x.role === 'admin' && x.status === 'active'; });
            if (u.role === 'admin' && admins.length <= 1) {
              UI.error('There must be at least one active administrator.', 'Not allowed'); return;
            }
            UI.confirmDelete('user account', 'The account "' + u.username + '" will be removed. ' +
              'Records they created are not affected.').then(function (ok) {
              if (!ok) return;
              DB.remove('users', u.id).then(function () {
                GOMS.Audit.log('user.delete', 'users', u.id, 'Deleted user account "' + u.username + '"');
                UI.success('User account deleted.');
                GOMS.App.refresh();
              });
            });
          } }
        ],
        onRowClick: function (u) {
          var perms = Auth.permissionsFor(u);
          UI.detail({
            title: u.fullName,
            subtitle: u.username + ' · ' + ((Auth.ROLES[u.role] || {}).label || u.role),
            actions: Auth.can('users:edit') ? [UI.button('Edit', function () { userForm(u); })] : [],
            sections: [
              { items: [
                { label: 'Username', value: u.username },
                { label: 'Role', value: (Auth.ROLES[u.role] || {}).label || u.role },
                { label: 'Position', value: u.position },
                { label: 'Department', value: u.department },
                { label: 'Email', value: u.email },
                { label: 'Telephone', value: u.phone },
                { label: 'Status', node: UI.badge(U.titleCase(u.status)) },
                { label: 'Created', value: D.formatDateTime(u.createdAt) },
                { label: 'Last sign-in', value: u.lastLoginAt ? D.formatDateTime(u.lastLoginAt) : 'Never' },
                { label: 'Password storage', value: (u.credential && u.credential.algo) || 'unknown' }
              ] },
              { title: 'Effective permissions (' + (perms.indexOf('*') !== -1 ? 'all' : perms.length) + ')',
                node: perms.indexOf('*') !== -1
                  ? U.el('p', { text: 'Unrestricted access to every module.' })
                  : U.el('div', { class: 'chip-row' }, perms.map(function (p) {
                      return U.el('span', { class: 'badge', text: p });
                    })) }
            ]
          });
        },
        exportName: 'users',
        empty: { icon: '🔑', title: 'No users', message: 'At least one administrator account is required.' }
      }));
    }
  };

  /* ======================================================================
   * AUDIT LOG
   * ==================================================================== */

  GOMS.modules.audit = {
    title: 'Audit Log', icon: '🛡️', perm: 'audit:view',
    render: function (host) {
      var UI = GOMS.UI;
      var rows = U.sortBy(DB.all('audit'), 'at', 'desc');

      host.appendChild(UI.pageHeader({
        title: 'Audit log',
        subtitle: 'Append-only record of significant actions. Entries cannot be edited from the interface.'
      }));

      if (rows.length) {
        var today = rows.filter(function (a) { return D.dateOnly(a.at) === D.today(); });
        host.appendChild(U.el('div', { class: 'kpi-grid' }, [
          UI.kpi({ label: 'Total entries', value: String(rows.length) }),
          UI.kpi({ label: 'Today', tone: 'info', value: String(today.length) }),
          UI.kpi({ label: 'Users recorded', value: String(U.unique(rows.map(function (a) { return a.userName; })).length) }),
          UI.kpi({ label: 'Deletions', tone: 'danger',
            value: String(rows.filter(function (a) { return /delete|void|purge/.test(a.action); }).length) })
        ]));
      }

      host.appendChild(UI.dataTable({
        id: 'audit-table', module: 'audit', title: 'audit entries',
        rows: rows, pageSize: 25,
        searchFields: ['userName', 'action', 'module', 'description', 'recordId'],
        filters: [
          { key: 'module', label: 'Module', allLabel: 'All modules',
            options: U.unique(rows.map(function (a) { return a.module; })).sort() },
          { key: 'userName', label: 'User', allLabel: 'All users',
            options: U.unique(rows.map(function (a) { return a.userName; })).sort() },
          { key: '_action', label: 'Action type', allLabel: 'All actions',
            options: [
              { value: 'create', label: 'Creations' }, { value: 'edit', label: 'Edits' },
              { value: 'delete', label: 'Deletions' }, { value: 'login', label: 'Sign-ins' },
              { value: 'print', label: 'Printing' }, { value: 'export', label: 'Exports' },
              { value: 'backup', label: 'Backup / restore' }, { value: 'workflow', label: 'Approvals' }
            ],
            match: function (a, v) { return a.action.indexOf(v) !== -1; } },
          GOMS.Finance.periodFilter('at')
        ],
        sort: { key: 'at', dir: 'desc' },
        columns: [
          { key: 'at', label: 'Date and time', sortable: true, width: '150px',
            value: function (a) { return D.formatDateTime(a.at); }, sortValue: function (a) { return a.at; },
            csv: function (a) { return a.at; } },
          { key: 'userName', label: 'User', sortable: true },
          { key: 'userRole', label: 'Role', sortable: true, width: '100px' },
          { key: 'action', label: 'Action', sortable: true, class: 'mono' },
          { key: 'module', label: 'Module', sortable: true, width: '110px' },
          { key: 'description', label: 'Description' }
        ],
        exportName: 'audit-log',
        onPrint: function (filtered) {
          var html = GOMS.Doc.render({
            title: 'Audit Report',
            refLeft: 'Entries: ' + filtered.length,
            refRight: 'Printed: ' + D.format(D.today()),
            bodyHtml: GOMS.Doc.table({
              columns: ['Date and time', 'User', 'Role', 'Action', 'Module', 'Description'],
              rows: filtered.map(function (a) {
                return [D.formatDateTime(a.at), a.userName, a.userRole || '', a.action, a.module, a.description];
              }),
              emptyText: 'No audit entries for the selected filters.'
            }),
            signatures: [{ role: 'Prepared by', name: (Auth.currentUser() || {}).fullName || '' },
              { role: 'Internal Audit', name: '' }],
            documentRef: 'AUD/REP/' + D.today()
          });
          UI.previewDocument({ title: 'Audit report', html: html,
            audit: { module: 'audit', text: 'Printed audit report (' + filtered.length + ' entries)' } });
        },
        empty: {
          icon: '🛡️', title: 'No audit entries',
          message: 'Actions such as sign-ins, record changes, approvals, printing and backups are recorded here automatically.'
        }
      }));
    }
  };

  GOMS.Settings = Settings;
})(window);
