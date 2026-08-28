/* ==========================================================================
 * records.js (part 1) — correspondence, records archive, staff and vendors.
 * ========================================================================== */
(function (global) {
  'use strict';

  var GOMS = global.GOMS;
  var U = GOMS.Utils, DB = GOMS.DB, M = U.Money, D = U.Dates;
  GOMS.modules = GOMS.modules || {};

  /* ------------------------------------------------------------ helpers -- */

  /** Standard delete row-action with confirmation and audit logging. */
  function deleteAction(store, moduleKey, label, describe, guard) {
    return {
      label: 'Delete', perm: moduleKey + ':delete', danger: true,
      onClick: function (row) {
        if (guard) {
          var problem = guard(row);
          if (problem) { GOMS.UI.error(problem, 'Cannot delete'); return; }
        }
        GOMS.UI.confirmDelete(label, describe(row)).then(function (ok) {
          if (!ok) return;
          DB.remove(store, row.id).then(function () {
            GOMS.Audit.log(moduleKey + '.delete', moduleKey, row.id, 'Deleted ' + label + ': ' + describe(row));
            GOMS.UI.success(U.titleCase(label) + ' deleted.');
            GOMS.App.refresh();
          }).catch(function (err) { GOMS.UI.error(err.message); });
        });
      }
    };
  }

  /** Save helper shared by the simple registers. */
  function saveRecord(store, moduleKey, existing, patch, opts) {
    opts = opts || {};
    var record = existing ? Object.assign({}, existing) : Object.assign({ id: U.uid(store.slice(0, 3)) }, opts.defaults || {});
    if (opts.numberField && !record[opts.numberField]) {
      record[opts.numberField] = DB.nextNumber(opts.series, {
        store: store, field: opts.numberField, year: (patch.date || D.today()).slice(0, 4)
      });
    }
    Object.assign(record, patch);
    return DB.put(store, record).then(function (saved) {
      GOMS.Audit.log(moduleKey + (existing ? '.edit' : '.create'), moduleKey, saved.id,
        (existing ? 'Updated ' : 'Created ') + opts.label + ': ' + opts.describe(saved));
      GOMS.UI.success(opts.label + ' saved.');
      GOMS.App.refresh();
      return saved;
    });
  }

  function attachmentField(label) {
    return {
      name: 'attachment', label: label || 'Attachment', type: 'file', full: true,
      accept: 'image/*,application/pdf', maxSize: 2 * 1024 * 1024,
      help: 'Optional scanned copy, up to 2 MB. Stored inside the local database.'
    };
  }

  function attachmentItem(record) {
    if (!record.attachment) return null;
    return {
      label: 'Attachment',
      node: U.el('a', {
        href: record.attachment.dataUrl, download: record.attachment.name, class: 'btn btn-sm',
        text: 'Download ' + U.truncate(record.attachment.name, 30)
      })
    };
  }

  /* ======================================================================
   * INCOMING CORRESPONDENCE
   * ==================================================================== */

  var DOC_KINDS = ['Letter', 'Memo', 'Circular', 'Invoice', 'Report', 'Application',
    'Petition', 'Query', 'Notice', 'Other'];
  var INCOMING_STATUSES = ['Received', 'Under Review', 'Assigned', 'Actioned', 'Closed'];
  var PRIORITIES = ['Routine', 'Normal', 'Urgent', 'Very Urgent'];

  function incomingForm(existing) {
    return GOMS.UI.formModal({
      title: existing ? 'Edit ' + existing.regNumber : 'Register incoming document',
      subtitle: 'Record correspondence received by this office.',
      submitLabel: existing ? 'Save changes' : 'Register document',
      values: existing || {
        dateReceived: D.today(), priority: 'Normal', status: 'Received',
        department: DB.settings().deptName, docType: 'Letter'
      },
      fields: [
        { name: 'regNumber', label: 'Registration number', type: 'text',
          readonly: !GOMS.Auth.isAdmin(), placeholder: existing ? '' : 'Generated automatically' },
        { name: 'dateReceived', label: 'Date received', type: 'date', required: true, notFuture: true },
        { name: 'sender', label: 'Sender', type: 'text', required: true, placeholder: 'Person or organisation' },
        { name: 'docType', label: 'Document type', type: 'select', required: true, options: DOC_KINDS },
        { name: 'subject', label: 'Subject', type: 'text', required: true, full: true },
        { name: 'referenceNumber', label: "Sender's reference", type: 'text' },
        { name: 'department', label: 'Assigned department', type: 'select', required: true, options: DB.departments() },
        { name: 'officer', label: 'Assigned officer', type: 'text', placeholder: 'Officer responsible for action' },
        { name: 'priority', label: 'Priority', type: 'select', required: true, options: PRIORITIES },
        { name: 'status', label: 'Status', type: 'select', required: true, options: INCOMING_STATUSES },
        { name: 'notes', label: 'Notes / minutes', type: 'textarea', full: true, rows: 3 },
        attachmentField('Scanned copy')
      ],
      onSubmit: function (v) {
        return saveRecord('incoming', 'incoming', existing, {
          dateReceived: v.dateReceived, date: v.dateReceived, sender: v.sender, docType: v.docType,
          subject: v.subject, referenceNumber: v.referenceNumber, department: v.department,
          officer: v.officer, priority: v.priority, status: v.status, notes: v.notes,
          attachment: v.attachment || (existing && existing.attachment) || null,
          regNumber: (v.regNumber && GOMS.Auth.isAdmin()) ? v.regNumber : (existing && existing.regNumber)
        }, {
          numberField: 'regNumber', series: 'incoming', label: 'Incoming document',
          describe: function (r) { return r.regNumber + ' from ' + r.sender + ' — ' + r.subject; }
        });
      }
    });
  }

  function incomingDetail(row) {
    var UI = GOMS.UI;
    UI.detail({
      title: 'Incoming ' + row.regNumber,
      subtitle: row.subject,
      actions: [
        GOMS.Auth.can('incoming:edit') ? UI.button('Edit', function () { incomingForm(row); }) : null,
        GOMS.Auth.can('incoming:print') ? UI.button('Print', function () { printCorrespondence('incoming', [row]); }) : null
      ].filter(Boolean),
      sections: [{
        items: [
          { label: 'Registration number', value: row.regNumber },
          { label: 'Date received', value: D.format(row.dateReceived) },
          { label: 'Sender', value: row.sender },
          { label: 'Document type', value: row.docType },
          { label: 'Subject', value: row.subject, block: true },
          { label: "Sender's reference", value: row.referenceNumber },
          { label: 'Assigned department', value: row.department },
          { label: 'Assigned officer', value: row.officer },
          { label: 'Priority', node: UI.badge(row.priority) },
          { label: 'Status', node: UI.badge(row.status) },
          { label: 'Notes', value: row.notes, block: true },
          attachmentItem(row),
          { label: 'Registered', value: D.formatDateTime(row.createdAt) }
        ].filter(Boolean)
      }]
    });
  }

  GOMS.modules.incoming = {
    title: 'Incoming Mail', icon: '📥', perm: 'incoming:view',
    render: function (host) {
      var UI = GOMS.UI;
      var rows = U.sortBy(DB.all('incoming'), 'dateReceived', 'desc');
      var open = rows.filter(function (r) { return r.status !== 'Closed'; });

      host.appendChild(UI.pageHeader({
        title: 'Incoming correspondence',
        subtitle: 'Register of documents received by this office.',
        actions: [GOMS.Auth.can('incoming:create')
          ? UI.button('+ Register document', function () { incomingForm(null); }, 'btn-primary') : null]
      }));

      if (rows.length) {
        host.appendChild(U.el('div', { class: 'kpi-grid' }, [
          UI.kpi({ label: 'Total registered', value: String(rows.length) }),
          UI.kpi({ label: 'Open items', value: String(open.length), tone: open.length ? 'warn' : 'ok' }),
          UI.kpi({ label: 'Urgent', tone: 'danger',
            value: String(rows.filter(function (r) { return r.priority === 'Urgent' || r.priority === 'Very Urgent'; }).length) }),
          UI.kpi({ label: 'Received this month', tone: 'info',
            value: String(rows.filter(function (r) { return D.monthKey(r.dateReceived) === D.monthKey(D.today()); }).length) })
        ]));
      }

      host.appendChild(UI.dataTable({
        id: 'incoming-table', module: 'incoming', title: 'incoming documents',
        rows: rows,
        searchFields: ['regNumber', 'sender', 'subject', 'referenceNumber', 'officer', 'department', 'notes'],
        filters: [
          { key: 'status', label: 'Status', allLabel: 'All statuses', options: INCOMING_STATUSES },
          { key: 'department', label: 'Department', allLabel: 'All departments', options: DB.departments() },
          { key: 'docType', label: 'Type', allLabel: 'All types', options: DOC_KINDS },
          { key: 'priority', label: 'Priority', allLabel: 'All priorities', options: PRIORITIES },
          GOMS.Finance.periodFilter('dateReceived')
        ],
        sort: { key: 'dateReceived', dir: 'desc' },
        columns: [
          { key: 'regNumber', label: 'Reg. No.', sortable: true, class: 'mono', width: '140px' },
          { key: 'dateReceived', label: 'Received', sortable: true, width: '105px',
            value: function (r) { return D.format(r.dateReceived); }, sortValue: function (r) { return r.dateReceived; } },
          { key: 'sender', label: 'Sender', sortable: true },
          { key: 'subject', label: 'Subject', sortable: true },
          { key: 'docType', label: 'Type', sortable: true, width: '100px' },
          { key: 'department', label: 'Department', sortable: true },
          { key: 'officer', label: 'Officer' },
          { key: 'priority', label: 'Priority', sortable: true, width: '100px',
            node: function (r) { return UI.badge(r.priority); }, csv: function (r) { return r.priority; } },
          { key: 'status', label: 'Status', sortable: true, width: '110px',
            node: function (r) { return UI.badge(r.status); }, csv: function (r) { return r.status; } },
          { key: '_actions', label: 'Actions' }
        ],
        rowActions: [
          { label: 'View', onClick: incomingDetail },
          { label: 'Edit', perm: 'incoming:edit', onClick: function (r) { incomingForm(r); } },
          deleteAction('incoming', 'incoming', 'incoming document', function (r) { return r.regNumber + ' — ' + r.subject; })
        ],
        onRowClick: incomingDetail,
        exportName: 'incoming-correspondence',
        onPrint: function (filtered) { printCorrespondence('incoming', filtered); },
        empty: {
          icon: '📥', title: 'No incoming documents registered',
          message: 'Register correspondence as it arrives so it can be tracked, assigned and retrieved later.',
          actionLabel: GOMS.Auth.can('incoming:create') ? '+ Register document' : null,
          onAction: function () { incomingForm(null); }
        }
      }));
    }
  };

  /* ======================================================================
   * OUTGOING CORRESPONDENCE
   * ==================================================================== */

  var OUTGOING_STATUSES = ['Draft', 'Approved', 'Dispatched', 'Delivered', 'Cancelled'];
  var DELIVERY_METHODS = ['Hand Delivery', 'Courier', 'Registered Post', 'Ordinary Post',
    'Email', 'Internal Dispatch', 'Other'];

  function outgoingForm(existing) {
    return GOMS.UI.formModal({
      title: existing ? 'Edit ' + existing.dispatchNumber : 'Register outgoing document',
      subtitle: 'Record correspondence dispatched from this office.',
      submitLabel: existing ? 'Save changes' : 'Register dispatch',
      values: existing || {
        date: D.today(), status: 'Draft', department: DB.settings().deptName,
        deliveryMethod: 'Hand Delivery',
        preparedBy: (GOMS.Auth.currentUser() || {}).fullName || ''
      },
      fields: [
        { name: 'dispatchNumber', label: 'Dispatch number', type: 'text',
          readonly: !GOMS.Auth.isAdmin(), placeholder: existing ? '' : 'Generated automatically' },
        { name: 'date', label: 'Date', type: 'date', required: true },
        { name: 'recipient', label: 'Recipient', type: 'text', required: true },
        { name: 'organisation', label: 'Organisation', type: 'text' },
        { name: 'subject', label: 'Subject', type: 'text', required: true, full: true },
        { name: 'reference', label: 'Reference', type: 'text' },
        { name: 'department', label: 'Department', type: 'select', required: true, options: DB.departments() },
        { name: 'preparedBy', label: 'Prepared by', type: 'text', required: true },
        { name: 'approvedBy', label: 'Approved by', type: 'text' },
        { name: 'deliveryMethod', label: 'Delivery method', type: 'select', required: true, options: DELIVERY_METHODS },
        { name: 'status', label: 'Status', type: 'select', required: true, options: OUTGOING_STATUSES },
        { name: 'notes', label: 'Notes', type: 'textarea', full: true, rows: 3 },
        attachmentField('Copy of dispatched document')
      ],
      onSubmit: function (v) {
        return saveRecord('outgoing', 'outgoing', existing, {
          date: v.date, recipient: v.recipient, organisation: v.organisation, subject: v.subject,
          reference: v.reference, department: v.department, preparedBy: v.preparedBy,
          approvedBy: v.approvedBy, deliveryMethod: v.deliveryMethod, status: v.status, notes: v.notes,
          attachment: v.attachment || (existing && existing.attachment) || null,
          dispatchNumber: (v.dispatchNumber && GOMS.Auth.isAdmin()) ? v.dispatchNumber : (existing && existing.dispatchNumber)
        }, {
          numberField: 'dispatchNumber', series: 'outgoing', label: 'Outgoing document',
          describe: function (r) { return r.dispatchNumber + ' to ' + r.recipient + ' — ' + r.subject; }
        });
      }
    });
  }

  function outgoingDetail(row) {
    var UI = GOMS.UI;
    UI.detail({
      title: 'Dispatch ' + row.dispatchNumber,
      subtitle: row.subject,
      actions: [
        GOMS.Auth.can('outgoing:edit') ? UI.button('Edit', function () { outgoingForm(row); }) : null,
        GOMS.Auth.can('outgoing:print') ? UI.button('Print', function () { printCorrespondence('outgoing', [row]); }) : null
      ].filter(Boolean),
      sections: [{
        items: [
          { label: 'Dispatch number', value: row.dispatchNumber },
          { label: 'Date', value: D.format(row.date) },
          { label: 'Recipient', value: row.recipient },
          { label: 'Organisation', value: row.organisation },
          { label: 'Subject', value: row.subject, block: true },
          { label: 'Reference', value: row.reference },
          { label: 'Department', value: row.department },
          { label: 'Prepared by', value: row.preparedBy },
          { label: 'Approved by', value: row.approvedBy },
          { label: 'Delivery method', value: row.deliveryMethod },
          { label: 'Status', node: UI.badge(row.status) },
          { label: 'Notes', value: row.notes, block: true },
          attachmentItem(row)
        ].filter(Boolean)
      }]
    });
  }

  GOMS.modules.outgoing = {
    title: 'Outgoing Mail', icon: '📤', perm: 'outgoing:view',
    render: function (host) {
      var UI = GOMS.UI;
      var rows = U.sortBy(DB.all('outgoing'), 'date', 'desc');

      host.appendChild(UI.pageHeader({
        title: 'Outgoing correspondence',
        subtitle: 'Dispatch register for documents leaving this office.',
        actions: [GOMS.Auth.can('outgoing:create')
          ? UI.button('+ Register dispatch', function () { outgoingForm(null); }, 'btn-primary') : null]
      }));

      if (rows.length) {
        host.appendChild(U.el('div', { class: 'kpi-grid' }, [
          UI.kpi({ label: 'Total dispatched', value: String(rows.length) }),
          UI.kpi({ label: 'Awaiting dispatch', tone: 'warn',
            value: String(rows.filter(function (r) { return r.status === 'Draft' || r.status === 'Approved'; }).length) }),
          UI.kpi({ label: 'Delivered', tone: 'ok',
            value: String(rows.filter(function (r) { return r.status === 'Delivered'; }).length) }),
          UI.kpi({ label: 'This month', tone: 'info',
            value: String(rows.filter(function (r) { return D.monthKey(r.date) === D.monthKey(D.today()); }).length) })
        ]));
      }

      host.appendChild(UI.dataTable({
        id: 'outgoing-table', module: 'outgoing', title: 'outgoing documents',
        rows: rows,
        searchFields: ['dispatchNumber', 'recipient', 'organisation', 'subject', 'reference', 'preparedBy'],
        filters: [
          { key: 'status', label: 'Status', allLabel: 'All statuses', options: OUTGOING_STATUSES },
          { key: 'department', label: 'Department', allLabel: 'All departments', options: DB.departments() },
          { key: 'deliveryMethod', label: 'Delivery', allLabel: 'All methods', options: DELIVERY_METHODS },
          GOMS.Finance.periodFilter('date')
        ],
        sort: { key: 'date', dir: 'desc' },
        columns: [
          { key: 'dispatchNumber', label: 'Dispatch No.', sortable: true, class: 'mono', width: '140px' },
          { key: 'date', label: 'Date', sortable: true, width: '105px',
            value: function (r) { return D.format(r.date); }, sortValue: function (r) { return r.date; } },
          { key: 'recipient', label: 'Recipient', sortable: true },
          { key: 'organisation', label: 'Organisation', sortable: true },
          { key: 'subject', label: 'Subject', sortable: true },
          { key: 'department', label: 'Department', sortable: true },
          { key: 'deliveryMethod', label: 'Delivery', sortable: true },
          { key: 'status', label: 'Status', sortable: true, width: '110px',
            node: function (r) { return UI.badge(r.status); }, csv: function (r) { return r.status; } },
          { key: '_actions', label: 'Actions' }
        ],
        rowActions: [
          { label: 'View', onClick: outgoingDetail },
          { label: 'Edit', perm: 'outgoing:edit', onClick: function (r) { outgoingForm(r); } },
          deleteAction('outgoing', 'outgoing', 'outgoing document', function (r) { return r.dispatchNumber + ' — ' + r.subject; })
        ],
        onRowClick: outgoingDetail,
        exportName: 'outgoing-correspondence',
        onPrint: function (filtered) { printCorrespondence('outgoing', filtered); },
        empty: {
          icon: '📤', title: 'No outgoing documents registered',
          message: 'Record each dispatch so the office keeps a complete correspondence trail.',
          actionLabel: GOMS.Auth.can('outgoing:create') ? '+ Register dispatch' : null,
          onAction: function () { outgoingForm(null); }
        }
      }));
    }
  };

  function printCorrespondence(kind, rows) {
    var incoming = kind === 'incoming';
    var html = GOMS.Doc.render({
      title: (incoming ? 'Incoming' : 'Outgoing') + ' Correspondence Register',
      refLeft: 'Entries: ' + rows.length,
      refRight: 'Printed: ' + D.format(D.today()),
      bodyHtml: GOMS.Doc.table({
        columns: incoming
          ? ['Reg. No.', 'Received', 'Sender', 'Subject', 'Type', 'Department', 'Officer', 'Status']
          : ['Dispatch No.', 'Date', 'Recipient', 'Organisation', 'Subject', 'Department', 'Delivery', 'Status'],
        rows: rows.map(function (r) {
          return incoming
            ? [r.regNumber, D.format(r.dateReceived), r.sender, r.subject, r.docType, r.department, r.officer || '', r.status]
            : [r.dispatchNumber, D.format(r.date), r.recipient, r.organisation || '', r.subject, r.department, r.deliveryMethod, r.status];
        }),
        emptyText: 'No correspondence recorded.'
      }),
      signatures: [{ role: 'Prepared by', name: (GOMS.Auth.currentUser() || {}).fullName || '' },
        { role: 'Records Officer', name: '' }],
      documentRef: (incoming ? 'IN' : 'OUT') + '/REG/' + D.today()
    });
    GOMS.UI.previewDocument({
      title: (incoming ? 'Incoming' : 'Outgoing') + ' register', html: html,
      audit: { module: kind, text: 'Printed ' + kind + ' correspondence register (' + rows.length + ' entries)' }
    });
  }

  /* ======================================================================
   * RECORDS ARCHIVE
   * ==================================================================== */

  var CLASSIFICATIONS = ['Public', 'Internal', 'Confidential', 'Restricted'];
  var RETENTION = ['1 year', '3 years', '5 years', '7 years', '10 years', 'Permanent'];
  var RECORD_STATUSES = ['Active', 'Archived', 'Destroyed'];
  var RECORD_CATEGORIES = ['Administrative', 'Financial', 'Legal', 'Personnel', 'Procurement',
    'Project', 'Correspondence', 'Policy', 'Minutes', 'Contracts', 'Other'];

  function recordForm(existing) {
    return GOMS.UI.formModal({
      title: existing ? 'Edit ' + existing.recordNumber : 'New archive record',
      subtitle: 'Catalogue a document or file so it can be located later.',
      submitLabel: existing ? 'Save changes' : 'Create record',
      values: existing || {
        date: D.today(), classification: 'Internal', status: 'Active',
        retentionPeriod: '5 years', department: DB.settings().deptName, category: 'Administrative'
      },
      fields: [
        { name: 'recordNumber', label: 'Record number', type: 'text',
          readonly: !GOMS.Auth.isAdmin(), placeholder: existing ? '' : 'Generated automatically' },
        { name: 'date', label: 'Record date', type: 'date', required: true },
        { name: 'title', label: 'Title', type: 'text', required: true, full: true },
        { name: 'category', label: 'Category', type: 'select', required: true, options: RECORD_CATEGORIES },
        { name: 'department', label: 'Department', type: 'select', required: true, options: DB.departments() },
        { name: 'classification', label: 'Classification', type: 'select', required: true, options: CLASSIFICATIONS },
        { name: 'retentionPeriod', label: 'Retention period', type: 'select', required: true, options: RETENTION },
        { name: 'location', label: 'Physical location', type: 'text', placeholder: 'e.g. Registry, Cabinet 3, Shelf B' },
        { name: 'status', label: 'Status', type: 'select', required: true, options: RECORD_STATUSES },
        { name: 'description', label: 'Description', type: 'textarea', full: true, rows: 3 },
        attachmentField('Digital copy')
      ],
      onSubmit: function (v) {
        return saveRecord('records', 'records', existing, {
          date: v.date, title: v.title, category: v.category, department: v.department,
          classification: v.classification, retentionPeriod: v.retentionPeriod, location: v.location,
          status: v.status, description: v.description,
          attachment: v.attachment || (existing && existing.attachment) || null,
          createdBy: (existing && existing.createdBy) || (GOMS.Auth.currentUser() || {}).fullName || 'System',
          recordNumber: (v.recordNumber && GOMS.Auth.isAdmin()) ? v.recordNumber : (existing && existing.recordNumber)
        }, {
          numberField: 'recordNumber', series: 'record', label: 'Archive record',
          describe: function (r) { return r.recordNumber + ' — ' + r.title; }
        });
      }
    });
  }

  function recordDetail(row) {
    var UI = GOMS.UI;
    UI.detail({
      title: 'Record ' + row.recordNumber,
      subtitle: row.title,
      actions: [
        GOMS.Auth.can('records:edit') ? UI.button('Edit', function () { recordForm(row); }) : null
      ].filter(Boolean),
      sections: [{
        items: [
          { label: 'Record number', value: row.recordNumber },
          { label: 'Title', value: row.title },
          { label: 'Category', value: row.category },
          { label: 'Department', value: row.department },
          { label: 'Date', value: D.format(row.date) },
          { label: 'Classification', node: UI.badge(row.classification) },
          { label: 'Retention period', value: row.retentionPeriod },
          { label: 'Status', node: UI.badge(row.status) },
          { label: 'Location', value: row.location },
          { label: 'Description', value: row.description, block: true },
          { label: 'Created by', value: row.createdBy },
          { label: 'Created', value: D.formatDateTime(row.createdAt) },
          attachmentItem(row)
        ].filter(Boolean)
      }]
    });
  }

  GOMS.modules.records = {
    title: 'Records', icon: '🗄️', perm: 'records:view',
    render: function (host) {
      var UI = GOMS.UI;
      var rows = U.sortBy(DB.all('records'), 'date', 'desc');

      host.appendChild(UI.pageHeader({
        title: 'Records archive',
        subtitle: 'Catalogue of official documents and files, with classification and retention.',
        actions: [GOMS.Auth.can('records:create')
          ? UI.button('+ New record', function () { recordForm(null); }, 'btn-primary') : null]
      }));

      if (rows.length) {
        host.appendChild(U.el('div', { class: 'kpi-grid' }, [
          UI.kpi({ label: 'Total records', value: String(rows.length) }),
          UI.kpi({ label: 'Active', tone: 'ok', value: String(rows.filter(function (r) { return r.status === 'Active'; }).length) }),
          UI.kpi({ label: 'Archived', value: String(rows.filter(function (r) { return r.status === 'Archived'; }).length) }),
          UI.kpi({ label: 'Confidential / Restricted', tone: 'danger',
            value: String(rows.filter(function (r) { return r.classification === 'Confidential' || r.classification === 'Restricted'; }).length) })
        ]));
      }

      host.appendChild(UI.dataTable({
        id: 'records-table', module: 'records', title: 'archive records',
        rows: rows,
        searchFields: ['recordNumber', 'title', 'category', 'department', 'location', 'description'],
        filters: [
          { key: 'status', label: 'Status', allLabel: 'All statuses', options: RECORD_STATUSES },
          { key: 'category', label: 'Category', allLabel: 'All categories', options: RECORD_CATEGORIES },
          { key: 'department', label: 'Department', allLabel: 'All departments', options: DB.departments() },
          { key: 'classification', label: 'Classification', allLabel: 'All classifications', options: CLASSIFICATIONS }
        ],
        sort: { key: 'date', dir: 'desc' },
        columns: [
          { key: 'recordNumber', label: 'Record No.', sortable: true, class: 'mono', width: '140px' },
          { key: 'title', label: 'Title', sortable: true },
          { key: 'category', label: 'Category', sortable: true },
          { key: 'department', label: 'Department', sortable: true },
          { key: 'date', label: 'Date', sortable: true, width: '105px',
            value: function (r) { return D.format(r.date); }, sortValue: function (r) { return r.date; } },
          { key: 'classification', label: 'Classification', sortable: true, width: '125px',
            node: function (r) { return UI.badge(r.classification); }, csv: function (r) { return r.classification; } },
          { key: 'retentionPeriod', label: 'Retention', width: '95px' },
          { key: 'location', label: 'Location' },
          { key: 'status', label: 'Status', sortable: true, width: '100px',
            node: function (r) { return UI.badge(r.status); }, csv: function (r) { return r.status; } },
          { key: '_actions', label: 'Actions' }
        ],
        rowActions: [
          { label: 'View', onClick: recordDetail },
          { label: 'Edit', perm: 'records:edit', onClick: function (r) { recordForm(r); } },
          { label: 'Archive', perm: 'records:edit', when: function (r) { return r.status === 'Active'; },
            onClick: function (r) {
              r.status = 'Archived';
              DB.put('records', r).then(function () {
                GOMS.Audit.log('record.archive', 'records', r.id, 'Archived record ' + r.recordNumber);
                UI.success('Record archived.'); GOMS.App.refresh();
              });
            } },
          { label: 'Restore', perm: 'records:edit', when: function (r) { return r.status !== 'Active'; },
            onClick: function (r) {
              r.status = 'Active';
              DB.put('records', r).then(function () {
                GOMS.Audit.log('record.restore', 'records', r.id, 'Restored record ' + r.recordNumber);
                UI.success('Record restored.'); GOMS.App.refresh();
              });
            } },
          deleteAction('records', 'records', 'archive record', function (r) { return r.recordNumber + ' — ' + r.title; })
        ],
        onRowClick: recordDetail,
        exportName: 'records-archive',
        empty: {
          icon: '🗄️', title: 'The archive is empty',
          message: 'Catalogue files and documents here so they can be located, retained and disposed of correctly.',
          actionLabel: GOMS.Auth.can('records:create') ? '+ New record' : null,
          onAction: function () { recordForm(null); }
        }
      }));
    }
  };

  /* ======================================================================
   * STAFF DIRECTORY
   * ==================================================================== */

  var STAFF_STATUSES = ['Active', 'On Leave', 'Suspended', 'Retired', 'Resigned'];

  function staffForm(existing) {
    return GOMS.UI.formModal({
      title: existing ? 'Edit staff record' : 'Add staff member',
      subtitle: 'Directory information only. Do not store sensitive personal data in this system.',
      submitLabel: existing ? 'Save changes' : 'Add staff member',
      values: existing || { startDate: D.today(), status: 'Active', department: DB.settings().deptName },
      fields: [
        { name: 'staffId', label: 'Staff ID', type: 'text',
          readonly: !GOMS.Auth.isAdmin(), placeholder: existing ? '' : 'Generated automatically' },
        { name: 'fullName', label: 'Full name', type: 'text', required: true },
        { name: 'position', label: 'Position', type: 'text', required: true },
        { name: 'department', label: 'Department', type: 'select', required: true, options: DB.departments() },
        { name: 'phone', label: 'Telephone', type: 'tel' },
        { name: 'email', label: 'Official email', type: 'email' },
        { name: 'startDate', label: 'Start date', type: 'date', required: true },
        { name: 'status', label: 'Status', type: 'select', required: true, options: STAFF_STATUSES },
        { name: 'notes', label: 'Notes', type: 'textarea', full: true, rows: 2,
          help: 'Work-related notes only.' }
      ],
      onSubmit: function (v) {
        return saveRecord('staff', 'staff', existing, {
          fullName: v.fullName, position: v.position, department: v.department, phone: v.phone,
          email: v.email, startDate: v.startDate, date: v.startDate, status: v.status, notes: v.notes,
          staffId: (v.staffId && GOMS.Auth.isAdmin()) ? v.staffId : (existing && existing.staffId)
        }, {
          numberField: 'staffId', series: 'staff', label: 'Staff record',
          describe: function (r) { return r.staffId + ' — ' + r.fullName + ', ' + r.position; }
        });
      }
    });
  }

  GOMS.modules.staff = {
    title: 'Staff', icon: '👥', perm: 'staff:view',
    render: function (host) {
      var UI = GOMS.UI;
      var rows = U.sortBy(DB.all('staff'), 'fullName');

      host.appendChild(UI.pageHeader({
        title: 'Staff directory',
        subtitle: 'Officers of the department and their contact details.',
        actions: [GOMS.Auth.can('staff:create')
          ? UI.button('+ Add staff member', function () { staffForm(null); }, 'btn-primary') : null]
      }));

      if (rows.length) {
        var byDept = U.groupBy(rows.filter(function (r) { return r.status === 'Active'; }), 'department');
        host.appendChild(U.el('div', { class: 'kpi-grid' }, [
          UI.kpi({ label: 'Total staff', value: String(rows.length) }),
          UI.kpi({ label: 'Active', tone: 'ok', value: String(rows.filter(function (r) { return r.status === 'Active'; }).length) }),
          UI.kpi({ label: 'On leave', tone: 'warn', value: String(rows.filter(function (r) { return r.status === 'On Leave'; }).length) }),
          UI.kpi({ label: 'Departments represented', tone: 'info', value: String(Object.keys(byDept).length) })
        ]));
      }

      host.appendChild(UI.dataTable({
        id: 'staff-table', module: 'staff', title: 'staff',
        rows: rows,
        searchFields: ['staffId', 'fullName', 'position', 'department', 'email', 'phone'],
        filters: [
          { key: 'department', label: 'Department', allLabel: 'All departments', options: DB.departments() },
          { key: 'status', label: 'Status', allLabel: 'All statuses', options: STAFF_STATUSES }
        ],
        sort: { key: 'fullName', dir: 'asc' },
        columns: [
          { key: 'staffId', label: 'Staff ID', sortable: true, class: 'mono', width: '130px' },
          { key: 'fullName', label: 'Name', sortable: true },
          { key: 'position', label: 'Position', sortable: true },
          { key: 'department', label: 'Department', sortable: true },
          { key: 'phone', label: 'Telephone' },
          { key: 'email', label: 'Email' },
          { key: 'startDate', label: 'Start date', sortable: true, width: '105px',
            value: function (r) { return D.format(r.startDate); }, sortValue: function (r) { return r.startDate; } },
          { key: 'status', label: 'Status', sortable: true, width: '100px',
            node: function (r) { return UI.badge(r.status); }, csv: function (r) { return r.status; } },
          { key: '_actions', label: 'Actions' }
        ],
        rowActions: [
          { label: 'Edit', perm: 'staff:edit', onClick: function (r) { staffForm(r); } },
          deleteAction('staff', 'staff', 'staff record', function (r) { return r.staffId + ' — ' + r.fullName; },
            function (r) {
              var assets = DB.filter('assets', function (a) { return a.assignedStaffId === r.id; });
              return assets.length ? 'This officer has ' + U.pluralise(assets.length, 'asset') +
                ' assigned. Reassign them first.' : null;
            })
        ],
        onRowClick: function (r) {
          UI.detail({
            title: r.fullName,
            subtitle: r.position + ' · ' + r.department,
            actions: GOMS.Auth.can('staff:edit') ? [UI.button('Edit', function () { staffForm(r); })] : [],
            sections: [
              { items: [
                { label: 'Staff ID', value: r.staffId },
                { label: 'Position', value: r.position },
                { label: 'Department', value: r.department },
                { label: 'Telephone', value: r.phone },
                { label: 'Email', value: r.email },
                { label: 'Start date', value: D.format(r.startDate) },
                { label: 'Status', node: UI.badge(r.status) },
                { label: 'Notes', value: r.notes, block: true }
              ] },
              { title: 'Assigned assets',
                node: (function () {
                  var assets = DB.filter('assets', function (a) { return a.assignedStaffId === r.id; });
                  if (!assets.length) return U.el('p', { class: 'muted', text: 'No assets assigned.' });
                  return U.el('ul', {}, assets.map(function (a) {
                    return U.el('li', { text: a.assetId + ' — ' + a.name + ' (' + a.status + ')' });
                  }));
                })() }
            ]
          });
        },
        exportName: 'staff-directory',
        onPrint: function (filtered) {
          var html = GOMS.Doc.render({
            title: 'Staff List',
            refLeft: 'Officers: ' + filtered.length,
            refRight: 'Printed: ' + D.format(D.today()),
            bodyHtml: GOMS.Doc.table({
              columns: ['Staff ID', 'Name', 'Position', 'Department', 'Telephone', 'Email', 'Start date', 'Status'],
              rows: filtered.map(function (r) {
                return [r.staffId, r.fullName, r.position, r.department, r.phone || '', r.email || '',
                  D.format(r.startDate), r.status];
              }),
              emptyText: 'No staff recorded.'
            }),
            signatures: [{ role: 'Prepared by', name: (GOMS.Auth.currentUser() || {}).fullName || '' },
              { role: 'Head of Department', name: '' }],
            documentRef: 'STF/LIST/' + D.today()
          });
          UI.previewDocument({ title: 'Staff list', html: html,
            audit: { module: 'staff', text: 'Printed staff list (' + filtered.length + ' officers)' } });
        },
        empty: {
          icon: '👥', title: 'No staff recorded',
          message: 'Add officers to the directory so they can be assigned to documents, assets and tasks.',
          actionLabel: GOMS.Auth.can('staff:create') ? '+ Add staff member' : null,
          onAction: function () { staffForm(null); }
        }
      }));
    }
  };

  /* ======================================================================
   * VENDORS / SUPPLIERS
   * ==================================================================== */

  function vendorForm(existing) {
    return GOMS.UI.formModal({
      title: existing ? 'Edit vendor' : 'Add vendor',
      subtitle: 'Suppliers and contractors used by this office.',
      submitLabel: existing ? 'Save changes' : 'Add vendor',
      values: existing || { status: 'active' },
      fields: [
        { name: 'vendorCode', label: 'Vendor ID', type: 'text',
          readonly: !GOMS.Auth.isAdmin(), placeholder: existing ? '' : 'Generated automatically' },
        { name: 'name', label: 'Vendor name', type: 'text', required: true },
        { name: 'contactPerson', label: 'Contact person', type: 'text' },
        { name: 'phone', label: 'Telephone', type: 'tel' },
        { name: 'email', label: 'Email', type: 'email' },
        { name: 'taxNumber', label: 'Tax / registration number', type: 'text' },
        { name: 'address', label: 'Address', type: 'textarea', full: true, rows: 2 },
        { name: 'bankInfo', label: 'Bank / payment information', type: 'textarea', full: true, rows: 2,
          help: 'Keep to what is needed for payment processing.' },
        { name: 'status', label: 'Status', type: 'select', required: true,
          options: [{ value: 'active', label: 'Active' }, { value: 'inactive', label: 'Inactive' }] },
        { name: 'notes', label: 'Notes', type: 'textarea', full: true, rows: 2 }
      ],
      onSubmit: function (v) {
        if (DB.find('vendors', function (x) {
          return U.norm(x.name) === U.norm(v.name) && x.id !== (existing && existing.id);
        })) throw new Error('A vendor with that name already exists.');
        return saveRecord('vendors', 'vendors', existing, {
          name: v.name, contactPerson: v.contactPerson, phone: v.phone, email: v.email,
          taxNumber: v.taxNumber, address: v.address, bankInfo: v.bankInfo, status: v.status, notes: v.notes,
          vendorCode: (v.vendorCode && GOMS.Auth.isAdmin()) ? v.vendorCode : (existing && existing.vendorCode)
        }, {
          numberField: 'vendorCode', series: 'vendor', label: 'Vendor',
          describe: function (r) { return r.vendorCode + ' — ' + r.name; }
        });
      }
    });
  }

  function vendorSpend(vendorId) {
    return M.sum(GOMS.Finance.query({ type: 'expense', vendorId: vendorId }), function (t) { return t.amountMinor; });
  }

  function vendorDetail(vendor) {
    var UI = GOMS.UI;
    var expenses = U.sortBy(GOMS.Finance.query({ type: 'expense', vendorId: vendor.id }), 'date', 'desc');
    var payments = U.sortBy(DB.filter('payments', function (p) { return p.vendorId === vendor.id; }), 'date', 'desc');

    UI.detail({
      title: vendor.name,
      subtitle: vendor.vendorCode + ' · ' + U.titleCase(vendor.status),
      size: 'xl',
      actions: [GOMS.Auth.can('vendors:edit') ? UI.button('Edit', function () { vendorForm(vendor); }) : null].filter(Boolean),
      sections: [
        { items: [
          { label: 'Vendor ID', value: vendor.vendorCode },
          { label: 'Contact person', value: vendor.contactPerson },
          { label: 'Telephone', value: vendor.phone },
          { label: 'Email', value: vendor.email },
          { label: 'Tax / registration', value: vendor.taxNumber },
          { label: 'Address', value: vendor.address, block: true },
          { label: 'Payment information', value: vendor.bankInfo, block: true },
          { label: 'Status', node: UI.badge(U.titleCase(vendor.status)) },
          { label: 'Total paid (posted expenses)', value: M.format(vendorSpend(vendor.id)) },
          { label: 'Notes', value: vendor.notes, block: true }
        ] },
        { title: 'Expenses (' + expenses.length + ')',
          node: expenses.length ? UI.dataTable({
            id: 'vendor-exp-' + vendor.id, pageSize: 10, stackable: false, rows: expenses,
            searchFields: ['txnNumber', 'description'],
            columns: [
              { key: 'date', label: 'Date', sortable: true, value: function (t) { return D.format(t.date); }, sortValue: function (t) { return t.date; } },
              { key: 'txnNumber', label: 'Transaction', class: 'mono' },
              { key: 'description', label: 'Description' },
              { key: 'category', label: 'Category' },
              { key: 'amountMinor', label: 'Amount', align: 'right', sortable: true,
                value: function (t) { return M.format(t.amountMinor); }, sortValue: function (t) { return M.safe(t.amountMinor); } }
            ]
          }) : U.el('p', { class: 'muted', text: 'No expenses recorded against this vendor.' }) },
        { title: 'Payment requests (' + payments.length + ')',
          node: payments.length ? U.el('ul', {}, payments.map(function (p) {
            return U.el('li', { text: p.paymentNumber + ' · ' + D.format(p.date) + ' · ' +
              M.format(p.amountMinor) + ' · ' + p.status });
          })) : U.el('p', { class: 'muted', text: 'No payment requests raised for this vendor.' }) }
      ]
    });
  }

  GOMS.modules.vendors = {
    title: 'Vendors', icon: '🏭', perm: 'vendors:view',
    render: function (host) {
      var UI = GOMS.UI;
      var rows = U.sortBy(DB.all('vendors'), 'name');

      host.appendChild(UI.pageHeader({
        title: 'Vendors and suppliers',
        subtitle: 'Registered suppliers with their transaction history.',
        actions: [GOMS.Auth.can('vendors:create')
          ? UI.button('+ Add vendor', function () { vendorForm(null); }, 'btn-primary') : null]
      }));

      host.appendChild(UI.dataTable({
        id: 'vendors-table', module: 'vendors', title: 'vendors',
        rows: rows,
        searchFields: ['vendorCode', 'name', 'contactPerson', 'phone', 'email', 'taxNumber'],
        filters: [{ key: 'status', label: 'Status', allLabel: 'All statuses',
          options: [{ value: 'active', label: 'Active' }, { value: 'inactive', label: 'Inactive' }] }],
        sort: { key: 'name', dir: 'asc' },
        columns: [
          { key: 'vendorCode', label: 'Vendor ID', sortable: true, class: 'mono', width: '130px' },
          { key: 'name', label: 'Vendor', sortable: true },
          { key: 'contactPerson', label: 'Contact' },
          { key: 'phone', label: 'Telephone' },
          { key: 'email', label: 'Email' },
          { key: '_spend', label: 'Total paid', align: 'right', sortable: true,
            value: function (v) { return M.format(vendorSpend(v.id)); },
            sortValue: function (v) { return vendorSpend(v.id); },
            csv: function (v) { return M.plain(vendorSpend(v.id)); } },
          { key: 'status', label: 'Status', sortable: true, width: '95px',
            node: function (v) { return UI.badge(U.titleCase(v.status)); }, csv: function (v) { return v.status; } },
          { key: '_actions', label: 'Actions' }
        ],
        rowActions: [
          { label: 'View', onClick: vendorDetail },
          { label: 'Edit', perm: 'vendors:edit', onClick: function (v) { vendorForm(v); } },
          deleteAction('vendors', 'vendors', 'vendor', function (v) { return v.vendorCode + ' — ' + v.name; },
            function (v) {
              var used = DB.filter('transactions', function (t) { return t.vendorId === v.id; }).length +
                DB.filter('payments', function (p) { return p.vendorId === v.id; }).length;
              return used ? 'This vendor is referenced by ' + U.pluralise(used, 'record') +
                '. Mark the vendor inactive instead.' : null;
            })
        ],
        onRowClick: vendorDetail,
        exportName: 'vendors',
        footer: function (list) {
          return [{ text: 'Total paid to listed vendors', colspan: 5 },
            { text: M.format(M.sum(list, function (v) { return vendorSpend(v.id); })), align: 'right' },
            { text: '' }, { text: '' }];
        },
        empty: {
          icon: '🏭', title: 'No vendors registered',
          message: 'Register suppliers so expenses and payment requests can be linked to them and their spend tracked.',
          actionLabel: GOMS.Auth.can('vendors:create') ? '+ Add vendor' : null,
          onAction: function () { vendorForm(null); }
        }
      }));
    }
  };

  GOMS.Records = {
    deleteAction: deleteAction,
    saveRecord: saveRecord,
    attachmentField: attachmentField,
    attachmentItem: attachmentItem,
    PRIORITIES: PRIORITIES,
    incomingForm: incomingForm,
    outgoingForm: outgoingForm,
    recordForm: recordForm,
    staffForm: staffForm,
    vendorForm: vendorForm,
    printCorrespondence: printCorrespondence
  };
})(window);

