/* ==========================================================================
 * demo.js — optional demonstration data.
 *
 * Everything generated here is fictional. Names, organisations, reference
 * numbers and amounts are invented for testing and training only; no real
 * person's or organisation's details are used.
 *
 * The generator is deterministic (fixed seed) so the same demonstration data
 * appears every time, which makes it useful for walking through the system.
 * ========================================================================== */
(function (global) {
  'use strict';

  var GOMS = global.GOMS;
  var U = GOMS.Utils, DB = GOMS.DB, M = U.Money, D = U.Dates;

  /* Deterministic pseudo-random number generator (mulberry32). */
  function rng(seed) {
    var a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  var rand = rng(20260101);
  function pick(list) { return list[Math.floor(rand() * list.length)]; }
  function between(min, max) { return Math.floor(rand() * (max - min + 1)) + min; }
  function amount(minMajor, maxMajor) { return between(minMajor, maxMajor) * 100 + (rand() < 0.4 ? between(0, 99) : 0); }
  function dateBack(maxDaysAgo, minDaysAgo) {
    return D.addDays(D.today(), -between(minDaysAgo || 0, maxDaysAgo));
  }

  var FIRST = ['Adaeze', 'Bilal', 'Chinedu', 'Damilola', 'Ekene', 'Fatima', 'Grace', 'Hadiza',
    'Ibrahim', 'Joy', 'Kelechi', 'Lawal', 'Maryam', 'Ngozi', 'Obinna', 'Priscilla',
    'Rashid', 'Sadiq', 'Temitope', 'Usman', 'Victoria', 'Yakubu', 'Zainab', 'Emeka'];
  var LAST = ['Abubakar', 'Balogun', 'Chukwu', 'Danjuma', 'Eze', 'Fadipe', 'Garba', 'Hassan',
    'Ibeh', 'Jibrin', 'Kalu', 'Lawal', 'Mohammed', 'Nwosu', 'Okafor', 'Peters',
    'Quadri', 'Rufai', 'Sanni', 'Tijani', 'Uche', 'Vwede', 'Waziri', 'Yusuf'];

  function personName() { return pick(FIRST) + ' ' + pick(LAST); }

  var VENDOR_NAMES = [
    'Meridian Office Supplies Ltd', 'Northgate Fuels and Energy', 'Clearwater Facilities Services',
    'Bluepoint Information Systems', 'Harmattan Print and Media', 'Sterling Motors and Haulage',
    'Greenfield Construction Works', 'Unity Furniture Manufacturers', 'Crestline Security Services',
    'Riverside Catering Company', 'Pinnacle Training Institute', 'Longview Telecommunications'
  ];

  var POSITIONS = ['Director', 'Deputy Director', 'Assistant Director', 'Principal Officer',
    'Senior Officer', 'Administrative Officer', 'Accountant', 'Internal Auditor',
    'Records Officer', 'Store Officer', 'Executive Assistant', 'Procurement Officer'];

  var EXPENSE_NOTES = {
    'Salaries and Allowances': ['Monthly staff salaries', 'Overtime allowances', 'Responsibility allowances'],
    'Office Supplies': ['Purchase of stationery and consumables', 'Printer toner and paper', 'Filing materials'],
    'Transport': ['Official transport hire', 'Vehicle running costs', 'Local duty transport'],
    'Utilities': ['Electricity charges', 'Water rates', 'Waste disposal charges'],
    'Maintenance and Repairs': ['Repair of office air conditioning', 'Generator servicing', 'Building maintenance'],
    'Fuel': ['Fuel for official vehicles', 'Generator diesel supply', 'Fuel for field operations'],
    'Communication': ['Internet subscription', 'Official telephone charges', 'Postal and courier charges'],
    'Travel and Subsistence': ['Duty tour to regional office', 'Subsistence allowance for field visit', 'Conference attendance'],
    'Equipment': ['Purchase of desktop computers', 'Office furniture procurement', 'Purchase of photocopier'],
    'Training and Development': ['Staff capacity building workshop', 'Professional certification fees', 'Induction training'],
    'Projects and Capital Works': ['Rehabilitation of registry block', 'Perimeter fencing works', 'Store extension works'],
    'Rent': ['Quarterly office rent', 'Warehouse rental charges'],
    'Professional Services': ['Legal advisory services', 'External audit fees', 'Consultancy services'],
    'Security Services': ['Monthly security guard services', 'Installation of access control'],
    'Welfare': ['Staff welfare provision', 'End of quarter refreshments'],
    'Other Expenditure': ['Sundry office expenses', 'Miscellaneous approved expenditure']
  };

  var INCOME_NOTES = {
    'Government Allocation': ['Quarterly capital allocation', 'Monthly recurrent allocation', 'Supplementary allocation'],
    'Internally Generated Revenue': ['Service charges collected', 'Administrative fees collected'],
    'Grants and Donations': ['Development partner grant', 'Capacity building grant'],
    'Receipts and Fees': ['Application processing fees', 'Certification fees', 'Tender document fees'],
    'Licences and Permits': ['Annual permit renewals', 'Operating licence fees'],
    'Refunds': ['Refund of unspent imprest', 'Refund from supplier'],
    'Other Income': ['Sale of obsolete items', 'Miscellaneous receipts']
  };

  var MEMO_SUBJECTS = [
    'Quarterly Budget Performance Review',
    'Request for Approval of Departmental Procurement Plan',
    'Reminder: Submission of Monthly Returns',
    'Staff Training Programme for the Coming Quarter',
    'Verification of Fixed Assets Register',
    'Guidelines on the Use of Official Vehicles',
    'Renewal of Service Contracts',
    'Update on the Registry Digitisation Exercise',
    'Circular on Office Opening Hours',
    'Nomination of Officers for the Audit Committee',
    'Report on the Condition of Office Equipment',
    'Request for Release of Funds for Utilities',
    'Handover Notes for Outgoing Officers',
    'Review of Internal Control Procedures',
    'Preparation for the Annual Stocktake'
  ];

  var ORGANISATIONS = ['Office of the Accountant General', 'Ministry of Finance', 'Bureau of Public Procurement',
    'Office of the Auditor General', 'Civil Service Commission', 'Department of Works',
    'National Planning Office', 'Board of Internal Revenue'];

  /**
   * Build the entire demonstration dataset. Returns a promise resolving to a
   * summary of what was created.
   */
  function load() {
    rand = rng(20260101);                       // reset so results are repeatable
    var settings = DB.settings();
    var numbering = settings.numbering || DB.defaultSettings().numbering;
    var pad = Number(numbering.pad) || 4;
    var year = String(new Date().getFullYear());
    var counters = {};

    function nextNo(series) {
      counters[series] = (counters[series] || 0) + 1;
      var prefix = numbering[series] || series.toUpperCase();
      return prefix + '-' + (numbering.includeYear !== false ? year + '-' : '') +
        String(counters[series]).padStart(pad, '0');
    }

    var now = D.now();
    function stamp(record) {
      record.createdAt = record.createdAt || now;
      record.updatedAt = now;
      return record;
    }

    var created = {};
    var chain = Promise.resolve();

    /* ---- categories ---- */
    chain = chain.then(function () { return GOMS.Settings.seedCategories(); });

    /* ---- accounts ---- */
    var accounts = [
      { name: 'Main Consolidated Account', type: 'Main Account', number: '0041 8827 3390',
        institution: 'National Treasury Bank', openingMajor: 480000 },
      { name: 'Operating Account', type: 'Operating Account', number: '0041 5522 1187',
        institution: 'National Treasury Bank', openingMajor: 125000 },
      { name: 'Capital Projects Account', type: 'Project Account', number: '0092 7741 6650',
        institution: 'Federal Development Bank', openingMajor: 260000 },
      { name: 'Petty Cash', type: 'Petty Cash', number: 'PC-001',
        institution: 'Office cash box', openingMajor: 2500 }
    ].map(function (a, i) {
      return stamp({
        id: 'demo_acc_' + i,
        accountCode: nextNo('account'),
        name: a.name, number: a.number, type: a.type, institution: a.institution,
        openingBalanceMinor: a.openingMajor * 100,
        currency: settings.currency, status: 'active',
        notes: 'Demonstration account.'
      });
    });
    chain = chain.then(function () { return DB.putMany('accounts', accounts); });
    created.accounts = accounts.length;

    /* ---- vendors ---- */
    var vendors = VENDOR_NAMES.map(function (name, i) {
      return stamp({
        id: 'demo_ven_' + i,
        vendorCode: nextNo('vendor'),
        name: name,
        contactPerson: personName(),
        phone: '020 7' + between(100, 999) + ' ' + between(1000, 9999),
        email: 'accounts@' + name.toLowerCase().replace(/[^a-z]+/g, '').slice(0, 14) + '.example',
        taxNumber: 'TIN-' + between(1000000, 9999999),
        address: between(1, 90) + ' ' + pick(['Marina', 'Independence', 'Constitution', 'Commerce', 'Unity']) +
          ' ' + pick(['Road', 'Avenue', 'Way', 'Crescent']),
        bankInfo: 'Account ' + between(10000000, 99999999) + ' · ' + pick(['National Treasury Bank', 'Federal Development Bank', 'Union Commercial Bank']),
        status: i > 9 ? 'inactive' : 'active',
        notes: 'Fictional demonstration vendor.'
      });
    });
    chain = chain.then(function () { return DB.putMany('vendors', vendors); });
    created.vendors = vendors.length;

    /* ---- staff ---- */
    var departments = DB.STANDARD_DEPARTMENTS;
    var staff = [];
    for (var s = 0; s < 14; s++) {
      staff.push(stamp({
        id: 'demo_stf_' + s,
        staffId: nextNo('staff'),
        fullName: personName(),
        position: POSITIONS[s % POSITIONS.length],
        department: departments[s % departments.length],
        phone: '070' + between(10000000, 99999999),
        email: 'officer' + (s + 1) + '@department.example',
        startDate: D.addDays(D.today(), -between(200, 4000)),
        status: s === 12 ? 'On Leave' : (s === 13 ? 'Retired' : 'Active'),
        notes: ''
      }));
    }
    chain = chain.then(function () { return DB.putMany('staff', staff); });
    created.staff = staff.length;

    /* ---- transactions across the last 12 months ---- */
    var expenseCats = Object.keys(EXPENSE_NOTES);
    var incomeCats = Object.keys(INCOME_NOTES);
    var transactions = [];
    var user = GOMS.Auth.currentUser();
    var enteredBy = (user && user.fullName) || 'System';

    for (var monthOffset = 11; monthOffset >= 0; monthOffset--) {
      var monthStart = D.startOfMonth(D.addMonths(D.today(), -monthOffset));
      var monthEnd = D.endOfMonth(monthStart);
      var lastDay = Number(monthEnd.slice(8, 10));

      // Monthly allocation into the main account
      transactions.push(stamp({
        id: U.uid('demo_txn'), txnNumber: nextNo('income'), type: 'income',
        date: monthStart.slice(0, 8) + String(between(2, 6)).padStart(2, '0'),
        accountId: accounts[0].id, amountMinor: amount(180000, 260000),
        description: 'Monthly recurrent allocation', category: 'Government Allocation',
        source: 'Office of the Accountant General', paymentMethod: 'Bank Transfer',
        reference: 'ALLOC/' + monthStart.slice(0, 7), receiptNumber: '',
        department: 'Finance and Accounts', notes: '', status: 'posted', enteredBy: enteredBy
      }));

      // A couple of other income entries
      for (var ii = 0; ii < between(1, 3); ii++) {
        var icat = pick(incomeCats.filter(function (c) { return c !== 'Government Allocation'; }));
        transactions.push(stamp({
          id: U.uid('demo_txn'), txnNumber: nextNo('income'), type: 'income',
          date: monthStart.slice(0, 8) + String(between(1, lastDay)).padStart(2, '0'),
          accountId: pick(accounts).id, amountMinor: amount(1200, 28000),
          description: pick(INCOME_NOTES[icat]), category: icat,
          source: pick(ORGANISATIONS), paymentMethod: pick(['Bank Transfer', 'Cheque', 'Cash']),
          reference: 'REV/' + between(1000, 9999), receiptNumber: '',
          department: 'Finance and Accounts', notes: '', status: 'posted', enteredBy: enteredBy
        }));
      }

      // Salaries every month
      transactions.push(stamp({
        id: U.uid('demo_txn'), txnNumber: nextNo('expense'), type: 'expense',
        date: monthStart.slice(0, 8) + String(Math.min(lastDay, 26)).padStart(2, '0'),
        accountId: accounts[0].id, amountMinor: amount(96000, 104000),
        description: 'Monthly staff salaries', category: 'Salaries and Allowances',
        payeeName: 'Payroll — staff of the department', vendorId: null,
        paymentMethod: 'Bank Transfer', invoiceNumber: '', reference: 'PAYROLL/' + monthStart.slice(0, 7),
        department: 'Human Resources', project: '', approvedBy: personName(),
        notes: '', status: 'posted', enteredBy: enteredBy
      }));

      // Assorted expenditure
      for (var ei = 0; ei < between(6, 11); ei++) {
        var ecat = pick(expenseCats.filter(function (c) { return c !== 'Salaries and Allowances'; }));
        var vendor = pick(vendors);
        transactions.push(stamp({
          id: U.uid('demo_txn'), txnNumber: nextNo('expense'), type: 'expense',
          date: monthStart.slice(0, 8) + String(between(1, lastDay)).padStart(2, '0'),
          accountId: pick([accounts[0], accounts[1], accounts[1], accounts[2], accounts[3]]).id,
          amountMinor: ecat === 'Projects and Capital Works' ? amount(15000, 60000) : amount(180, 9500),
          description: pick(EXPENSE_NOTES[ecat]), category: ecat,
          payeeName: vendor.name, vendorId: vendor.id,
          paymentMethod: pick(['Bank Transfer', 'Cheque', 'Cash', 'Card']),
          invoiceNumber: 'INV-' + between(10000, 99999),
          reference: 'PV/' + between(1000, 9999),
          department: pick(departments), project: ecat === 'Projects and Capital Works' ? 'Registry Modernisation' : '',
          approvedBy: personName(), notes: '', status: 'posted', enteredBy: enteredBy
        }));
      }
    }

    // One voided entry to demonstrate the correction workflow
    var voided = transactions[transactions.length - 4];
    voided.status = 'void';
    voided.voidReason = 'Duplicate entry — corrected on a later voucher';
    voided.voidedAt = now;
    voided.voidedBy = enteredBy;

    chain = chain.then(function () { return DB.putMany('transactions', transactions); });
    created.transactions = transactions.length;

    /* ---- budgets ---- */
    var fy = DB.financialYear();
    var budgetLines = [
      ['Salaries and Allowances', 'All departments', 1250000],
      ['Office Supplies', 'Administration', 42000],
      ['Transport', 'Administration', 36000],
      ['Utilities', 'Administration', 58000],
      ['Fuel', 'Works and Services', 44000],
      ['Maintenance and Repairs', 'Works and Services', 65000],
      ['Communication', 'Information Technology', 28000],
      ['Travel and Subsistence', 'All departments', 52000],
      ['Equipment', 'Information Technology', 90000],
      ['Training and Development', 'Human Resources', 34000],
      ['Projects and Capital Works', 'Works and Services', 420000],
      ['Professional Services', 'Legal Services', 40000]
    ];
    var budgets = budgetLines.map(function (line, i) {
      return stamp({
        id: 'demo_bud_' + i,
        financialYear: fy.label, department: line[1], category: line[0],
        allocatedMinor: line[2] * 100,
        periodStart: fy.start, periodEnd: fy.end,
        status: 'Active', notes: ''
      });
    });
    chain = chain.then(function () { return DB.putMany('budgets', budgets); });
    created.budgets = budgets.length;

    /* ---- payment requests ---- */
    var paymentStates = ['Draft', 'Submitted', 'Under Review', 'Approved', 'Approved', 'Paid', 'Paid', 'Rejected', 'Cancelled'];
    var payments = paymentStates.map(function (status, i) {
      var vendor = pick(vendors);
      var cat = pick(expenseCats);
      var date = dateBack(60, 2);
      var record = stamp({
        id: 'demo_pay_' + i,
        paymentNumber: nextNo('payment'),
        date: date,
        department: pick(departments),
        vendorId: vendor.id, payeeName: vendor.name,
        amountMinor: amount(800, 42000),
        accountId: pick(accounts).id,
        budgetCategory: cat,
        description: pick(EXPENSE_NOTES[cat]),
        requestedBy: personName(),
        reviewedBy: ['Draft', 'Submitted'].indexOf(status) === -1 ? personName() : '',
        approvedBy: ['Approved', 'Paid'].indexOf(status) !== -1 ? personName() : '',
        referenceNumber: status === 'Paid' ? 'CHQ-' + between(100000, 999999) : '',
        status: status,
        paymentDate: status === 'Paid' ? D.addDays(date, between(1, 10)) : null,
        expenseTxnId: null,
        notes: '', attachment: null,
        history: [{ at: now, by: enteredBy, role: 'admin', from: '—', to: status,
          comment: 'Demonstration record created at status ' + status }]
      });
      return record;
    });

    // Post the two "Paid" requests properly, so the ledger and the payment agree.
    var paidExpenses = [];
    payments.filter(function (p) { return p.status === 'Paid'; }).forEach(function (p, i) {
      var txn = stamp({
        id: 'demo_paytxn_' + i, txnNumber: nextNo('expense'), type: 'expense',
        date: p.paymentDate, accountId: p.accountId, amountMinor: p.amountMinor,
        description: p.description, category: p.budgetCategory,
        payeeName: p.payeeName, vendorId: p.vendorId, paymentMethod: 'Bank Transfer',
        invoiceNumber: '', reference: p.paymentNumber, department: p.department,
        project: '', approvedBy: p.approvedBy, notes: 'Posted from payment request ' + p.paymentNumber,
        status: 'posted', enteredBy: enteredBy, paymentId: p.id
      });
      p.expenseTxnId = txn.id;
      paidExpenses.push(txn);
    });

    chain = chain.then(function () { return DB.putMany('payments', payments); })
      .then(function () { return paidExpenses.length ? DB.putMany('transactions', paidExpenses) : null; });
    created.payments = payments.length;

    /* ---- receipts (linked to income entries) ---- */
    var incomeForReceipts = transactions.filter(function (t) {
      return t.type === 'income' && t.status === 'posted' && t.category !== 'Government Allocation';
    }).slice(0, 8);
    var receipts = incomeForReceipts.map(function (t, i) {
      var receiptNumber = nextNo('receipt');
      t.receiptNumber = receiptNumber;
      return stamp({
        id: 'demo_rcp_' + i,
        receiptNumber: receiptNumber,
        date: t.date, receivedFrom: t.source, amountMinor: t.amountMinor,
        paymentMethod: t.paymentMethod, accountId: t.accountId,
        description: t.description, receivedBy: personName(),
        notes: '', transactionId: t.id
      });
    });
    receipts.forEach(function (r, i) { incomeForReceipts[i].receiptId = r.id; });
    chain = chain.then(function () { return DB.putMany('receipts', receipts); })
      .then(function () { return DB.putMany('transactions', incomeForReceipts); });
    created.receipts = receipts.length;

    /* ---- memos ---- */
    var memoStatuses = ['Draft', 'Submitted', 'Reviewed', 'Approved', 'Approved', 'Completed', 'Archived'];
    var memos = MEMO_SUBJECTS.map(function (subject, i) {
      var from = personName(), to = personName();
      var status = memoStatuses[i % memoStatuses.length];
      return stamp({
        id: 'demo_mem_' + i,
        memoNumber: nextNo('memo'),
        date: dateBack(300, 1),
        from: from, to: to,
        cc: i % 3 === 0 ? personName() : '',
        referenceNumber: 'REF/' + between(100, 999) + '/' + year,
        department: departments[i % departments.length],
        priority: pick(['Routine', 'Normal', 'Normal', 'Urgent', 'Very Urgent']),
        subject: subject,
        body: 'It is respectfully brought to your attention that the matter referenced above requires ' +
          'the consideration of this office.\n\n' +
          '2.  The relevant particulars have been examined by the responsible unit and the supporting ' +
          'documents are attached for ease of reference.\n\n' +
          '3.  In view of the foregoing, your approval and further directives are hereby solicited.\n\n' +
          'Thank you.',
        preparedBy: from,
        reviewedBy: ['Reviewed', 'Approved', 'Completed', 'Archived'].indexOf(status) !== -1 ? personName() : '',
        approvedBy: ['Approved', 'Completed', 'Archived'].indexOf(status) !== -1 ? personName() : '',
        status: status,
        notes: '',
        attachments: [],
        createdBy: enteredBy,
        history: [{ at: now, by: enteredBy, role: 'admin', from: '—', to: status, comment: 'Demonstration memo' }]
      });
    });
    chain = chain.then(function () { return DB.putMany('memos', memos); });
    created.memos = memos.length;

    /* ---- correspondence ---- */
    var incoming = [];
    for (var inx = 0; inx < 14; inx++) {
      incoming.push(stamp({
        id: 'demo_in_' + inx,
        regNumber: nextNo('incoming'),
        dateReceived: dateBack(180, 0),
        date: null,
        sender: pick(ORGANISATIONS),
        docType: pick(['Letter', 'Memo', 'Circular', 'Invoice', 'Report', 'Application', 'Query']),
        subject: pick([
          'Request for Submission of Quarterly Returns',
          'Notification of Scheduled Audit Visit',
          'Invitation to Inter-Departmental Meeting',
          'Circular on Revised Procurement Thresholds',
          'Query on Outstanding Retirement of Imprest',
          'Application for Vendor Registration',
          'Report of the Verification Exercise',
          'Request for Release of Withheld Funds'
        ]),
        referenceNumber: 'EXT/' + between(1000, 9999) + '/' + year,
        department: pick(departments),
        officer: personName(),
        priority: pick(['Routine', 'Normal', 'Normal', 'Urgent']),
        status: pick(['Received', 'Under Review', 'Assigned', 'Actioned', 'Closed']),
        notes: '', attachment: null
      }));
      incoming[incoming.length - 1].date = incoming[incoming.length - 1].dateReceived;
    }
    chain = chain.then(function () { return DB.putMany('incoming', incoming); });
    created.incoming = incoming.length;

    var outgoing = [];
    for (var ox = 0; ox < 12; ox++) {
      outgoing.push(stamp({
        id: 'demo_out_' + ox,
        dispatchNumber: nextNo('outgoing'),
        date: dateBack(180, 0),
        recipient: personName(),
        organisation: pick(ORGANISATIONS),
        subject: pick([
          'Submission of Quarterly Financial Returns',
          'Response to Audit Observations',
          'Nomination of Departmental Representatives',
          'Request for Budgetary Release',
          'Transmission of Approved Procurement Plan',
          'Acknowledgement of Circular on Staff Welfare',
          'Forwarding of Verification Report'
        ]),
        reference: 'OUT/' + between(100, 999) + '/' + year,
        department: pick(departments),
        preparedBy: personName(),
        approvedBy: personName(),
        deliveryMethod: pick(['Hand Delivery', 'Courier', 'Registered Post', 'Email', 'Internal Dispatch']),
        status: pick(['Draft', 'Approved', 'Dispatched', 'Dispatched', 'Delivered']),
        notes: '', attachment: null
      }));
    }
    chain = chain.then(function () { return DB.putMany('outgoing', outgoing); });
    created.outgoing = outgoing.length;

    /* ---- archive records ---- */
    var recordTitles = [
      'Approved Annual Budget Estimates', 'Register of Contracts Awarded', 'Personnel Files Index',
      'Minutes of Management Meetings', 'Procurement Plan and Approvals', 'Audit Query Correspondence File',
      'Fixed Asset Verification Report', 'Store Ledger and Issue Vouchers', 'Legal Opinions File',
      'Policy Circulars Received', 'Bank Reconciliation Statements', 'Staff Nominal Roll'
    ];
    var archiveRecords = recordTitles.map(function (title, i) {
      return stamp({
        id: 'demo_rec_' + i,
        recordNumber: nextNo('record'),
        title: title,
        category: pick(['Administrative', 'Financial', 'Legal', 'Personnel', 'Procurement', 'Minutes', 'Policy']),
        department: departments[i % departments.length],
        date: dateBack(900, 30),
        classification: pick(['Public', 'Internal', 'Internal', 'Confidential', 'Restricted']),
        retentionPeriod: pick(['3 years', '5 years', '7 years', '10 years', 'Permanent']),
        location: 'Registry · Cabinet ' + between(1, 8) + ' · Shelf ' + pick(['A', 'B', 'C', 'D']),
        status: i > 9 ? 'Archived' : 'Active',
        description: 'Demonstration archive entry for ' + title.toLowerCase() + '.',
        attachment: null,
        createdBy: enteredBy
      });
    });
    chain = chain.then(function () { return DB.putMany('records', archiveRecords); });
    created.records = archiveRecords.length;

    /* ---- assets ---- */
    var assetSpecs = [
      ['Toyota Hilux Double Cabin', 'Vehicle', 3200000], ['Executive Office Desk', 'Furniture', 68000],
      ['Dell OptiPlex Desktop Computer', 'IT Equipment', 92000], ['HP LaserJet Photocopier', 'Office Equipment', 145000],
      ['30 kVA Standby Generator', 'Generator', 1850000], ['Conference Table (12 seats)', 'Furniture', 210000],
      ['Air Conditioning Unit (2 HP)', 'Office Equipment', 78000], ['Network Switch and Rack', 'IT Equipment', 125000],
      ['Two-way Radio Set', 'Communication Equipment', 42000], ['Registry Filing Cabinets (set of 6)', 'Furniture', 96000],
      ['Projector and Screen', 'IT Equipment', 55000], ['Water Treatment Plant', 'Machinery', 620000]
    ];
    var assets = assetSpecs.map(function (spec, i) {
      var cost = spec[2] * 100;
      var age = between(1, 8);
      return stamp({
        id: 'demo_ast_' + i,
        assetId: nextNo('asset'),
        name: spec[0], category: spec[1],
        serialNumber: 'SN' + between(100000, 999999),
        purchaseDate: D.addDays(D.today(), -age * 365 - between(0, 300)),
        date: null,
        purchaseCostMinor: cost,
        currentValueMinor: Math.max(Math.round(cost * 0.1), Math.round(cost * (1 - age * 0.12))),
        location: pick(['Main Office Block', 'Registry', 'Store', 'Annex Building', 'Field Office']),
        assignedStaffId: i < 8 ? staff[i].id : null,
        condition: pick(['New', 'Good', 'Good', 'Fair', 'Poor']),
        status: i === 10 ? 'Under Maintenance' : (i === 11 ? 'Disposed' : 'Active'),
        warrantyExpiry: i < 4 ? D.addDays(D.today(), between(-200, 400)) : '',
        notes: ''
      });
    });
    assets.forEach(function (a) { a.date = a.purchaseDate; });
    chain = chain.then(function () { return DB.putMany('assets', assets); });
    created.assets = assets.length;

    /* ---- inventory and stock movements ---- */
    var itemSpecs = [
      ['A4 Paper', 'Stationery', 'Ream', 2800, 20], ['Ballpoint Pens (box)', 'Stationery', 'Box', 950, 10],
      ['Box Files', 'Stationery', 'Piece', 620, 25], ['Printer Toner (black)', 'IT Consumables', 'Piece', 12500, 4],
      ['Cleaning Detergent', 'Cleaning Supplies', 'Litre', 480, 15], ['Hand Towels', 'Cleaning Supplies', 'Pack', 350, 20],
      ['Diesel Fuel', 'Fuel', 'Litre', 165, 200], ['Engine Oil', 'Spare Parts', 'Litre', 890, 10],
      ['Staff Uniforms', 'Uniforms', 'Set', 7500, 5], ['First Aid Kits', 'Medical Supplies', 'Piece', 4200, 3],
      ['USB Flash Drives (32 GB)', 'IT Consumables', 'Piece', 1800, 6], ['Envelopes (large)', 'Stationery', 'Pack', 700, 12]
    ];
    var items = [], moves = [];
    itemSpecs.forEach(function (spec, i) {
      var item = stamp({
        id: 'demo_itm_' + i,
        itemCode: nextNo('item'),
        name: spec[0], category: spec[1], unit: spec[2],
        unitCostMinor: spec[3], minimumStock: spec[4],
        supplierVendorId: vendors[i % vendors.length].id,
        location: pick(['Main Store', 'Registry Store', 'Annex Store']),
        status: 'Active', notes: ''
      });
      items.push(item);

      var opening = between(spec[4], spec[4] * 5);
      moves.push(stamp({
        id: 'demo_stk_o' + i, itemId: item.id, type: 'Received', quantity: opening,
        date: dateBack(300, 200), reference: 'Opening balance', issuedTo: '',
        by: enteredBy, notes: 'Opening stock'
      }));

      var held = opening;
      for (var mv = 0; mv < between(2, 6); mv++) {
        if (rand() < 0.45) {
          var received = between(5, 40);
          held += received;
          moves.push(stamp({
            id: U.uid('demo_stk'), itemId: item.id, type: 'Received', quantity: received,
            date: dateBack(190, 0), reference: 'DN-' + between(1000, 9999), issuedTo: '',
            by: enteredBy, notes: ''
          }));
        } else {
          // never drain an item completely: the two deliberately low items below
          // are what demonstrate the low-stock alert
          var issued = Math.min(Math.floor(held * 0.6), between(1, 25));
          if (issued <= 0) continue;
          held -= issued;
          moves.push(stamp({
            id: U.uid('demo_stk'), itemId: item.id, type: 'Issued', quantity: -issued,
            date: dateBack(190, 0), reference: 'REQ-' + between(100, 999),
            issuedTo: pick(departments), by: enteredBy, notes: ''
          }));
        }
      }
      // Leave two items low on stock so the alert can be demonstrated
      if (i === 3 || i === 9) {
        var reduceTo = Math.max(0, spec[4] - between(1, 2));
        var delta = reduceTo - held;
        if (delta < 0) {
          moves.push(stamp({
            id: U.uid('demo_stk'), itemId: item.id, type: 'Issued', quantity: delta,
            date: dateBack(20, 0), reference: 'REQ-' + between(100, 999),
            issuedTo: 'Administration', by: enteredBy, notes: 'Bulk issue'
          }));
        }
      }
    });
    chain = chain.then(function () { return DB.putMany('inventory', items); })
      .then(function () { return DB.putMany('stockMoves', moves); });
    created.inventory = items.length;

    /* ---- meetings ---- */
    var meetingTitles = ['Monthly Management Meeting', 'Budget Performance Review', 'Procurement Committee Sitting',
      'Departmental Heads Briefing', 'Audit Committee Meeting', 'Staff Welfare Committee'];
    var meetings = meetingTitles.map(function (title, i) {
      var held = i < 4;
      return stamp({
        id: 'demo_mtg_' + i,
        meetingNumber: nextNo('meeting'),
        title: title,
        date: held ? dateBack(120, 5) : D.addDays(D.today(), between(3, 30)),
        time: pick(['09:00', '10:00', '11:30', '14:00']),
        location: pick(['Conference Room', 'Directors Boardroom', 'Annex Hall']),
        chairperson: personName(),
        participants: [personName(), personName(), personName(), personName()].join('\n'),
        agenda: '1.0  Opening and adoption of the agenda\n2.0  Confirmation of previous minutes\n' +
          '3.0  Matters arising\n4.0  ' + title + '\n5.0  Any other business\n6.0  Adjournment',
        minutes: held ? 'The Chairperson called the meeting to order and welcomed all present. The minutes of ' +
          'the previous meeting were confirmed as a true record.\n\nThe substantive item was considered at ' +
          'length and the observations of the departments were noted.\n\nThe meeting was adjourned.' : '',
        decisions: held ? '1.  The report was adopted subject to the observations noted.\n' +
          '2.  Departments are to submit outstanding returns within fourteen days.' : '',
        actionItems: held
          ? 'Submit outstanding quarterly returns | ' + personName() + ' | ' + D.addDays(D.today(), between(-10, 20)) +
            '\nCirculate the approved procurement plan | ' + personName() + ' | ' + D.addDays(D.today(), between(5, 30))
          : '',
        status: held ? 'Held' : 'Scheduled'
      });
    });
    chain = chain.then(function () { return DB.putMany('meetings', meetings); });
    created.meetings = meetings.length;

    /* ---- tasks ---- */
    var taskTitles = [
      'Prepare monthly financial returns', 'Verify the fixed asset register', 'Renew the office internet subscription',
      'Reconcile the operating account', 'Collate departmental training needs', 'Update the staff nominal roll',
      'Process outstanding payment vouchers', 'Archive the previous financial year files',
      'Service the standby generator', 'Prepare the procurement plan', 'Review the store ledger',
      'Draft the quarterly performance report', 'Follow up on outstanding audit queries', 'Conduct the annual stocktake'
    ];
    var tasks = taskTitles.map(function (title, i) {
      var status = i < 4 ? 'Completed' : (i < 8 ? 'In Progress' : (i === 13 ? 'Cancelled' : 'Not Started'));
      var due = i % 4 === 0 ? D.addDays(D.today(), -between(1, 25)) : D.addDays(D.today(), between(1, 40));
      return stamp({
        id: 'demo_tsk_' + i,
        taskId: nextNo('task'),
        title: title,
        description: 'Demonstration task: ' + title.toLowerCase() + '.',
        assignedTo: staff[i % staff.length].fullName,
        department: departments[i % departments.length],
        priority: pick(['Routine', 'Normal', 'Normal', 'Urgent']),
        startDate: D.addDays(D.today(), -between(3, 40)),
        date: null,
        dueDate: due,
        status: status,
        completedAt: status === 'Completed' ? now : null,
        notes: ''
      });
    });
    tasks.forEach(function (t) { t.date = t.startDate; });
    chain = chain.then(function () { return DB.putMany('tasks', tasks); });
    created.tasks = tasks.length;

    /* ---- additional user accounts ---- */
    chain = chain.then(function () {
      var demoUsers = [
        { username: 'finance', fullName: 'Demo Finance Officer', role: 'finance', department: 'Finance and Accounts' },
        { username: 'records', fullName: 'Demo Records Officer', role: 'records', department: 'Administration' },
        { username: 'manager', fullName: 'Demo Manager', role: 'manager', department: 'Office of the Head' }
      ].filter(function (u) {
        return !DB.find('users', function (x) { return x.username === u.username; });
      });

      return demoUsers.reduce(function (p, u) {
        return p.then(function () {
          return GOMS.Auth.createUser({
            username: u.username, fullName: u.fullName, role: u.role,
            department: u.department, position: 'Demonstration account',
            password: 'demo1234', status: 'active'
          });
        });
      }, Promise.resolve()).then(function () { created.users = demoUsers.length; });
    });

    /* ---- finish ---- */
    return chain.then(function () {
      return DB.saveSettings({ demoLoaded: true });
    }).then(function () {
      GOMS.Audit.log('demo.load', 'settings', '',
        'Loaded demonstration data: ' + Object.keys(created).map(function (k) {
          return created[k] + ' ' + k;
        }).join(', '));
      return created;
    });
  }

  function confirmAndLoad() {
    var UI = GOMS.UI;
    var hasData = DB.all('transactions').length || DB.all('memos').length || DB.all('accounts').length;

    return UI.confirm({
      title: 'Load demonstration data?',
      message: 'This creates a complete set of fictional records — accounts with balances, twelve months of ' +
        'transactions, budgets, payments, memos, correspondence, staff, assets, inventory, meetings and tasks.',
      detail: 'Three extra demonstration sign-in accounts are created (finance, records, manager), all with the ' +
        'password demo1234. Change or remove them before real use.',
      warning: hasData
        ? 'This system already contains records. Demonstration data will be ADDED alongside them.'
        : null,
      confirmLabel: 'Load demonstration data',
      danger: false
    }).then(function (ok) {
      if (!ok) return null;
      UI.toast('Generating demonstration data…', 'info', 'Please wait');
      return load().then(function (created) {
        UI.success('Demonstration data loaded: ' + created.transactions + ' transactions, ' +
          created.memos + ' memos, ' + created.staff + ' staff records and more.', 'Ready');
        if (GOMS.App && GOMS.App.isSignedIn && GOMS.App.isSignedIn()) GOMS.App.go('dashboard');
        return created;
      }).catch(function (err) {
        U.logError('demo.load', err);
        UI.error('The demonstration data could not be created: ' + err.message);
        throw err;
      });
    });
  }

  GOMS.Demo = { load: load, confirmAndLoad: confirmAndLoad };
})(window);
