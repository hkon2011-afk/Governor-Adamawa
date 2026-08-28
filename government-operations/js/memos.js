/* ==========================================================================
 * memos.js
 *   1. GOMS.Doc  — the shared official-document builder. Every printed page in
 *                  the system (memos, letters, receipts, vouchers, statements,
 *                  registers, reports) is composed with it, so all output
 *                  carries the same A4 header, footer and signature furniture.
 *   2. Memo module — full memo register with the government memo template.
 *   3. Document Generator — letters, notices, circulars, minutes, requisitions,
 *      approval forms, certificates and reports.
 * ========================================================================== */
(function (global) {
  'use strict';

  var GOMS = global.GOMS;
  var U = GOMS.Utils, DB = GOMS.DB, M = U.Money, D = U.Dates;

  /* ======================================================================
   * 1 · OFFICIAL DOCUMENT BUILDER
   * ==================================================================== */

  var Doc = {};

  Doc.orgHeader = function () {
    var s = DB.settings();
    var contact = [s.address, s.phone ? 'Tel: ' + s.phone : '', s.email, s.website]
      .filter(Boolean).map(U.esc).join(' &nbsp;·&nbsp; ');
    var crest = s.logo && s.logo.dataUrl
      ? '<img src="' + U.esc(s.logo.dataUrl) + '" alt="">'
      : '<div class="crest-fallback">' + U.esc(U.initials(s.orgName)) + '</div>';

    return '<header class="doc-head">' +
      '<div class="doc-crest">' + crest + '</div>' +
      '<div class="doc-org">' +
        '<div class="doc-org-name">' + U.esc(s.orgName) + '</div>' +
        (s.deptName ? '<div class="doc-org-dept">' + U.esc(s.deptName) + '</div>' : '') +
        (contact ? '<div class="doc-org-addr">' + contact + '</div>' : '') +
      '</div>' +
      '<div class="doc-crest" aria-hidden="true"></div>' +
      '</header><div class="doc-rule"></div>';
  };

  /**
   * Build a complete A4 document.
   * options: { title, subtitle, documentRef, refLeft, refRight, fields[[l,v]],
   *            subject, bodyHtml, signatures[{role,name,date}], footerNote,
   *            watermark, stampArea }
   */
  Doc.render = function (options) {
    options = options || {};
    var s = DB.settings();
    var ref = options.documentRef || '';

    var html = '<div class="doc">';

    // Repeating print footer (hidden on screen by the stylesheet)
    html += '<div class="doc-page-footer"><div class="pf-row">' +
      '<span>' + U.esc(s.orgName) + (s.deptName ? ' — ' + U.esc(s.deptName) : '') + '</span>' +
      '<span>' + (ref ? U.esc(ref) + ' · ' : '') + 'Page <span class="page-number"></span></span>' +
      '</div></div>';

    if (options.watermark) html += '<div class="doc-watermark">' + U.esc(options.watermark) + '</div>';

    html += Doc.orgHeader();

    if (options.title) {
      html += '<div class="doc-title-block"><span class="doc-title">' + U.esc(options.title) + '</span>' +
        (options.subtitle ? '<div class="doc-subtitle">' + U.esc(options.subtitle) + '</div>' : '') +
        '</div>';
    }

    if (options.refLeft || options.refRight) {
      html += '<div class="doc-refline"><span>' + U.esc(options.refLeft || '') + '</span>' +
        '<span>' + U.esc(options.refRight || '') + '</span></div>';
    }

    if (options.fields && options.fields.length) {
      html += '<table class="doc-fields"><tbody>';
      options.fields.forEach(function (row) {
        if (!row) return;
        html += '<tr><th>' + U.esc(row[0]) + '</th><td>' + U.escLines(row[1] || '') + '</td></tr>';
      });
      html += '</tbody></table>';
    }

    if (options.subject) {
      html += '<div class="doc-subject">Subject: ' + U.esc(options.subject) + '</div>';
    }

    html += options.bodyHtml || '';

    if (options.signatures && options.signatures.length) {
      html += '<div class="doc-signatures">';
      options.signatures.forEach(function (sig) {
        html += '<div class="doc-sign">' +
          '<div class="sig-line"></div>' +
          '<div class="sig-role">' + U.esc(sig.role || '') + '</div>' +
          '<div class="sig-name">' + U.esc(sig.name || '&nbsp;') + '</div>' +
          '<div class="sig-date">Date: ' + U.esc(sig.date || '.....................') + '</div>' +
          '</div>';
      });
      if (options.stampArea) {
        html += '<div class="doc-sign"><div class="doc-stamp">Official stamp</div></div>';
      }
      html += '</div>';
    }

    html += '<div class="doc-footer-note">' +
      '<span>' + U.esc(options.footerNote || (s.orgName + (s.deptName ? ' — ' + s.deptName : ''))) + '</span>' +
      '<span>' + (ref ? U.esc(ref) + ' · ' : '') + 'Generated ' + U.esc(D.formatDateTime(D.now())) + '</span>' +
      '</div>';

    return html + '</div>';
  };

  /**
   * Table for printed documents.
   * columns: array of string | {label, num}
   * rows: array of arrays; a cell is a string or {num: 'text'}
   */
  Doc.table = function (options) {
    var columns = options.columns || [];
    var rows = options.rows || [];
    if (!rows.length && options.emptyText) {
      return '<p class="doc-note">' + U.esc(options.emptyText) + '</p>';
    }
    function cell(value, tag, isNum) {
      var num = false, text = value;
      if (value && typeof value === 'object' && 'num' in value) { num = true; text = value.num; }
      return '<' + tag + (num || isNum ? ' class="num"' : '') + '>' + U.escLines(text === undefined || text === null ? '' : text) + '</' + tag + '>';
    }
    var html = '<table class="doc-table"><thead><tr>';
    columns.forEach(function (col) {
      var label = typeof col === 'object' ? col.label : col;
      var num = typeof col === 'object' && col.num;
      html += '<th' + (num ? ' class="num"' : '') + (typeof col === 'object' && col.width ? ' style="width:' + col.width + '"' : '') + '>' +
        U.esc(label) + '</th>';
    });
    html += '</tr></thead><tbody>';
    rows.forEach(function (row) {
      html += '<tr>' + row.map(function (c) { return cell(c, 'td'); }).join('') + '</tr>';
    });
    html += '</tbody>';
    if (options.totals) {
      html += '<tfoot><tr>' + options.totals.map(function (c) { return cell(c, 'td'); }).join('') + '</tr></tfoot>';
    }
    return html + '</table>';
  };

  Doc.summary = function (items) {
    var html = '<div class="doc-summary">';
    items.forEach(function (item) {
      html += '<div class="s-i"><div class="s-l">' + U.esc(item.label) + '</div>' +
        '<div class="s-v">' + U.esc(item.value) + '</div></div>';
    });
    return html + '</div>';
  };

  Doc.section = function (title, bodyHtml) {
    return '<div class="doc-section-title">' + U.esc(title) + '</div>' + (bodyHtml || '');
  };

  Doc.paragraphs = function (text) {
    return '<div class="doc-body">' + U.escLines(text || '') + '</div>';
  };

  GOMS.Doc = Doc;

  /* ======================================================================
   * 2 · MEMOS
   * ==================================================================== */

  var MEMO_STATUSES = ['Draft', 'Submitted', 'Reviewed', 'Approved', 'Completed', 'Archived'];
  var PRIORITIES = ['Routine', 'Normal', 'Urgent', 'Very Urgent'];

  function memoTemplateHTML(memo) {
    var s = DB.settings();
    return Doc.render({
      title: 'Internal Memorandum',
      documentRef: memo.memoNumber,
      refLeft: 'Ref: ' + (memo.referenceNumber || memo.memoNumber),
      refRight: 'Date: ' + D.formatLong(memo.date),
      fields: [
        ['From', memo.from],
        ['To', memo.to],
        memo.cc ? ['CC', memo.cc] : null,
        ['Department', memo.department],
        ['Priority', memo.priority]
      ].filter(Boolean),
      subject: memo.subject,
      bodyHtml: Doc.paragraphs(memo.body) +
        (memo.notes ? '<div class="doc-note"><strong>Note:</strong> ' + U.escLines(memo.notes) + '</div>' : '') +
        (memo.attachments && memo.attachments.length
          ? Doc.section('Attachments', '<ol class="doc-body">' + memo.attachments.map(function (a) {
              return '<li>' + U.esc(a.name) + '</li>';
            }).join('') + '</ol>')
          : ''),
      signatures: [
        { role: 'Prepared by', name: memo.preparedBy },
        { role: 'Reviewed by', name: memo.reviewedBy },
        { role: 'Approved by', name: memo.approvedBy }
      ],
      watermark: memo.status === 'Draft' ? 'Draft' : (memo.status === 'Archived' ? 'Archived' : null),
      footerNote: s.orgName + (memo.department ? ' — ' + memo.department : ''),
      stampArea: false
    });
  }

  function previewMemo(memo) {
    GOMS.UI.previewDocument({
      title: 'Memo ' + memo.memoNumber,
      subtitle: memo.subject,
      html: memoTemplateHTML(memo),
      audit: { module: 'memos', id: memo.id, text: 'Printed memo ' + memo.memoNumber + ' — ' + memo.subject }
    });
  }

  function memoForm(existing, duplicateOf) {
    var UI = GOMS.UI;
    var s = DB.settings();
    var isNew = !existing;
    var user = GOMS.Auth.currentUser() || {};

    var base = existing || (duplicateOf ? Object.assign({}, duplicateOf, {
      id: undefined, memoNumber: '', status: 'Draft', history: [], date: D.today(),
      subject: duplicateOf.subject + ' (copy)'
    }) : {
      date: D.today(), priority: 'Normal', status: 'Draft',
      department: s.deptName, from: user.fullName || '', preparedBy: user.fullName || '',
      body: s.memoTemplate || ''
    });

    return UI.formModal({
      title: isNew ? (duplicateOf ? 'Duplicate memo' : 'New memo') : 'Edit memo ' + existing.memoNumber,
      subtitle: 'Fields marked with an asterisk are required. The memo prints on the official template.',
      submitLabel: isNew ? 'Save memo' : 'Save changes',
      size: 'xl',
      values: base,
      showReset: isNew,
      fields: [
        { name: 'memoNumber', label: 'Memo number', type: 'text',
          readonly: !GOMS.Auth.isAdmin(),
          placeholder: isNew ? 'Generated automatically on save' : '',
          help: GOMS.Auth.isAdmin() ? 'Administrators may override the generated number.' : 'Generated automatically.' },
        { name: 'date', label: 'Date', type: 'date', required: true },
        { name: 'from', label: 'From', type: 'text', required: true, placeholder: 'Originating officer or office' },
        { name: 'to', label: 'To', type: 'text', required: true, placeholder: 'Recipient officer or office' },
        { name: 'cc', label: 'CC', type: 'text', placeholder: 'Separate multiple recipients with commas' },
        { name: 'referenceNumber', label: 'Reference number', type: 'text', placeholder: 'External or file reference' },
        { name: 'department', label: 'Department', type: 'select', required: true, options: DB.departments() },
        { name: 'priority', label: 'Priority', type: 'select', required: true, options: PRIORITIES },
        { name: 'subject', label: 'Subject', type: 'text', required: true, full: true, maxlength: 250 },
        { name: 'body', label: 'Body', type: 'textarea', required: true, full: true, tall: true, rows: 12,
          help: 'Plain text. Line breaks and numbered paragraphs are preserved on the printed memo.' },
        { name: 'preparedBy', label: 'Prepared by', type: 'text', required: true },
        { name: 'reviewedBy', label: 'Reviewed by', type: 'text' },
        { name: 'approvedBy', label: 'Approved by', type: 'text' },
        { name: 'status', label: 'Status', type: 'select', required: true, options: MEMO_STATUSES },
        { name: 'notes', label: 'Notes', type: 'textarea', full: true, rows: 2 },
        { name: 'attachment', label: 'Attachment', type: 'file', full: true,
          accept: 'image/*,application/pdf', maxSize: 2 * 1024 * 1024,
          help: 'Optional supporting file, up to 2 MB.' }
      ],
      onSubmit: function (v) {
        var record = existing ? Object.assign({}, existing) : {
          id: U.uid('mem'), history: [], attachments: [],
          createdBy: user.fullName || 'System'
        };
        if (duplicateOf && !existing) record.attachments = [];

        if (!record.memoNumber) {
          record.memoNumber = DB.nextNumber('memo', { store: 'memos', field: 'memoNumber', year: v.date.slice(0, 4) });
        }
        if (v.memoNumber && v.memoNumber !== record.memoNumber) {
          if (DB.numberExists('memos', 'memoNumber', v.memoNumber, record.id)) {
            throw new Error('Memo number ' + v.memoNumber + ' is already in use.');
          }
          record.memoNumber = v.memoNumber;
        }

        var previousStatus = record.status;
        Object.assign(record, {
          date: v.date, from: v.from, to: v.to, cc: v.cc, referenceNumber: v.referenceNumber,
          department: v.department, priority: v.priority, subject: v.subject, body: v.body,
          preparedBy: v.preparedBy, reviewedBy: v.reviewedBy, approvedBy: v.approvedBy,
          status: v.status, notes: v.notes
        });
        if (v.attachment) {
          record.attachments = (record.attachments || []).filter(function (a) { return a.name !== v.attachment.name; });
          record.attachments.push(v.attachment);
        }
        if (isNew) GOMS.Workflow.push(record, null, record.status, 'Memo created');
        else if (previousStatus !== record.status) {
          GOMS.Workflow.push(record, previousStatus, record.status, 'Status changed while editing');
        }

        return DB.put('memos', record).then(function (saved) {
          GOMS.Audit.log(isNew ? 'memo.create' : 'memo.edit', 'memos', saved.id,
            (isNew ? 'Created' : 'Updated') + ' memo ' + saved.memoNumber + ' — ' + saved.subject);
          UI.success('Memo ' + saved.memoNumber + ' saved.');
          GOMS.App.refresh();
          return saved;
        });
      }
    });
  }

  function memoDetail(memo) {
    var UI = GOMS.UI;
    var actions = [];
    if (GOMS.Auth.can('memos:edit')) actions.push(UI.button('Edit', function () { modal.close(); memoForm(memo); }));
    if (GOMS.Auth.can('memos:create')) actions.push(UI.button('Duplicate', function () { modal.close(); memoForm(null, memo); }));
    if (GOMS.Auth.can('memos:print')) actions.push(UI.button('Preview & print', function () { modal.close(); previewMemo(memo); }, 'btn-primary'));
    if (GOMS.Auth.can('memos:approve') && ['Draft', 'Submitted', 'Reviewed'].indexOf(memo.status) !== -1) {
      var next = memo.status === 'Draft' ? 'Submitted' : memo.status === 'Submitted' ? 'Reviewed' : 'Approved';
      actions.push(UI.button('Mark ' + next, function () {
        modal.close();
        GOMS.Workflow.advance({
          record: memo, store: 'memos', module: 'memos', to: next, label: 'Memo ' + memo.memoNumber,
          beforeSave: function (r) {
            var name = (GOMS.Auth.currentUser() || {}).fullName;
            if (next === 'Reviewed' && !r.reviewedBy) r.reviewedBy = name;
            if (next === 'Approved' && !r.approvedBy) r.approvedBy = name;
          }
        });
      }, 'btn-ok'));
    }

    var modal = UI.detail({
      title: 'Memo ' + memo.memoNumber,
      subtitle: memo.subject,
      actions: actions,
      sections: [
        { items: [
          { label: 'Status', node: UI.badge(memo.status) },
          { label: 'Priority', node: UI.badge(memo.priority) },
          { label: 'Date', value: D.format(memo.date) },
          { label: 'From', value: memo.from },
          { label: 'To', value: memo.to },
          { label: 'CC', value: memo.cc },
          { label: 'Department', value: memo.department },
          { label: 'Reference', value: memo.referenceNumber },
          { label: 'Body', value: memo.body, block: true },
          { label: 'Prepared by', value: memo.preparedBy },
          { label: 'Reviewed by', value: memo.reviewedBy },
          { label: 'Approved by', value: memo.approvedBy },
          { label: 'Notes', value: memo.notes, block: true },
          { label: 'Created', value: D.formatDateTime(memo.createdAt) + ' by ' + (memo.createdBy || '—') },
          { label: 'Last modified', value: D.formatDateTime(memo.updatedAt) }
        ] },
        (memo.attachments && memo.attachments.length) ? {
          title: 'Attachments',
          node: U.el('div', {}, memo.attachments.map(function (a) {
            return U.el('div', { class: 'attach-row' }, [
              U.el('span', { 'aria-hidden': 'true', text: '📎' }),
              U.el('span', { class: 'an', text: a.name + ' (' + U.formatBytes(a.size) + ')' }),
              U.el('a', { href: a.dataUrl, download: a.name, class: 'row-act', text: 'Download' })
            ]);
          }))
        } : null,
        { title: 'Status history', node: UI.timeline(GOMS.Workflow.timelineEntries(memo)) }
      ].filter(Boolean)
    });
  }

  function printMemoRegister(rows) {
    var html = Doc.render({
      title: 'Memo Register',
      refLeft: 'Entries: ' + rows.length,
      refRight: 'Printed: ' + D.format(D.today()),
      bodyHtml: Doc.table({
        columns: ['Memo No.', 'Date', 'Subject', 'From', 'To', 'Department', 'Priority', 'Status'],
        rows: rows.map(function (m) {
          return [m.memoNumber, D.format(m.date), m.subject, m.from, m.to, m.department, m.priority, m.status];
        }),
        emptyText: 'No memos recorded.'
      }),
      signatures: [{ role: 'Prepared by', name: (GOMS.Auth.currentUser() || {}).fullName || '' },
        { role: 'Records Officer', name: '' }],
      documentRef: 'MEMO/REG/' + D.today()
    });
    GOMS.UI.previewDocument({
      title: 'Memo register', html: html,
      audit: { module: 'memos', text: 'Printed memo register (' + rows.length + ' entries)' }
    });
  }

  GOMS.modules = GOMS.modules || {};

  GOMS.modules.memos = {
    title: 'Memos', icon: '📝', perm: 'memos:view',
    render: function (host) {
      var UI = GOMS.UI;
      var rows = U.sortBy(DB.all('memos'), 'date', 'desc');
      var pending = rows.filter(function (m) { return ['Draft', 'Submitted', 'Reviewed'].indexOf(m.status) !== -1; });

      host.appendChild(UI.pageHeader({
        title: 'Memos',
        subtitle: 'Official internal memoranda with the standard government template.',
        actions: [
          GOMS.Auth.can('memos:create') ? UI.button('+ New memo', function () { memoForm(null); }, 'btn-primary') : null,
          rows.length && GOMS.Auth.can('memos:print') ? UI.button('Print register', function () { printMemoRegister(rows); }) : null
        ]
      }));

      if (rows.length) {
        host.appendChild(U.el('div', { class: 'kpi-grid' }, [
          UI.kpi({ label: 'Total memos', value: String(rows.length) }),
          UI.kpi({ label: 'Pending action', value: String(pending.length), tone: pending.length ? 'warn' : 'ok',
            note: 'Draft, submitted or reviewed' }),
          UI.kpi({ label: 'Approved', value: String(rows.filter(function (m) { return m.status === 'Approved'; }).length), tone: 'ok' }),
          UI.kpi({ label: 'Urgent', value: String(rows.filter(function (m) { return m.priority === 'Urgent' || m.priority === 'Very Urgent'; }).length),
            tone: 'danger' })
        ]));
      }

      host.appendChild(UI.dataTable({
        id: 'memos-table', module: 'memos', title: 'memos',
        rows: rows,
        searchFields: ['memoNumber', 'subject', 'from', 'to', 'cc', 'department', 'referenceNumber', 'body'],
        searchPlaceholder: 'Search number, subject, sender, recipient…',
        filters: [
          { key: 'status', label: 'Status', allLabel: 'All statuses', options: MEMO_STATUSES },
          { key: 'department', label: 'Department', allLabel: 'All departments', options: DB.departments() },
          { key: 'priority', label: 'Priority', allLabel: 'All priorities', options: PRIORITIES },
          GOMS.Finance.periodFilter('date')
        ],
        sort: { key: 'date', dir: 'desc' },
        columns: [
          { key: 'memoNumber', label: 'Memo No.', sortable: true, class: 'mono', width: '150px' },
          { key: 'date', label: 'Date', sortable: true, width: '105px',
            value: function (m) { return D.format(m.date); }, sortValue: function (m) { return m.date; } },
          { key: 'subject', label: 'Subject', sortable: true },
          { key: 'from', label: 'From', sortable: true },
          { key: 'to', label: 'To', sortable: true },
          { key: 'department', label: 'Department', sortable: true },
          { key: 'priority', label: 'Priority', sortable: true, width: '100px',
            node: function (m) { return UI.badge(m.priority); }, csv: function (m) { return m.priority; } },
          { key: 'status', label: 'Status', sortable: true, width: '105px',
            node: function (m) { return UI.badge(m.status); }, csv: function (m) { return m.status; } },
          { key: '_actions', label: 'Actions' }
        ],
        rowActions: [
          { label: 'View', onClick: memoDetail },
          { label: 'Edit', perm: 'memos:edit', onClick: function (m) { memoForm(m); } },
          { label: 'Copy', perm: 'memos:create', title: 'Duplicate this memo', onClick: function (m) { memoForm(null, m); } },
          { label: 'Print', perm: 'memos:print', onClick: previewMemo },
          { label: 'Archive', perm: 'memos:edit', when: function (m) { return m.status !== 'Archived'; },
            onClick: function (m) {
              UI.confirm({
                title: 'Archive memo ' + m.memoNumber + '?',
                message: 'Archived memos stay searchable and printable but are marked as closed.',
                confirmLabel: 'Archive', danger: false
              }).then(function (ok) {
                if (!ok) return;
                var from = m.status;
                m.status = 'Archived';
                GOMS.Workflow.push(m, from, 'Archived', 'Archived from the memo register');
                DB.put('memos', m).then(function () {
                  GOMS.Audit.log('memo.archive', 'memos', m.id, 'Archived memo ' + m.memoNumber);
                  UI.success('Memo archived.');
                  GOMS.App.refresh();
                });
              });
            } },
          { label: 'Restore', perm: 'memos:edit', when: function (m) { return m.status === 'Archived'; },
            onClick: function (m) {
              var from = m.status;
              m.status = 'Approved';
              GOMS.Workflow.push(m, from, 'Approved', 'Restored from archive');
              DB.put('memos', m).then(function () {
                GOMS.Audit.log('memo.restore', 'memos', m.id, 'Restored memo ' + m.memoNumber + ' from archive');
                UI.success('Memo restored.');
                GOMS.App.refresh();
              });
            } },
          { label: 'Delete', perm: 'memos:delete', danger: true, onClick: function (m) {
            UI.confirmDelete('memo', 'Memo ' + m.memoNumber + ' — "' + U.truncate(m.subject, 50) + '" will be removed.')
              .then(function (ok) {
                if (!ok) return;
                DB.remove('memos', m.id).then(function () {
                  GOMS.Audit.log('memo.delete', 'memos', m.id, 'Deleted memo ' + m.memoNumber + ' — ' + m.subject);
                  UI.success('Memo deleted.');
                  GOMS.App.refresh();
                });
              });
          } }
        ],
        onRowClick: memoDetail,
        exportName: 'memos',
        onPrint: printMemoRegister,
        empty: {
          icon: '📝', title: 'No memos recorded yet',
          message: 'Create a memo to circulate instructions or information internally. Memos print on the official template with signature blocks.',
          actionLabel: GOMS.Auth.can('memos:create') ? '+ New memo' : null,
          onAction: function () { memoForm(null); }
        }
      }));
    }
  };

  GOMS.Memos = { form: memoForm, detail: memoDetail, preview: previewMemo };

  /* ======================================================================
   * 3 · DOCUMENT GENERATOR
   * ==================================================================== */

  var DOC_TYPES = {
    'Official Letter': {
      icon: '✉️',
      recipientLabel: 'Addressee',
      template: 'Dear Sir/Madam,\n\nI write on behalf of this office regarding the above subject.\n\n' +
        '2.  [State the substance of the letter here.]\n\n' +
        '3.  Your kind consideration and response would be appreciated.\n\n' +
        'Yours faithfully,',
      signatures: ['Signed', 'Countersigned']
    },
    'Notice': {
      icon: '📢',
      recipientLabel: 'Addressed to',
      template: 'NOTICE IS HEREBY GIVEN that:\n\n1.  [State the notice here.]\n\n' +
        '2.  All officers concerned are to comply accordingly.\n\nBy order,',
      signatures: ['Issued by', 'Approved by']
    },
    'Internal Circular': {
      icon: '🔄',
      recipientLabel: 'Circulated to',
      template: 'All Heads of Department and Officers are hereby informed that:\n\n' +
        '1.  [State the circular content here.]\n\n2.  This circular takes effect from the date of issue.\n\n' +
        '3.  Compliance is mandatory.',
      signatures: ['Issued by', 'Approved by']
    },
    'Meeting Minutes': {
      icon: '🗒️',
      recipientLabel: 'Circulated to',
      template: 'PRESENT:\n1.  \n2.  \n\nAPOLOGIES:\n1.  \n\n1.0  OPENING\nThe meeting was called to order at ..... by the Chairperson.\n\n' +
        '2.0  CONFIRMATION OF PREVIOUS MINUTES\n\n3.0  MATTERS ARISING\n\n4.0  DECISIONS\n\n5.0  ANY OTHER BUSINESS\n\n' +
        '6.0  ADJOURNMENT\nThe meeting was adjourned at ..... .',
      signatures: ['Recorded by', 'Chairperson']
    },
    'Payment Request': {
      icon: '💷',
      recipientLabel: 'Payee',
      template: 'Approval is hereby sought for payment of the sum stated below:\n\n' +
        'Purpose:  \nAmount:  \nBudget line:  \n\nSupporting documents are attached for verification.',
      signatures: ['Requested by', 'Verified by', 'Approved by']
    },
    'Requisition Form': {
      icon: '📦',
      recipientLabel: 'Requested from',
      template: 'The following items are required for official use:\n\n' +
        '1.  Item ..................... Quantity .........\n2.  Item ..................... Quantity .........\n\n' +
        'Purpose: \nRequired by (date): ',
      signatures: ['Requested by', 'Head of Department', 'Approved by']
    },
    'Approval Form': {
      icon: '✅',
      recipientLabel: 'Submitted to',
      template: 'Approval is respectfully sought for the following:\n\n' +
        '1.  [State the matter requiring approval.]\n\n2.  Justification: \n\n3.  Financial implication: \n\n' +
        'Kindly grant approval as appropriate.',
      signatures: ['Submitted by', 'Recommended by', 'Approved by']
    },
    'Certificate': {
      icon: '🏅',
      recipientLabel: 'Issued to',
      template: 'This is to certify that\n\n[NAME]\n\nhas satisfactorily [state the achievement or status certified].\n\n' +
        'Issued at the request of the above-named for whatever purpose it may serve.',
      signatures: ['Issuing Officer', 'Head of Department']
    },
    'Report': {
      icon: '📄',
      recipientLabel: 'Submitted to',
      template: '1.0  INTRODUCTION\n\n2.0  BACKGROUND\n\n3.0  FINDINGS\n\n4.0  OBSERVATIONS\n\n' +
        '5.0  RECOMMENDATIONS\n\n6.0  CONCLUSION',
      signatures: ['Prepared by', 'Reviewed by', 'Approved by']
    },
    'Memorandum': {
      icon: '📝',
      recipientLabel: 'To',
      template: 'It is respectfully brought to your attention that:\n\n1.  \n\n2.  \n\nYour approval is hereby solicited.',
      signatures: ['Prepared by', 'Approved by']
    }
  };

  function documentHTML(record) {
    var type = DOC_TYPES[record.type] || DOC_TYPES.Report;
    var signatures = (record.signatories || []).filter(function (s) { return s.role; }).map(function (s) {
      return { role: s.role, name: s.name, date: s.date ? D.format(s.date) : '' };
    });
    if (!signatures.length) {
      signatures = type.signatures.map(function (role) { return { role: role, name: '' }; });
    }
    return Doc.render({
      title: record.type,
      documentRef: record.docNumber,
      refLeft: 'Ref: ' + (record.reference || record.docNumber),
      refRight: 'Date: ' + D.formatLong(record.date),
      fields: [
        record.recipient ? [type.recipientLabel, record.recipient] : null,
        record.organisation ? ['Organisation', record.organisation] : null,
        record.department ? ['Department', record.department] : null
      ].filter(Boolean),
      subject: record.title,
      bodyHtml: Doc.paragraphs(record.body),
      signatures: signatures,
      stampArea: record.type === 'Certificate' || record.type === 'Official Letter',
      watermark: record.status === 'Draft' ? 'Draft' : null
    });
  }

  function documentForm(existing, presetType, duplicateOf) {
    var UI = GOMS.UI;
    var isNew = !existing;
    var user = GOMS.Auth.currentUser() || {};
    var typeNames = Object.keys(DOC_TYPES);
    var source = existing || duplicateOf;
    var initialType = (source && source.type) || presetType || 'Official Letter';

    var values = source ? {
      type: source.type,
      date: existing ? source.date : D.today(),
      title: existing ? source.title : source.title + ' (copy)',
      recipient: source.recipient, organisation: source.organisation,
      department: source.department, reference: existing ? source.reference : '',
      status: existing ? source.status : 'Draft',
      body: source.body
    } : {
      type: initialType,
      date: D.today(),
      department: DB.settings().deptName,
      status: 'Draft',
      body: DOC_TYPES[initialType].template,
      sig1Role: DOC_TYPES[initialType].signatures[0] || '',
      sig1Name: user.fullName || '',
      sig2Role: DOC_TYPES[initialType].signatures[1] || '',
      sig3Role: DOC_TYPES[initialType].signatures[2] || ''
    };
    if (source) {
      (source.signatories || []).forEach(function (s, i) {
        values['sig' + (i + 1) + 'Role'] = s.role;
        values['sig' + (i + 1) + 'Name'] = s.name;
      });
    }

    return UI.formModal({
      title: existing ? 'Edit ' + existing.docNumber : (duplicateOf ? 'Duplicate document' : 'Generate document'),
      subtitle: 'Produces a professional A4 document on the organisation letterhead.',
      submitLabel: isNew ? 'Save document' : 'Save changes',
      size: 'xl',
      values: values,
      fields: [
        { name: 'type', label: 'Document type', type: 'select', required: true, options: typeNames,
          help: 'Selecting a type on a new document loads its standard wording.' },
        { name: 'date', label: 'Date', type: 'date', required: true },
        { name: 'title', label: 'Title / subject', type: 'text', required: true, full: true },
        { name: 'recipient', label: 'Recipient', type: 'text' },
        { name: 'organisation', label: 'Recipient organisation', type: 'text' },
        { name: 'department', label: 'Department', type: 'select', options: DB.departments() },
        { name: 'reference', label: 'Reference', type: 'text' },
        { name: 'status', label: 'Status', type: 'select', required: true,
          options: ['Draft', 'Issued', 'Archived'] },
        { name: 'body', label: 'Document body', type: 'textarea', required: true, full: true, tall: true, rows: 14 },
        { type: 'section', label: 'Signature blocks' },
        { name: 'sig1Role', label: 'Signature 1 — role', type: 'text' },
        { name: 'sig1Name', label: 'Signature 1 — name', type: 'text' },
        { name: 'sig2Role', label: 'Signature 2 — role', type: 'text' },
        { name: 'sig2Name', label: 'Signature 2 — name', type: 'text' },
        { name: 'sig3Role', label: 'Signature 3 — role', type: 'text' },
        { name: 'sig3Name', label: 'Signature 3 — name', type: 'text' }
      ],
      onSubmit: function (v) {
        var record = existing ? Object.assign({}, existing) : { id: U.uid('doc'), createdBy: user.fullName || 'System' };
        if (!record.docNumber) {
          record.docNumber = DB.nextNumber('document', { store: 'documents', field: 'docNumber', year: v.date.slice(0, 4) });
        }
        Object.assign(record, {
          type: v.type, date: v.date, title: v.title, recipient: v.recipient,
          organisation: v.organisation, department: v.department, reference: v.reference,
          status: v.status, body: v.body,
          signatories: [
            { role: v.sig1Role, name: v.sig1Name },
            { role: v.sig2Role, name: v.sig2Name },
            { role: v.sig3Role, name: v.sig3Name }
          ].filter(function (s) { return s.role; })
        });
        return DB.put('documents', record).then(function (saved) {
          GOMS.Audit.log(isNew ? 'document.create' : 'document.edit', 'documents', saved.id,
            (isNew ? 'Generated' : 'Updated') + ' ' + saved.type + ' ' + saved.docNumber + ' — ' + saved.title);
          UI.success(saved.type + ' ' + saved.docNumber + ' saved.');
          GOMS.App.refresh();
          if (isNew) previewDocumentRecord(saved);
        });
      }
    });
  }

  function previewDocumentRecord(record) {
    GOMS.UI.previewDocument({
      title: record.type + ' ' + record.docNumber,
      subtitle: record.title,
      html: documentHTML(record),
      audit: { module: 'documents', id: record.id, text: 'Printed ' + record.type + ' ' + record.docNumber }
    });
  }

  GOMS.modules.documents = {
    title: 'Documents', icon: '📄', perm: 'documents:view',
    render: function (host) {
      var UI = GOMS.UI;
      var rows = U.sortBy(DB.all('documents'), 'date', 'desc');

      host.appendChild(UI.pageHeader({
        title: 'Official document generator',
        subtitle: 'Produce letters, notices, circulars, minutes, forms, certificates and reports on the organisation letterhead.',
        actions: [GOMS.Auth.can('documents:create')
          ? UI.button('+ New document', function () { documentForm(null); }, 'btn-primary') : null]
      }));

      if (GOMS.Auth.can('documents:create')) {
        var menu = U.el('div', { class: 'report-menu' });
        Object.keys(DOC_TYPES).forEach(function (typeName) {
          var def = DOC_TYPES[typeName];
          menu.appendChild(U.el('button', {
            class: 'report-card', type: 'button',
            onclick: function () { documentForm(null, typeName); }
          }, [
            U.el('div', { class: 'rc-t', text: def.icon + '  ' + typeName }),
            U.el('div', { class: 'rc-d', text: 'Start a new ' + typeName.toLowerCase() + ' from the standard template.' })
          ]));
        });
        host.appendChild(UI.panel('Start a new document', menu));
      }

      host.appendChild(UI.dataTable({
        id: 'documents-table', module: 'documents', title: 'documents',
        rows: rows,
        searchFields: ['docNumber', 'title', 'recipient', 'organisation', 'type', 'reference', 'body'],
        filters: [
          { key: 'type', label: 'Type', allLabel: 'All types', options: Object.keys(DOC_TYPES) },
          { key: 'status', label: 'Status', allLabel: 'All statuses', options: ['Draft', 'Issued', 'Archived'] },
          { key: 'department', label: 'Department', allLabel: 'All departments', options: DB.departments() }
        ],
        sort: { key: 'date', dir: 'desc' },
        columns: [
          { key: 'docNumber', label: 'Document No.', sortable: true, class: 'mono', width: '150px' },
          { key: 'date', label: 'Date', sortable: true, width: '105px',
            value: function (r) { return D.format(r.date); }, sortValue: function (r) { return r.date; } },
          { key: 'type', label: 'Type', sortable: true },
          { key: 'title', label: 'Title', sortable: true },
          { key: 'recipient', label: 'Recipient' },
          { key: 'department', label: 'Department', sortable: true },
          { key: 'status', label: 'Status', sortable: true, width: '95px',
            node: function (r) { return UI.badge(r.status); }, csv: function (r) { return r.status; } },
          { key: '_actions', label: 'Actions' }
        ],
        rowActions: [
          { label: 'Print', perm: 'documents:print', onClick: previewDocumentRecord },
          { label: 'Edit', perm: 'documents:edit', onClick: function (r) { documentForm(r); } },
          { label: 'Copy', perm: 'documents:create', title: 'Duplicate this document',
            onClick: function (r) { documentForm(null, r.type, r); } },
          { label: 'Delete', perm: 'documents:delete', danger: true, onClick: function (r) {
            UI.confirmDelete('document', r.docNumber + ' — "' + U.truncate(r.title, 50) + '"').then(function (ok) {
              if (!ok) return;
              DB.remove('documents', r.id).then(function () {
                GOMS.Audit.log('document.delete', 'documents', r.id, 'Deleted ' + r.type + ' ' + r.docNumber);
                UI.success('Document deleted.');
                GOMS.App.refresh();
              });
            });
          } }
        ],
        onRowClick: previewDocumentRecord,
        exportName: 'documents',
        empty: {
          icon: '📄', title: 'No documents generated yet',
          message: 'Choose a document type above to produce an official letter, notice, circular, certificate or report.',
          actionLabel: GOMS.Auth.can('documents:create') ? '+ New document' : null,
          onAction: function () { documentForm(null); }
        }
      }));
    }
  };

  GOMS.Documents = { form: documentForm, preview: previewDocumentRecord, html: documentHTML, TYPES: DOC_TYPES };
})(window);