/* ==========================================================================
 * records.js (part 2) — assets, inventory, meetings and tasks.
 * ========================================================================== */
(function (global) {
  'use strict';

  var GOMS = global.GOMS;
  var U = GOMS.Utils, DB = GOMS.DB, M = U.Money, D = U.Dates;
  var R = GOMS.Records;

  /* ======================================================================
   * ASSET REGISTER
   * ==================================================================== */

  var ASSET_STATUSES = ['Active', 'Under Maintenance', 'Lost', 'Disposed', 'Transferred'];
  var ASSET_CONDITIONS = ['New', 'Good', 'Fair', 'Poor', 'Unserviceable'];
  var ASSET_CATEGORIES = ['Furniture', 'IT Equipment', 'Vehicle', 'Machinery', 'Building',
    'Office Equipment', 'Communication Equipment', 'Generator', 'Land', 'Other'];

  function assetForm(existing) {
    return GOMS.UI.formModal({
      title: existing ? 'Edit asset ' + existing.assetId : 'Add asset',
      subtitle: 'Fixed assets owned by this office.',
      submitLabel: existing ? 'Save changes' : 'Add asset',
      values: existing || {
        purchaseDate: D.today(), status: 'Active', condition: 'Good',
        category: 'Office Equipment', location: DB.settings().deptName
      },
      fields: [
        { name: 'assetId', label: 'Asset ID', type: 'text',
          readonly: !GOMS.Auth.isAdmin(), placeholder: existing ? '' : 'Generated automatically' },
        { name: 'name', label: 'Asset name', type: 'text', required: true },
        { name: 'category', label: 'Category', type: 'select', required: true, options: ASSET_CATEGORIES },
        { name: 'serialNumber', label: 'Serial / registration number', type: 'text' },
        { name: 'purchaseDate', label: 'Purchase date', type: 'date', required: true },
        { name: 'purchaseCostMinor', label: 'Purchase cost', type: 'money', required: true, nonNegative: true },
        { name: 'currentValueMinor', label: 'Current value', type: 'money', nonNegative: true,
          help: 'Leave blank to use the purchase cost.' },
        { name: 'location', label: 'Location', type: 'text' },
        { name: 'assignedStaffId', label: 'Assigned to', type: 'select',
          options: DB.staffOptions(), placeholder: 'Not assigned' },
        { name: 'condition', label: 'Condition', type: 'select', required: true, options: ASSET_CONDITIONS },
        { name: 'status', label: 'Status', type: 'select', required: true, options: ASSET_STATUSES },
        { name: 'warrantyExpiry', label: 'Warranty expires', type: 'date' },
        { name: 'notes', label: 'Notes', type: 'textarea', full: true, rows: 2 }
      ],
      onSubmit: function (v) {
        return R.saveRecord('assets', 'assets', existing, {
          name: v.name, category: v.category, serialNumber: v.serialNumber,
          purchaseDate: v.purchaseDate, date: v.purchaseDate,
          purchaseCostMinor: M.safe(v.purchaseCostMinor),
          currentValueMinor: M.isValid(v.currentValueMinor) ? v.currentValueMinor : M.safe(v.purchaseCostMinor),
          location: v.location, assignedStaffId: v.assignedStaffId || null,
          condition: v.condition, status: v.status, warrantyExpiry: v.warrantyExpiry, notes: v.notes,
          assetId: (v.assetId && GOMS.Auth.isAdmin()) ? v.assetId : (existing && existing.assetId)
        }, {
          numberField: 'assetId', series: 'asset', label: 'Asset',
          describe: function (r) { return r.assetId + ' — ' + r.name; }
        });
      }
    });
  }

  GOMS.modules.assets = {
    title: 'Assets', icon: '🖥️', perm: 'assets:view',
    render: function (host) {
      var UI = GOMS.UI;
      var rows = U.sortBy(DB.all('assets'), 'name');
      var active = rows.filter(function (a) { return a.status === 'Active'; });

      host.appendChild(UI.pageHeader({
        title: 'Asset register',
        subtitle: 'Fixed assets, their location, custodian and condition.',
        actions: [GOMS.Auth.can('assets:create')
          ? UI.button('+ Add asset', function () { assetForm(null); }, 'btn-primary') : null]
      }));

      if (rows.length) {
        host.appendChild(U.el('div', { class: 'kpi-grid' }, [
          UI.kpi({ label: 'Total assets', value: String(rows.length) }),
          UI.kpi({ label: 'Active', tone: 'ok', value: String(active.length) }),
          UI.kpi({ label: 'Purchase value', tone: 'info',
            value: M.format(M.sum(rows, function (a) { return a.purchaseCostMinor; })) }),
          UI.kpi({ label: 'Current book value', tone: 'accent',
            value: M.format(M.sum(rows, function (a) { return a.currentValueMinor; })) })
        ]));
      }

      host.appendChild(UI.dataTable({
        id: 'assets-table', module: 'assets', title: 'assets',
        rows: rows,
        searchFields: ['assetId', 'name', 'category', 'serialNumber', 'location',
          function (a) { return DB.staffName(a.assignedStaffId); }],
        filters: [
          { key: 'status', label: 'Status', allLabel: 'All statuses', options: ASSET_STATUSES },
          { key: 'category', label: 'Category', allLabel: 'All categories', options: ASSET_CATEGORIES },
          { key: 'condition', label: 'Condition', allLabel: 'All conditions', options: ASSET_CONDITIONS }
        ],
        sort: { key: 'name', dir: 'asc' },
        columns: [
          { key: 'assetId', label: 'Asset ID', sortable: true, class: 'mono', width: '130px' },
          { key: 'name', label: 'Asset', sortable: true },
          { key: 'category', label: 'Category', sortable: true },
          { key: 'serialNumber', label: 'Serial No.' },
          { key: 'location', label: 'Location', sortable: true },
          { key: 'assignedStaffId', label: 'Assigned to',
            value: function (a) { return DB.staffName(a.assignedStaffId); } },
          { key: 'purchaseCostMinor', label: 'Cost', align: 'right', sortable: true,
            value: function (a) { return M.format(a.purchaseCostMinor); },
            sortValue: function (a) { return M.safe(a.purchaseCostMinor); },
            csv: function (a) { return M.plain(a.purchaseCostMinor); } },
          { key: 'currentValueMinor', label: 'Value', align: 'right', sortable: true,
            value: function (a) { return M.format(a.currentValueMinor); },
            sortValue: function (a) { return M.safe(a.currentValueMinor); },
            csv: function (a) { return M.plain(a.currentValueMinor); } },
          { key: 'condition', label: 'Condition', sortable: true, width: '110px' },
          { key: 'status', label: 'Status', sortable: true, width: '135px',
            node: function (a) { return UI.badge(a.status); }, csv: function (a) { return a.status; } },
          { key: '_actions', label: 'Actions' }
        ],
        rowActions: [
          { label: 'Edit', perm: 'assets:edit', onClick: function (a) { assetForm(a); } },
          R.deleteAction('assets', 'assets', 'asset', function (a) { return a.assetId + ' — ' + a.name; })
        ],
        onRowClick: function (a) {
          UI.detail({
            title: a.name, subtitle: a.assetId + ' · ' + a.category,
            actions: GOMS.Auth.can('assets:edit') ? [UI.button('Edit', function () { assetForm(a); })] : [],
            sections: [{ items: [
              { label: 'Asset ID', value: a.assetId },
              { label: 'Category', value: a.category },
              { label: 'Serial number', value: a.serialNumber },
              { label: 'Purchase date', value: D.format(a.purchaseDate) },
              { label: 'Purchase cost', value: M.format(a.purchaseCostMinor) },
              { label: 'Current value', value: M.format(a.currentValueMinor) },
              { label: 'Location', value: a.location },
              { label: 'Assigned to', value: DB.staffName(a.assignedStaffId) },
              { label: 'Condition', node: UI.badge(a.condition) },
              { label: 'Status', node: UI.badge(a.status) },
              { label: 'Warranty expires', value: a.warrantyExpiry ? D.format(a.warrantyExpiry) : null },
              { label: 'Notes', value: a.notes, block: true }
            ] }]
          });
        },
        exportName: 'asset-register',
        onPrint: function (filtered) {
          var html = GOMS.Doc.render({
            title: 'Asset Register',
            refLeft: 'Assets: ' + filtered.length,
            refRight: 'Printed: ' + D.format(D.today()),
            bodyHtml: GOMS.Doc.summary([
              { label: 'Purchase value', value: M.format(M.sum(filtered, function (a) { return a.purchaseCostMinor; })) },
              { label: 'Current value', value: M.format(M.sum(filtered, function (a) { return a.currentValueMinor; })) },
              { label: 'Items', value: String(filtered.length) }
            ]) + GOMS.Doc.table({
              columns: ['Asset ID', 'Asset', 'Category', 'Serial No.', 'Location', 'Assigned to',
                { label: 'Cost', num: true }, { label: 'Value', num: true }, 'Condition', 'Status'],
              rows: filtered.map(function (a) {
                return [a.assetId, a.name, a.category, a.serialNumber || '', a.location || '',
                  DB.staffName(a.assignedStaffId) || '', { num: M.format(a.purchaseCostMinor) },
                  { num: M.format(a.currentValueMinor) }, a.condition, a.status];
              }),
              totals: ['', '', '', '', '', 'TOTAL',
                { num: M.format(M.sum(filtered, function (a) { return a.purchaseCostMinor; })) },
                { num: M.format(M.sum(filtered, function (a) { return a.currentValueMinor; })) }, '', ''],
              emptyText: 'No assets recorded.'
            }),
            signatures: [{ role: 'Prepared by', name: (GOMS.Auth.currentUser() || {}).fullName || '' },
              { role: 'Verified by', name: '' }, { role: 'Approved by', name: '' }],
            documentRef: 'AST/REG/' + D.today()
          });
          UI.previewDocument({ title: 'Asset register', html: html,
            audit: { module: 'assets', text: 'Printed asset register (' + filtered.length + ' assets)' } });
        },
        footer: function (list) {
          return [{ text: 'Totals', colspan: 6 },
            { text: M.format(M.sum(list, function (a) { return a.purchaseCostMinor; })), align: 'right' },
            { text: M.format(M.sum(list, function (a) { return a.currentValueMinor; })), align: 'right' },
            { text: '' }, { text: '' }, { text: '' }];
        },
        empty: {
          icon: '🖥️', title: 'No assets recorded',
          message: 'Record fixed assets so they can be tracked, valued and verified at stocktake.',
          actionLabel: GOMS.Auth.can('assets:create') ? '+ Add asset' : null,
          onAction: function () { assetForm(null); }
        }
      }));
    }
  };

  /* ======================================================================
   * INVENTORY / STORES
   *
   * Quantity on hand is never stored on the item: it is the sum of the
   * signed stock movements, so the item card and the movement history can
   * never disagree.
   * ==================================================================== */

  var ITEM_CATEGORIES = ['Stationery', 'Cleaning Supplies', 'IT Consumables', 'Fuel',
    'Spare Parts', 'Uniforms', 'Medical Supplies', 'Furniture', 'Other'];
  var UNITS = ['Piece', 'Box', 'Pack', 'Ream', 'Carton', 'Litre', 'Kilogram', 'Metre', 'Set', 'Roll'];

  function itemQuantity(itemId) {
    return DB.filter('stockMoves', function (m) { return m.itemId === itemId; })
      .reduce(function (sum, m) { return sum + (Number(m.quantity) || 0); }, 0);
  }

  function itemStockLevel(item) {
    var qty = itemQuantity(item.id);
    var min = Number(item.minimumStock) || 0;
    if (qty <= 0) return { qty: qty, label: 'Out of stock', tone: 'danger' };
    if (qty <= min) return { qty: qty, label: 'Low stock', tone: 'warn' };
    return { qty: qty, label: 'In stock', tone: 'ok' };
  }

  function itemValue(item) {
    return itemQuantity(item.id) * M.safe(item.unitCostMinor);
  }

  function inventoryValuation() {
    return DB.all('inventory').reduce(function (sum, item) { return sum + itemValue(item); }, 0);
  }

  function itemForm(existing) {
    return GOMS.UI.formModal({
      title: existing ? 'Edit item ' + existing.itemCode : 'Add inventory item',
      subtitle: existing ? 'Quantity is changed through stock movements, not here.' : null,
      submitLabel: existing ? 'Save changes' : 'Add item',
      values: existing || {
        unit: 'Piece', minimumStock: 5, status: 'Active',
        category: 'Stationery', location: 'Main Store', openingQuantity: 0
      },
      fields: [
        { name: 'itemCode', label: 'Item code', type: 'text',
          readonly: !GOMS.Auth.isAdmin(), placeholder: existing ? '' : 'Generated automatically' },
        { name: 'name', label: 'Item name', type: 'text', required: true },
        { name: 'category', label: 'Category', type: 'select', required: true, options: ITEM_CATEGORIES },
        { name: 'unit', label: 'Unit of issue', type: 'select', required: true, options: UNITS },
        existing ? null : { name: 'openingQuantity', label: 'Opening quantity', type: 'number',
          min: 0, integer: true, required: true,
          help: 'Recorded as an opening stock receipt so the movement history is complete.' },
        { name: 'minimumStock', label: 'Minimum stock level', type: 'number', min: 0, integer: true, required: true,
          help: 'A low-stock alert appears when the quantity falls to this level.' },
        { name: 'unitCostMinor', label: 'Unit cost', type: 'money', required: true, nonNegative: true },
        { name: 'supplierVendorId', label: 'Preferred supplier', type: 'select',
          options: DB.vendorOptions(), placeholder: 'Not specified' },
        { name: 'location', label: 'Store location', type: 'text' },
        { name: 'status', label: 'Status', type: 'select', required: true, options: ['Active', 'Discontinued'] },
        { name: 'notes', label: 'Notes', type: 'textarea', full: true, rows: 2 }
      ].filter(Boolean),
      onSubmit: function (v) {
        return R.saveRecord('inventory', 'inventory', existing, {
          name: v.name, category: v.category, unit: v.unit,
          minimumStock: Number(v.minimumStock) || 0,
          unitCostMinor: M.safe(v.unitCostMinor),
          supplierVendorId: v.supplierVendorId || null,
          location: v.location, status: v.status, notes: v.notes,
          itemCode: (v.itemCode && GOMS.Auth.isAdmin()) ? v.itemCode : (existing && existing.itemCode)
        }, {
          numberField: 'itemCode', series: 'item', label: 'Inventory item',
          describe: function (r) { return r.itemCode + ' — ' + r.name; }
        }).then(function (saved) {
          var opening = Number(v.openingQuantity) || 0;
          if (!existing && opening > 0) {
            return DB.put('stockMoves', {
              id: U.uid('stk'), itemId: saved.id, type: 'Received', quantity: opening,
              date: D.today(), reference: 'Opening balance', issuedTo: '',
              by: (GOMS.Auth.currentUser() || {}).fullName || 'System',
              notes: 'Opening stock recorded when the item was created'
            }).then(function () { GOMS.App.refresh(); return saved; });
          }
          return saved;
        });
      }
    });
  }

  function stockMoveForm(item, type) {
    var level = itemStockLevel(item);
    return GOMS.UI.formModal({
      title: type + ' stock — ' + item.name,
      subtitle: 'Current quantity: ' + level.qty + ' ' + item.unit.toLowerCase() + '(s)',
      submitLabel: 'Record movement',
      size: 'md',
      values: { date: D.today(), quantity: 1 },
      fields: [
        { name: 'date', label: 'Date', type: 'date', required: true, notFuture: true },
        { name: 'quantity', label: type === 'Adjustment' ? 'Adjustment (+/-)' : 'Quantity',
          type: 'number', required: true, integer: true,
          min: type === 'Adjustment' ? undefined : 1,
          help: type === 'Adjustment'
            ? 'Use a negative number to reduce the recorded quantity.'
            : 'Whole units only.',
          validate: function (value) {
            if (type === 'Issued' && Number(value) > level.qty) {
              return 'Only ' + level.qty + ' in stock — cannot issue more than is held.';
            }
            if (type === 'Adjustment' && level.qty + Number(value) < 0) {
              return 'That adjustment would take the quantity below zero.';
            }
            if (type === 'Adjustment' && Number(value) === 0) return 'Enter a non-zero adjustment.';
            return null;
          } },
        type === 'Issued' ? { name: 'issuedTo', label: 'Issued to', type: 'text', required: true } : null,
        { name: 'reference', label: 'Reference', type: 'text',
          placeholder: type === 'Received' ? 'Delivery note or invoice number' : 'Requisition number' },
        { name: 'notes', label: 'Notes', type: 'textarea', full: true, rows: 2 }
      ].filter(Boolean),
      onSubmit: function (v) {
        var signed = type === 'Issued' ? -Math.abs(Number(v.quantity)) : Number(v.quantity);
        return DB.put('stockMoves', {
          id: U.uid('stk'), itemId: item.id, type: type, quantity: signed,
          date: v.date, reference: v.reference, issuedTo: v.issuedTo || '',
          by: (GOMS.Auth.currentUser() || {}).fullName || 'System', notes: v.notes
        }).then(function (move) {
          GOMS.Audit.log('inventory.' + type.toLowerCase(), 'inventory', item.id,
            type + ' ' + Math.abs(signed) + ' ' + item.unit.toLowerCase() + '(s) of ' + item.name +
            ' (' + item.itemCode + '). New quantity: ' + itemQuantity(item.id));
          var after = itemStockLevel(item);
          GOMS.UI.success(type + ' recorded. ' + item.name + ' now has ' + after.qty + ' in stock.');
          if (after.tone !== 'ok') {
            GOMS.UI.warn(item.name + ' is at or below the minimum stock level of ' + item.minimumStock + '.', 'Low stock');
          }
          GOMS.App.refresh();
          return move;
        });
      }
    });
  }

  function itemDetail(item) {
    var UI = GOMS.UI;
    var level = itemStockLevel(item);
    var moves = U.sortBy(DB.filter('stockMoves', function (m) { return m.itemId === item.id; }), 'date', 'desc');

    UI.detail({
      title: item.name,
      subtitle: item.itemCode + ' · ' + level.qty + ' ' + item.unit.toLowerCase() + '(s) in stock',
      size: 'xl',
      actions: [
        GOMS.Auth.can('inventory:edit') ? UI.button('Receive', function () { stockMoveForm(item, 'Received'); }, 'btn-ok') : null,
        GOMS.Auth.can('inventory:edit') ? UI.button('Issue', function () { stockMoveForm(item, 'Issued'); }) : null,
        GOMS.Auth.can('inventory:edit') ? UI.button('Adjust', function () { stockMoveForm(item, 'Adjustment'); }) : null,
        GOMS.Auth.can('inventory:edit') ? UI.button('Edit item', function () { itemForm(item); }) : null
      ].filter(Boolean),
      sections: [
        { items: [
          { label: 'Item code', value: item.itemCode },
          { label: 'Category', value: item.category },
          { label: 'Quantity on hand', value: level.qty + ' ' + item.unit.toLowerCase() + '(s)' },
          { label: 'Stock level', node: UI.badge(level.label, level.tone) },
          { label: 'Minimum stock', value: item.minimumStock },
          { label: 'Unit cost', value: M.format(item.unitCostMinor) },
          { label: 'Stock value', value: M.format(itemValue(item)) },
          { label: 'Preferred supplier', value: DB.vendorName(item.supplierVendorId) },
          { label: 'Location', value: item.location },
          { label: 'Status', node: UI.badge(item.status) },
          { label: 'Notes', value: item.notes, block: true }
        ] },
        { title: 'Stock movements (' + moves.length + ')',
          node: moves.length ? UI.dataTable({
            id: 'moves-' + item.id, pageSize: 10, stackable: false, rows: moves,
            searchFields: ['reference', 'issuedTo', 'notes', 'type'],
            columns: [
              { key: 'date', label: 'Date', sortable: true, value: function (m) { return D.format(m.date); },
                sortValue: function (m) { return m.date; } },
              { key: 'type', label: 'Movement', node: function (m) { return UI.badge(m.type); },
                csv: function (m) { return m.type; } },
              { key: 'quantity', label: 'Quantity', align: 'right',
                node: function (m) {
                  return U.el('span', { class: 'num ' + (m.quantity < 0 ? 'neg' : 'pos'),
                    text: (m.quantity > 0 ? '+' : '') + m.quantity });
                }, csv: function (m) { return m.quantity; } },
              { key: 'reference', label: 'Reference' },
              { key: 'issuedTo', label: 'Issued to' },
              { key: 'by', label: 'Recorded by' }
            ]
          }) : U.el('p', { class: 'muted', text: 'No stock movements recorded.' }) }
      ]
    });
  }

  GOMS.modules.inventory = {
    title: 'Inventory', icon: '📦', perm: 'inventory:view',
    render: function (host) {
      var UI = GOMS.UI;
      var rows = U.sortBy(DB.all('inventory'), 'name');
      var low = rows.filter(function (i) { return itemStockLevel(i).tone !== 'ok'; });

      host.appendChild(UI.pageHeader({
        title: 'Inventory and stores',
        subtitle: 'Consumable stock with receipts, issues, adjustments and valuation.',
        actions: [GOMS.Auth.can('inventory:create')
          ? UI.button('+ Add item', function () { itemForm(null); }, 'btn-primary') : null]
      }));

      if (rows.length) {
        host.appendChild(U.el('div', { class: 'kpi-grid' }, [
          UI.kpi({ label: 'Stock items', value: String(rows.length) }),
          UI.kpi({ label: 'Inventory value', tone: 'info', value: M.format(inventoryValuation()) }),
          UI.kpi({ label: 'Low or out of stock', tone: low.length ? 'danger' : 'ok', value: String(low.length) }),
          UI.kpi({ label: 'Movements recorded', value: String(DB.all('stockMoves').length) })
        ]));

        if (low.length) {
          host.appendChild(U.el('p', { class: 'notice notice-warn',
            text: low.length + ' item(s) at or below the minimum stock level: ' +
              low.slice(0, 6).map(function (i) { return i.name; }).join(', ') + (low.length > 6 ? '…' : '') }));
        }
      }

      host.appendChild(UI.dataTable({
        id: 'inventory-table', module: 'inventory', title: 'inventory items',
        rows: rows,
        searchFields: ['itemCode', 'name', 'category', 'location',
          function (i) { return DB.vendorName(i.supplierVendorId); }],
        filters: [
          { key: 'category', label: 'Category', allLabel: 'All categories', options: ITEM_CATEGORIES },
          { key: 'status', label: 'Status', allLabel: 'All statuses', options: ['Active', 'Discontinued'] },
          { key: '_level', label: 'Stock level', allLabel: 'All levels',
            options: [{ value: 'ok', label: 'In stock' }, { value: 'warn', label: 'Low stock' },
              { value: 'danger', label: 'Out of stock' }],
            match: function (i, v) { return itemStockLevel(i).tone === v; } }
        ],
        sort: { key: 'name', dir: 'asc' },
        columns: [
          { key: 'itemCode', label: 'Code', sortable: true, class: 'mono', width: '130px' },
          { key: 'name', label: 'Item', sortable: true },
          { key: 'category', label: 'Category', sortable: true },
          { key: '_qty', label: 'Quantity', align: 'right', sortable: true,
            value: function (i) { return String(itemQuantity(i.id)); },
            sortValue: function (i) { return itemQuantity(i.id); } },
          { key: 'unit', label: 'Unit', width: '90px' },
          { key: 'minimumStock', label: 'Min.', align: 'right', width: '70px' },
          { key: 'unitCostMinor', label: 'Unit cost', align: 'right', sortable: true,
            value: function (i) { return M.format(i.unitCostMinor); },
            sortValue: function (i) { return M.safe(i.unitCostMinor); },
            csv: function (i) { return M.plain(i.unitCostMinor); } },
          { key: '_value', label: 'Value', align: 'right', sortable: true,
            value: function (i) { return M.format(itemValue(i)); },
            sortValue: function (i) { return itemValue(i); },
            csv: function (i) { return M.plain(itemValue(i)); } },
          { key: 'location', label: 'Location' },
          { key: '_level', label: 'Level', width: '110px',
            node: function (i) { var l = itemStockLevel(i); return UI.badge(l.label, l.tone); },
            csv: function (i) { return itemStockLevel(i).label; } },
          { key: '_actions', label: 'Actions' }
        ],
        rowActions: [
          { label: 'View', onClick: itemDetail },
          { label: 'Receive', perm: 'inventory:edit', onClick: function (i) { stockMoveForm(i, 'Received'); } },
          { label: 'Issue', perm: 'inventory:edit', onClick: function (i) { stockMoveForm(i, 'Issued'); } },
          { label: 'Edit', perm: 'inventory:edit', onClick: function (i) { itemForm(i); } },
          R.deleteAction('inventory', 'inventory', 'inventory item',
            function (i) { return i.itemCode + ' — ' + i.name; },
            function (i) {
              var moves = DB.filter('stockMoves', function (m) { return m.itemId === i.id; }).length;
              return moves ? 'This item has ' + U.pluralise(moves, 'stock movement') +
                '. Mark it discontinued instead of deleting it.' : null;
            })
        ],
        onRowClick: itemDetail,
        exportName: 'inventory',
        onPrint: function (filtered) {
          var html = GOMS.Doc.render({
            title: 'Inventory Report',
            refLeft: 'Items: ' + filtered.length,
            refRight: 'Printed: ' + D.format(D.today()),
            bodyHtml: GOMS.Doc.summary([
              { label: 'Items', value: String(filtered.length) },
              { label: 'Total value', value: M.format(filtered.reduce(function (s, i) { return s + itemValue(i); }, 0)) },
              { label: 'Low stock', value: String(filtered.filter(function (i) { return itemStockLevel(i).tone !== 'ok'; }).length) }
            ]) + GOMS.Doc.table({
              columns: ['Code', 'Item', 'Category', { label: 'Qty', num: true }, 'Unit',
                { label: 'Min', num: true }, { label: 'Unit cost', num: true }, { label: 'Value', num: true }, 'Level'],
              rows: filtered.map(function (i) {
                var l = itemStockLevel(i);
                return [i.itemCode, i.name, i.category, { num: String(l.qty) }, i.unit,
                  { num: String(i.minimumStock) }, { num: M.format(i.unitCostMinor) },
                  { num: M.format(itemValue(i)) }, l.label];
              }),
              totals: ['', '', '', '', '', '', 'TOTAL',
                { num: M.format(filtered.reduce(function (s, i) { return s + itemValue(i); }, 0)) }, ''],
              emptyText: 'No inventory items recorded.'
            }),
            signatures: [{ role: 'Store Officer', name: '' }, { role: 'Verified by', name: '' }],
            documentRef: 'INV/REP/' + D.today()
          });
          UI.previewDocument({ title: 'Inventory report', html: html,
            audit: { module: 'inventory', text: 'Printed inventory report (' + filtered.length + ' items)' } });
        },
        footer: function (list) {
          return [{ text: 'Total inventory value', colspan: 7 },
            { text: M.format(list.reduce(function (s, i) { return s + itemValue(i); }, 0)), align: 'right' },
            { text: '' }, { text: '' }, { text: '' }];
        },
        empty: {
          icon: '📦', title: 'No inventory items',
          message: 'Add stock items to record receipts and issues, track minimum levels and value the store.',
          actionLabel: GOMS.Auth.can('inventory:create') ? '+ Add item' : null,
          onAction: function () { itemForm(null); }
        }
      }));
    }
  };

  /* ======================================================================
   * MEETINGS
   * ==================================================================== */

  var MEETING_STATUSES = ['Scheduled', 'Held', 'Postponed', 'Cancelled'];

  /** Action items are entered one per line as: description | responsible | due date */
  function parseActionItems(text) {
    return String(text || '').split(/\r?\n/).map(function (line) { return line.trim(); })
      .filter(Boolean).map(function (line) {
        var parts = line.split('|').map(function (p) { return p.trim(); });
        return { description: parts[0] || '', responsible: parts[1] || '', deadline: parts[2] || '' };
      });
  }

  function meetingForm(existing) {
    return GOMS.UI.formModal({
      title: existing ? 'Edit ' + existing.meetingNumber : 'New meeting',
      subtitle: 'Agenda before the meeting; minutes, decisions and action items after it.',
      submitLabel: existing ? 'Save changes' : 'Create meeting',
      size: 'xl',
      values: existing || {
        date: D.today(), time: '10:00', status: 'Scheduled',
        location: 'Conference Room', chairperson: (GOMS.Auth.currentUser() || {}).fullName || ''
      },
      fields: [
        { name: 'meetingNumber', label: 'Meeting number', type: 'text',
          readonly: !GOMS.Auth.isAdmin(), placeholder: existing ? '' : 'Generated automatically' },
        { name: 'title', label: 'Meeting title', type: 'text', required: true },
        { name: 'date', label: 'Date', type: 'date', required: true },
        { name: 'time', label: 'Time', type: 'time', required: true },
        { name: 'location', label: 'Location', type: 'text', required: true },
        { name: 'chairperson', label: 'Chairperson', type: 'text', required: true },
        { name: 'status', label: 'Status', type: 'select', required: true, options: MEETING_STATUSES },
        { name: 'participants', label: 'Participants', type: 'textarea', full: true, rows: 3,
          help: 'One name per line, or separated by commas.' },
        { name: 'agenda', label: 'Agenda', type: 'textarea', full: true, rows: 5, required: true },
        { name: 'minutes', label: 'Minutes', type: 'textarea', full: true, tall: true, rows: 10 },
        { name: 'decisions', label: 'Decisions', type: 'textarea', full: true, rows: 4 },
        { name: 'actionItems', label: 'Action items', type: 'textarea', full: true, rows: 5,
          placeholder: 'Prepare quarterly return | J. Bello | 2026-09-30',
          help: 'One per line, as: description | responsible person | deadline (YYYY-MM-DD).' }
      ],
      onSubmit: function (v) {
        return R.saveRecord('meetings', 'meetings', existing, {
          title: v.title, date: v.date, time: v.time, location: v.location,
          chairperson: v.chairperson, status: v.status, participants: v.participants,
          agenda: v.agenda, minutes: v.minutes, decisions: v.decisions,
          actionItems: v.actionItems,
          meetingNumber: (v.meetingNumber && GOMS.Auth.isAdmin()) ? v.meetingNumber : (existing && existing.meetingNumber)
        }, {
          numberField: 'meetingNumber', series: 'meeting', label: 'Meeting',
          describe: function (r) { return r.meetingNumber + ' — ' + r.title; }
        });
      }
    });
  }

  function printMinutes(meeting) {
    var items = parseActionItems(meeting.actionItems);
    var html = GOMS.Doc.render({
      title: 'Minutes of Meeting',
      documentRef: meeting.meetingNumber,
      refLeft: 'Meeting No: ' + meeting.meetingNumber,
      refRight: 'Date: ' + D.formatLong(meeting.date),
      fields: [
        ['Title', meeting.title],
        ['Time', meeting.time],
        ['Venue', meeting.location],
        ['Chairperson', meeting.chairperson],
        ['Status', meeting.status]
      ],
      bodyHtml:
        (meeting.participants ? GOMS.Doc.section('Participants', GOMS.Doc.paragraphs(meeting.participants)) : '') +
        GOMS.Doc.section('Agenda', GOMS.Doc.paragraphs(meeting.agenda)) +
        (meeting.minutes ? GOMS.Doc.section('Minutes', GOMS.Doc.paragraphs(meeting.minutes)) : '') +
        (meeting.decisions ? GOMS.Doc.section('Decisions', GOMS.Doc.paragraphs(meeting.decisions)) : '') +
        (items.length ? GOMS.Doc.section('Action items', GOMS.Doc.table({
          columns: [{ label: 'No.', width: '40px' }, 'Action required', 'Responsible', 'Deadline'],
          rows: items.map(function (it, i) {
            return [String(i + 1), it.description, it.responsible || 'To be assigned',
              it.deadline ? D.format(it.deadline) : 'Not set'];
          })
        })) : ''),
      signatures: [
        { role: 'Recorded by', name: (GOMS.Auth.currentUser() || {}).fullName || '' },
        { role: 'Chairperson', name: meeting.chairperson }
      ],
      watermark: meeting.status === 'Cancelled' ? 'Cancelled' : null
    });
    GOMS.UI.previewDocument({
      title: 'Minutes — ' + meeting.meetingNumber, subtitle: meeting.title, html: html,
      audit: { module: 'meetings', id: meeting.id, text: 'Printed minutes of ' + meeting.meetingNumber }
    });
  }

  function meetingDetail(meeting) {
    var UI = GOMS.UI;
    var items = parseActionItems(meeting.actionItems);
    UI.detail({
      title: meeting.title,
      subtitle: meeting.meetingNumber + ' · ' + D.format(meeting.date) + ' ' + meeting.time,
      size: 'xl',
      actions: [
        GOMS.Auth.can('meetings:edit') ? UI.button('Edit', function () { meetingForm(meeting); }) : null,
        GOMS.Auth.can('meetings:print') ? UI.button('Print minutes', function () { printMinutes(meeting); }, 'btn-primary') : null
      ].filter(Boolean),
      sections: [
        { items: [
          { label: 'Meeting number', value: meeting.meetingNumber },
          { label: 'Date and time', value: D.format(meeting.date) + ' at ' + meeting.time },
          { label: 'Location', value: meeting.location },
          { label: 'Chairperson', value: meeting.chairperson },
          { label: 'Status', node: UI.badge(meeting.status) },
          { label: 'Participants', value: meeting.participants, block: true },
          { label: 'Agenda', value: meeting.agenda, block: true },
          { label: 'Minutes', value: meeting.minutes, block: true },
          { label: 'Decisions', value: meeting.decisions, block: true }
        ] },
        items.length ? {
          title: 'Action items (' + items.length + ')',
          node: U.el('div', { class: 'split-list' }, items.map(function (it) {
            return U.el('div', {}, [
              U.el('div', { text: it.description }),
              U.el('div', { class: 'small muted',
                text: 'Responsible: ' + (it.responsible || 'unassigned') +
                  ' · Deadline: ' + (it.deadline ? D.format(it.deadline) : 'not set') }),
              GOMS.Auth.can('tasks:create') ? U.el('button', {
                class: 'row-act', type: 'button', text: 'Create task',
                onclick: function () {
                  GOMS.Tasks.form(null, {
                    title: U.truncate(it.description, 100),
                    description: 'From meeting ' + meeting.meetingNumber + ': ' + it.description,
                    assignedTo: it.responsible,
                    dueDate: D.isValidISO(it.deadline) ? it.deadline : D.addDays(D.today(), 14)
                  });
                }
              }) : null
            ]);
          }))
        } : null
      ].filter(Boolean)
    });
  }

  GOMS.modules.meetings = {
    title: 'Meetings', icon: '📅', perm: 'meetings:view',
    render: function (host) {
      var UI = GOMS.UI;
      var rows = U.sortBy(DB.all('meetings'), 'date', 'desc');

      host.appendChild(UI.pageHeader({
        title: 'Meetings',
        subtitle: 'Agenda, minutes, decisions and action items — printable as official minutes.',
        actions: [GOMS.Auth.can('meetings:create')
          ? UI.button('+ New meeting', function () { meetingForm(null); }, 'btn-primary') : null]
      }));

      if (rows.length) {
        var upcoming = rows.filter(function (m) { return m.status === 'Scheduled' && m.date >= D.today(); });
        host.appendChild(U.el('div', { class: 'kpi-grid' }, [
          UI.kpi({ label: 'Total meetings', value: String(rows.length) }),
          UI.kpi({ label: 'Upcoming', tone: 'info', value: String(upcoming.length) }),
          UI.kpi({ label: 'Held', tone: 'ok', value: String(rows.filter(function (m) { return m.status === 'Held'; }).length) }),
          UI.kpi({ label: 'Open action items', tone: 'warn',
            value: String(rows.reduce(function (n, m) { return n + parseActionItems(m.actionItems).length; }, 0)) })
        ]));
      }

      host.appendChild(UI.dataTable({
        id: 'meetings-table', module: 'meetings', title: 'meetings',
        rows: rows,
        searchFields: ['meetingNumber', 'title', 'chairperson', 'location', 'agenda', 'minutes', 'participants'],
        filters: [
          { key: 'status', label: 'Status', allLabel: 'All statuses', options: MEETING_STATUSES },
          GOMS.Finance.periodFilter('date')
        ],
        sort: { key: 'date', dir: 'desc' },
        columns: [
          { key: 'meetingNumber', label: 'Meeting No.', sortable: true, class: 'mono', width: '140px' },
          { key: 'date', label: 'Date', sortable: true, width: '105px',
            value: function (m) { return D.format(m.date); }, sortValue: function (m) { return m.date; } },
          { key: 'time', label: 'Time', width: '75px' },
          { key: 'title', label: 'Title', sortable: true },
          { key: 'location', label: 'Location' },
          { key: 'chairperson', label: 'Chairperson', sortable: true },
          { key: '_actions_count', label: 'Actions', align: 'right', width: '80px',
            value: function (m) { return String(parseActionItems(m.actionItems).length); } },
          { key: 'status', label: 'Status', sortable: true, width: '105px',
            node: function (m) { return UI.badge(m.status); }, csv: function (m) { return m.status; } },
          { key: '_actions', label: 'Actions' }
        ],
        rowActions: [
          { label: 'View', onClick: meetingDetail },
          { label: 'Edit', perm: 'meetings:edit', onClick: function (m) { meetingForm(m); } },
          { label: 'Minutes', perm: 'meetings:print', onClick: printMinutes },
          R.deleteAction('meetings', 'meetings', 'meeting', function (m) { return m.meetingNumber + ' — ' + m.title; })
        ],
        onRowClick: meetingDetail,
        exportName: 'meetings',
        empty: {
          icon: '📅', title: 'No meetings recorded',
          message: 'Schedule a meeting to capture its agenda, then record minutes, decisions and action items afterwards.',
          actionLabel: GOMS.Auth.can('meetings:create') ? '+ New meeting' : null,
          onAction: function () { meetingForm(null); }
        }
      }));
    }
  };

  /* ======================================================================
   * TASKS
   * ==================================================================== */

  var TASK_STATUSES = ['Not Started', 'In Progress', 'Completed', 'Cancelled'];

  function isOverdue(task) {
    return task.dueDate && task.dueDate < D.today() &&
      ['Completed', 'Cancelled'].indexOf(task.status) === -1;
  }

  function taskForm(existing, presets) {
    return GOMS.UI.formModal({
      title: existing ? 'Edit ' + existing.taskId : 'New task',
      submitLabel: existing ? 'Save changes' : 'Create task',
      values: existing || Object.assign({
        startDate: D.today(), dueDate: D.addDays(D.today(), 7),
        priority: 'Normal', status: 'Not Started', department: DB.settings().deptName
      }, presets || {}),
      fields: [
        { name: 'taskId', label: 'Task ID', type: 'text',
          readonly: !GOMS.Auth.isAdmin(), placeholder: existing ? '' : 'Generated automatically' },
        { name: 'title', label: 'Task title', type: 'text', required: true, full: true },
        { name: 'description', label: 'Description', type: 'textarea', full: true, rows: 3 },
        { name: 'assignedTo', label: 'Assigned to', type: 'text', required: true },
        { name: 'department', label: 'Department', type: 'select', required: true, options: DB.departments() },
        { name: 'priority', label: 'Priority', type: 'select', required: true, options: R.PRIORITIES },
        { name: 'status', label: 'Status', type: 'select', required: true, options: TASK_STATUSES },
        { name: 'startDate', label: 'Start date', type: 'date', required: true },
        { name: 'dueDate', label: 'Due date', type: 'date', required: true,
          validate: function (value, all) {
            if (value && all.startDate && value < all.startDate) return 'The due date must not precede the start date.';
            return null;
          } },
        { name: 'notes', label: 'Notes', type: 'textarea', full: true, rows: 2 }
      ],
      onSubmit: function (v) {
        return R.saveRecord('tasks', 'tasks', existing, {
          title: v.title, description: v.description, assignedTo: v.assignedTo,
          department: v.department, priority: v.priority, status: v.status,
          startDate: v.startDate, date: v.startDate, dueDate: v.dueDate, notes: v.notes,
          completedAt: v.status === 'Completed' ? ((existing && existing.completedAt) || D.now()) : null,
          taskId: (v.taskId && GOMS.Auth.isAdmin()) ? v.taskId : (existing && existing.taskId)
        }, {
          numberField: 'taskId', series: 'task', label: 'Task',
          describe: function (r) { return r.taskId + ' — ' + r.title; }
        });
      }
    });
  }

  GOMS.modules.tasks = {
    title: 'Tasks', icon: '✔️', perm: 'tasks:view',
    render: function (host) {
      var UI = GOMS.UI;
      var rows = U.sortBy(DB.all('tasks'), 'dueDate');
      var overdue = rows.filter(isOverdue);
      var openTasks = rows.filter(function (t) { return t.status === 'Not Started' || t.status === 'In Progress'; });

      host.appendChild(UI.pageHeader({
        title: 'Tasks',
        subtitle: 'Assignments with due dates. Overdue items are highlighted.',
        actions: [GOMS.Auth.can('tasks:create')
          ? UI.button('+ New task', function () { taskForm(null); }, 'btn-primary') : null]
      }));

      if (rows.length) {
        host.appendChild(U.el('div', { class: 'kpi-grid' }, [
          UI.kpi({ label: 'Total tasks', value: String(rows.length) }),
          UI.kpi({ label: 'Open', tone: 'info', value: String(openTasks.length) }),
          UI.kpi({ label: 'Overdue', tone: overdue.length ? 'danger' : 'ok', value: String(overdue.length) }),
          UI.kpi({ label: 'Completed', tone: 'ok',
            value: String(rows.filter(function (t) { return t.status === 'Completed'; }).length) })
        ]));
        if (overdue.length) {
          host.appendChild(U.el('p', { class: 'notice notice-danger',
            text: U.pluralise(overdue.length, 'task is', 'tasks are') + ' past the due date.' }));
        }
      }

      host.appendChild(UI.dataTable({
        id: 'tasks-table', module: 'tasks', title: 'tasks',
        rows: rows,
        searchFields: ['taskId', 'title', 'description', 'assignedTo', 'department', 'notes'],
        filters: [
          { key: 'status', label: 'Status', allLabel: 'All statuses', options: TASK_STATUSES },
          { key: 'priority', label: 'Priority', allLabel: 'All priorities', options: R.PRIORITIES },
          { key: 'department', label: 'Department', allLabel: 'All departments', options: DB.departments() },
          { key: '_overdue', label: 'Overdue', allLabel: 'All tasks',
            options: [{ value: 'yes', label: 'Overdue only' }, { value: 'no', label: 'Not overdue' }],
            match: function (t, v) { return v === 'yes' ? isOverdue(t) : !isOverdue(t); } }
        ],
        sort: { key: 'dueDate', dir: 'asc' },
        rowClass: function (t) { return isOverdue(t) ? 'row-overdue' : ''; },
        columns: [
          { key: 'taskId', label: 'Task ID', sortable: true, class: 'mono', width: '130px' },
          { key: 'title', label: 'Task', sortable: true },
          { key: 'assignedTo', label: 'Assigned to', sortable: true },
          { key: 'department', label: 'Department', sortable: true },
          { key: 'priority', label: 'Priority', sortable: true, width: '100px',
            node: function (t) { return UI.badge(t.priority); }, csv: function (t) { return t.priority; } },
          { key: 'startDate', label: 'Start', sortable: true, width: '100px',
            value: function (t) { return D.format(t.startDate); }, sortValue: function (t) { return t.startDate; } },
          { key: 'dueDate', label: 'Due', sortable: true, width: '130px',
            node: function (t) {
              return U.el('span', { class: isOverdue(t) ? 'neg' : '',
                text: D.format(t.dueDate) + (isOverdue(t) ? ' (overdue)' : '') });
            },
            sortValue: function (t) { return t.dueDate; },
            csv: function (t) { return t.dueDate; } },
          { key: 'status', label: 'Status', sortable: true, width: '115px',
            node: function (t) { return UI.badge(isOverdue(t) ? 'Overdue' : t.status); },
            csv: function (t) { return t.status; } },
          { key: '_actions', label: 'Actions' }
        ],
        rowActions: [
          { label: 'Edit', perm: 'tasks:edit', onClick: function (t) { taskForm(t); } },
          { label: 'Complete', perm: 'tasks:edit',
            when: function (t) { return t.status !== 'Completed' && t.status !== 'Cancelled'; },
            onClick: function (t) {
              t.status = 'Completed';
              t.completedAt = D.now();
              DB.put('tasks', t).then(function () {
                GOMS.Audit.log('task.complete', 'tasks', t.id, 'Completed task ' + t.taskId + ' — ' + t.title);
                GOMS.UI.success('Task marked as completed.');
                GOMS.App.refresh();
              });
            } },
          R.deleteAction('tasks', 'tasks', 'task', function (t) { return t.taskId + ' — ' + t.title; })
        ],
        onRowClick: function (t) {
          UI.detail({
            title: t.title, subtitle: t.taskId + ' · ' + t.status,
            actions: GOMS.Auth.can('tasks:edit') ? [UI.button('Edit', function () { taskForm(t); })] : [],
            sections: [{ items: [
              { label: 'Task ID', value: t.taskId },
              { label: 'Description', value: t.description, block: true },
              { label: 'Assigned to', value: t.assignedTo },
              { label: 'Department', value: t.department },
              { label: 'Priority', node: UI.badge(t.priority) },
              { label: 'Start date', value: D.format(t.startDate) },
              { label: 'Due date', value: D.format(t.dueDate) + (isOverdue(t) ? ' — overdue' : '') },
              { label: 'Status', node: UI.badge(isOverdue(t) ? 'Overdue' : t.status) },
              { label: 'Completed at', value: t.completedAt ? D.formatDateTime(t.completedAt) : null },
              { label: 'Notes', value: t.notes, block: true }
            ] }]
          });
        },
        exportName: 'tasks',
        empty: {
          icon: '✔️', title: 'No tasks recorded',
          message: 'Assign work with a due date so progress and overdue items are visible to everyone.',
          actionLabel: GOMS.Auth.can('tasks:create') ? '+ New task' : null,
          onAction: function () { taskForm(null); }
        }
      }));
    }
  };

  GOMS.Tasks = { form: taskForm, isOverdue: isOverdue };
  GOMS.Inventory = {
    quantity: itemQuantity, level: itemStockLevel, value: itemValue,
    valuation: inventoryValuation, form: itemForm, move: stockMoveForm
  };
  GOMS.Assets = { form: assetForm };
  GOMS.Meetings = { form: meetingForm, print: printMinutes, parseActionItems: parseActionItems };
})(window);
