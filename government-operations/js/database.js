/* ==========================================================================
 * database.js — persistence layer.
 *
 * ARCHITECTURE
 * ------------
 * Primary store  : IndexedDB (one object store per collection, keyPath "id").
 * Fallback store : localStorage (one JSON array per collection). Used when
 *                  IndexedDB is unavailable — most importantly when index.html
 *                  is opened directly from disk (file://) in Chromium-based
 *                  browsers, which deny IndexedDB to opaque origins.
 * Working set    : the whole database is loaded into an in-memory cache at
 *                  boot. Reads are therefore synchronous (which keeps every
 *                  render path simple and consistent) and writes are
 *                  write-through: the cache is updated, then the record is
 *                  persisted asynchronously.
 *
 * All records carry: id, createdAt, updatedAt. Financial records additionally
 * carry a human-readable document number which is unique per collection.
 * ========================================================================== */
(function (global) {
  'use strict';

  var GOMS = global.GOMS = global.GOMS || {};
  var U = GOMS.Utils;

  var DB_NAME = 'goms_db';
  var DB_VERSION = 1;
  var LS_PREFIX = 'goms.v1.';

  /** Every collection in the system. Order matters for backup readability. */
  var STORES = [
    'settings', 'users', 'accounts', 'categories', 'transactions', 'budgets',
    'payments', 'receipts', 'reconciliations', 'memos', 'documents',
    'incoming', 'outgoing', 'records', 'staff', 'vendors', 'assets',
    'inventory', 'stockMoves', 'meetings', 'tasks', 'audit', 'counters', 'meta'
  ];

  var DB = {
    STORES: STORES,
    mode: 'pending',        // 'indexeddb' | 'localstorage' | 'memory'
    ready: false,
    cache: {},              // store -> array of records
    index: {},              // store -> Map(id -> record)
    _idb: null,
    _lsTimers: {}
  };

  /* ------------------------------------------------------------- OPENING -- */

  function emptyCache() {
    STORES.forEach(function (s) { DB.cache[s] = []; DB.index[s] = new Map(); });
  }

  function reindex(store) {
    var map = new Map();
    DB.cache[store].forEach(function (r) { map.set(r.id, r); });
    DB.index[store] = map;
  }

  function openIndexedDB() {
    return new Promise(function (resolve, reject) {
      if (!global.indexedDB) return reject(new Error('IndexedDB is not available.'));
      var req;
      try { req = global.indexedDB.open(DB_NAME, DB_VERSION); }
      catch (err) { return reject(err); }

      var settled = false;
      var guard = setTimeout(function () {
        if (!settled) { settled = true; reject(new Error('IndexedDB did not respond in time.')); }
      }, 6000);

      req.onupgradeneeded = function (ev) {
        var db = ev.target.result;
        STORES.forEach(function (s) {
          if (!db.objectStoreNames.contains(s)) db.createObjectStore(s, { keyPath: 'id' });
        });
      };
      req.onsuccess = function () {
        if (settled) { try { req.result.close(); } catch (e) {} return; }
        settled = true; clearTimeout(guard);
        resolve(req.result);
      };
      req.onerror = function () {
        if (settled) return;
        settled = true; clearTimeout(guard);
        reject(req.error || new Error('IndexedDB could not be opened.'));
      };
      req.onblocked = function () {
        if (settled) return;
        settled = true; clearTimeout(guard);
        reject(new Error('IndexedDB is blocked by another open tab.'));
      };
    });
  }

  function idbReadAll(db, store) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(store, 'readonly');
      var req = tx.objectStore(store).getAll();
      req.onsuccess = function () { resolve(req.result || []); };
      req.onerror = function () { reject(req.error); };
    });
  }

  function lsAvailable() {
    try {
      var k = '__goms_probe__';
      global.localStorage.setItem(k, '1');
      global.localStorage.removeItem(k);
      return true;
    } catch (e) { return false; }
  }

  /**
   * Open the database, choosing the best available backend, and load the
   * working set into memory. Never rejects — falls back to in-memory storage
   * so the application always starts (with a clear warning).
   */
  DB.open = function (onStatus) {
    emptyCache();
    var say = onStatus || function () {};

    return openIndexedDB().then(function (db) {
      DB._idb = db;
      DB.mode = 'indexeddb';
      say('Loading records from IndexedDB…');
      return Promise.all(STORES.map(function (s) {
        return idbReadAll(db, s).then(function (rows) { DB.cache[s] = rows || []; });
      }));
    }).catch(function (err) {
      U.logError('db.indexeddb', err);
      if (lsAvailable()) {
        DB.mode = 'localstorage';
        say('IndexedDB unavailable — using local storage…');
        STORES.forEach(function (s) {
          try {
            var raw = global.localStorage.getItem(LS_PREFIX + s);
            DB.cache[s] = raw ? JSON.parse(raw) : [];
            if (!Array.isArray(DB.cache[s])) DB.cache[s] = [];
          } catch (e) {
            U.logError('db.ls.read:' + s, e);
            DB.cache[s] = [];
          }
        });
      } else {
        DB.mode = 'memory';
        say('No persistent storage available — data will not survive a refresh.');
      }
    }).then(function () {
      STORES.forEach(reindex);
      DB.ready = true;
      return DB.mode;
    });
  };

  DB.storageLabel = function () {
    return { indexeddb: 'IndexedDB', localstorage: 'Local Storage (fallback)', memory: 'In-memory only' }[DB.mode] || 'Unknown';
  };

  /* --------------------------------------------------------- PERSISTENCE -- */

  function persistIDB(store, record, remove) {
    if (!DB._idb) return Promise.resolve();
    return new Promise(function (resolve, reject) {
      var tx = DB._idb.transaction(store, 'readwrite');
      var os = tx.objectStore(store);
      if (remove) os.delete(record); else os.put(record);
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error); };
      tx.onabort = function () { reject(tx.error || new Error('Transaction aborted')); };
    });
  }

  /** localStorage writes the whole collection; debounced to limit churn. */
  function persistLS(store) {
    if (DB._lsTimers[store]) clearTimeout(DB._lsTimers[store]);
    return new Promise(function (resolve, reject) {
      DB._lsTimers[store] = setTimeout(function () {
        try {
          global.localStorage.setItem(LS_PREFIX + store, JSON.stringify(DB.cache[store]));
          resolve();
        } catch (err) {
          U.logError('db.ls.write:' + store, err);
          reject(new Error('Local storage is full. Export a backup and remove large attachments.'));
        }
      }, 60);
    });
  }

  function persist(store, record, remove) {
    if (DB.mode === 'indexeddb') return persistIDB(store, remove ? record : record, remove);
    if (DB.mode === 'localstorage') return persistLS(store);
    return Promise.resolve();
  }

  function persistWholeStore(store) {
    if (DB.mode === 'indexeddb') {
      if (!DB._idb) return Promise.resolve();
      return new Promise(function (resolve, reject) {
        var tx = DB._idb.transaction(store, 'readwrite');
        var os = tx.objectStore(store);
        os.clear();
        DB.cache[store].forEach(function (r) { os.put(r); });
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { reject(tx.error); };
      });
    }
    if (DB.mode === 'localstorage') return persistLS(store);
    return Promise.resolve();
  }

  /* ---------------------------------------------------------------- CRUD -- */

  function assertStore(store) {
    if (STORES.indexOf(store) === -1) throw new Error('Unknown collection: ' + store);
  }

  /** All records in a collection (live array copy — safe to sort/filter). */
  DB.all = function (store) {
    assertStore(store);
    return DB.cache[store].slice();
  };

  DB.count = function (store, predicate) {
    assertStore(store);
    return predicate ? DB.cache[store].filter(predicate).length : DB.cache[store].length;
  };

  DB.get = function (store, id) {
    assertStore(store);
    return DB.index[store].get(id) || null;
  };

  DB.find = function (store, predicate) {
    assertStore(store);
    return DB.cache[store].find(predicate) || null;
  };

  DB.filter = function (store, predicate) {
    assertStore(store);
    return DB.cache[store].filter(predicate);
  };

  /**
   * Insert or update a record. Returns a promise resolving to the stored
   * record. The cache is updated synchronously so callers can re-render
   * immediately; persistence errors surface through the returned promise.
   */
  DB.put = function (store, record) {
    assertStore(store);
    if (!record || typeof record !== 'object') return Promise.reject(new Error('Invalid record.'));
    var now = U.Dates.now();
    if (!record.id) record.id = U.uid(store.slice(0, 3));
    if (!record.createdAt) record.createdAt = now;
    record.updatedAt = now;

    var existing = DB.index[store].get(record.id);
    if (existing) {
      var i = DB.cache[store].indexOf(existing);
      DB.cache[store][i === -1 ? DB.cache[store].length : i] = record;
    } else {
      DB.cache[store].push(record);
    }
    DB.index[store].set(record.id, record);

    return persist(store, record, false).then(function () { return record; });
  };

  DB.putMany = function (store, records) {
    assertStore(store);
    records.forEach(function (r) {
      var now = U.Dates.now();
      if (!r.id) r.id = U.uid(store.slice(0, 3));
      if (!r.createdAt) r.createdAt = now;
      r.updatedAt = r.updatedAt || now;
      var existing = DB.index[store].get(r.id);
      if (existing) DB.cache[store][DB.cache[store].indexOf(existing)] = r;
      else DB.cache[store].push(r);
      DB.index[store].set(r.id, r);
    });
    return persistWholeStore(store).then(function () { return records; });
  };

  DB.remove = function (store, id) {
    assertStore(store);
    var rec = DB.index[store].get(id);
    if (!rec) return Promise.resolve(false);
    DB.cache[store].splice(DB.cache[store].indexOf(rec), 1);
    DB.index[store].delete(id);
    return persist(store, id, true).then(function () { return true; });
  };

  DB.removeWhere = function (store, predicate) {
    assertStore(store);
    var doomed = DB.cache[store].filter(predicate);
    doomed.forEach(function (r) {
      DB.cache[store].splice(DB.cache[store].indexOf(r), 1);
      DB.index[store].delete(r.id);
    });
    return persistWholeStore(store).then(function () { return doomed.length; });
  };

  DB.clearStore = function (store) {
    assertStore(store);
    DB.cache[store] = [];
    DB.index[store] = new Map();
    return persistWholeStore(store);
  };

  DB.clearAll = function (keep) {
    keep = keep || [];
    return Promise.all(STORES.filter(function (s) { return keep.indexOf(s) === -1; })
      .map(function (s) { return DB.clearStore(s); }));
  };

  /* ------------------------------------------------------------ SETTINGS -- */

  var SETTINGS_ID = 'app';

  DB.settings = function () {
    return DB.get('settings', SETTINGS_ID) || DB.defaultSettings();
  };

  DB.saveSettings = function (patch) {
    var current = DB.get('settings', SETTINGS_ID) || DB.defaultSettings();
    var merged = Object.assign({}, current, patch, { id: SETTINGS_ID });
    return DB.put('settings', merged).then(function (s) {
      DB.applySettings(s);
      return s;
    });
  };

  /** Push settings into the display helpers (currency, date format). */
  DB.applySettings = function (s) {
    s = s || DB.settings();
    U.Money.setCurrency(s.currency);
    U.Dates.config.format = s.dateFormat || 'DD/MM/YYYY';
  };

  DB.defaultSettings = function () {
    var year = new Date().getFullYear();
    return {
      id: SETTINGS_ID,
      orgName: 'Government Operations Management System',
      deptName: 'Administration',
      address: '', phone: '', email: '', website: '',
      logo: null,
      currency: 'GBP',
      dateFormat: 'DD/MM/YYYY',
      financialYear: { label: String(year), start: year + '-04-01', end: (year + 1) + '-03-31' },
      numbering: {
        memo: 'MEMO', expense: 'EXP', income: 'INC', payment: 'PAY', receipt: 'RCPT',
        incoming: 'IN', outgoing: 'OUT', record: 'REC', document: 'DOC', asset: 'AST',
        item: 'ITM', meeting: 'MTG', task: 'TSK', vendor: 'VEN', staff: 'STF', account: 'ACC',
        pad: 4, includeYear: true
      },
      budgetThresholds: { attention: 75, warning: 90 },
      security: { sessionTimeoutMinutes: 30, requireApprovalForPayment: true, requireReviewForMemo: true },
      memoTemplate:
        'It is respectfully brought to your attention that…\n\n' +
        '2.  Kindly find below the particulars of the matter:\n\n' +
        '     (a)  \n     (b)  \n\n' +
        '3.  Your approval and further directives are hereby solicited.\n\n' +
        'Thank you.',
      backupReminderDays: 7,
      lastBackupAt: null,
      dismissedNotifications: {},
      setupComplete: false,
      demoLoaded: false
    };
  };

  /* ---------------------------------------------- DOCUMENT NUMBERING ----- */

  /**
   * Sequential document numbers, e.g. MEMO-2026-0001.
   * Counters are persisted so numbers never repeat within a series/year, even
   * after records are deleted. Uniqueness is additionally verified against the
   * target collection before a number is handed out.
   */
  DB.nextNumber = function (seriesKey, opts) {
    opts = opts || {};
    var s = DB.settings();
    var numbering = s.numbering || DB.defaultSettings().numbering;
    var prefix = opts.prefix || numbering[seriesKey] || seriesKey.toUpperCase();
    var pad = Number(numbering.pad) || 4;
    var year = opts.year || String(new Date().getFullYear());
    var useYear = numbering.includeYear !== false;
    var counterId = 'ctr_' + seriesKey + (useYear ? '_' + year : '');

    var counter = DB.get('counters', counterId) || { id: counterId, series: seriesKey, year: year, value: 0 };
    var candidate, guard = 0;
    do {
      counter.value += 1;
      candidate = prefix + '-' + (useYear ? year + '-' : '') + String(counter.value).padStart(pad, '0');
      guard++;
    } while (guard < 10000 && opts.store && opts.field &&
             DB.cache[opts.store].some(function (r) { return r[opts.field] === candidate; }));

    DB.put('counters', counter);
    return candidate;
  };

  /** True when a document number is already used in a collection. */
  DB.numberExists = function (store, field, value, exceptId) {
    if (!value) return false;
    return DB.cache[store].some(function (r) {
      return r[field] === value && r.id !== exceptId;
    });
  };

  /* --------------------------------------------------------------- AUDIT -- */

  var Audit = {};

  /**
   * Append an audit entry. Audit records are append-only: nothing in the
   * regular interface edits or deletes them (an administrator can purge old
   * entries from Settings, and that purge is itself audited).
   */
  Audit.log = function (action, module, recordId, description) {
    try {
      var user = (GOMS.Auth && GOMS.Auth.currentUser && GOMS.Auth.currentUser()) || null;
      var entry = {
        id: U.uid('aud'),
        at: U.Dates.now(),
        userId: user ? user.id : null,
        userName: user ? user.fullName : 'System',
        userRole: user ? user.role : 'system',
        action: action,
        module: module || '',
        recordId: recordId || '',
        description: U.sanitise(description || '', 400)
      };
      DB.cache.audit.push(entry);
      DB.index.audit.set(entry.id, entry);
      persist('audit', entry, false).catch(function (err) { U.logError('audit.persist', err); });
      return entry;
    } catch (err) {
      U.logError('audit.log', err);
      return null;
    }
  };

  Audit.recent = function (limit) {
    return DB.cache.audit.slice().sort(function (a, b) { return b.at < a.at ? -1 : 1; }).slice(0, limit || 20);
  };

  GOMS.Audit = Audit;

  /* ------------------------------------------------------ BACKUP/RESTORE -- */

  DB.exportAll = function () {
    var data = {};
    STORES.forEach(function (s) { data[s] = U.deepClone(DB.cache[s]); });
    var counts = {};
    STORES.forEach(function (s) { counts[s] = data[s].length; });
    return {
      application: 'Government Operations Management System',
      formatVersion: 1,
      exportedAt: U.Dates.now(),
      exportedBy: (GOMS.Auth && GOMS.Auth.currentUser() && GOMS.Auth.currentUser().username) || 'unknown',
      storageMode: DB.mode,
      counts: counts,
      data: data
    };
  };

  /**
   * Validate a parsed backup file. Returns { ok, errors[], warnings[], counts }.
   * Structure is checked before anything is written.
   */
  DB.validateBackup = function (payload) {
    var errors = [], warnings = [], counts = {};
    if (!payload || typeof payload !== 'object') {
      return { ok: false, errors: ['The file does not contain a JSON object.'], warnings: warnings, counts: counts };
    }
    if (payload.application !== 'Government Operations Management System') {
      warnings.push('The file does not identify itself as a backup of this application.');
    }
    if (!payload.data || typeof payload.data !== 'object') {
      errors.push('The backup has no "data" section.');
      return { ok: false, errors: errors, warnings: warnings, counts: counts };
    }
    var known = 0;
    Object.keys(payload.data).forEach(function (key) {
      if (STORES.indexOf(key) === -1) {
        warnings.push('Unknown collection "' + key + '" will be ignored.');
        return;
      }
      if (!Array.isArray(payload.data[key])) {
        errors.push('Collection "' + key + '" is not a list.');
        return;
      }
      var bad = payload.data[key].filter(function (r) { return !r || typeof r !== 'object' || !r.id; }).length;
      if (bad) errors.push(bad + ' record(s) in "' + key + '" have no identifier.');
      counts[key] = payload.data[key].length;
      known++;
    });
    if (!known) errors.push('The backup contains no recognisable collections.');
    if (payload.data.users && payload.data.users.length === 0) {
      warnings.push('The backup contains no user accounts — you would be locked out. Restore refused.');
      errors.push('A backup must contain at least one user account.');
    }
    return { ok: errors.length === 0, errors: errors, warnings: warnings, counts: counts };
  };

  /** Replace the entire database with the backup contents. */
  DB.restore = function (payload) {
    var check = DB.validateBackup(payload);
    if (!check.ok) return Promise.reject(new Error(check.errors.join(' ')));

    STORES.forEach(function (s) {
      var rows = Array.isArray(payload.data[s]) ? payload.data[s] : [];
      DB.cache[s] = rows.filter(function (r) { return r && r.id; });
      reindex(s);
    });

    return Promise.all(STORES.map(persistWholeStore)).then(function () {
      DB.applySettings();
      return check;
    });
  };

  /* ---------------------------------------------------------- DIAGNOSTIC -- */

  DB.stats = function () {
    var out = { mode: DB.storageLabel(), total: 0, stores: {} };
    STORES.forEach(function (s) {
      out.stores[s] = DB.cache[s].length;
      out.total += DB.cache[s].length;
    });
    try { out.approxBytes = JSON.stringify(DB.cache).length; } catch (e) { out.approxBytes = 0; }
    return out;
  };

  DB.isEmpty = function () {
    return DB.cache.users.length === 0;
  };

  /* ------------------------------------------------- DERIVED LOOKUPS ----- */

  var STANDARD_DEPARTMENTS = [
    'Office of the Head', 'Administration', 'Finance and Accounts', 'Procurement',
    'Human Resources', 'Legal Services', 'Planning and Budget', 'Works and Services',
    'Information Technology', 'Public Relations', 'Internal Audit', 'Stores and Logistics'
  ];

  /** Departments known to the system: configured, standard and in-use values. */
  DB.departments = function () {
    var s = DB.settings();
    var used = [];
    ['staff', 'memos', 'incoming', 'outgoing', 'records', 'budgets', 'payments', 'tasks']
      .forEach(function (store) {
        DB.cache[store].forEach(function (r) { if (r.department) used.push(r.department); });
      });
    return U.unique([s.deptName].concat(STANDARD_DEPARTMENTS, used)).sort();
  };

  DB.STANDARD_DEPARTMENTS = STANDARD_DEPARTMENTS;

  /** Active expense/income categories, newest custom entries included. */
  DB.categoryNames = function (type) {
    return DB.cache.categories
      .filter(function (c) { return c.active !== false && (!type || c.type === type || c.type === 'both'); })
      .map(function (c) { return c.name; })
      .sort();
  };

  DB.accountOptions = function (includeClosed) {
    return DB.cache.accounts
      .filter(function (a) { return includeClosed || a.status === 'active'; })
      .sort(function (a, b) { return a.name.localeCompare(b.name); })
      .map(function (a) { return { value: a.id, label: a.name + (a.number ? ' — ' + a.number : '') }; });
  };

  DB.vendorOptions = function () {
    return DB.cache.vendors
      .filter(function (v) { return v.status !== 'inactive'; })
      .sort(function (a, b) { return a.name.localeCompare(b.name); })
      .map(function (v) { return { value: v.id, label: v.name }; });
  };

  DB.staffOptions = function () {
    return DB.cache.staff
      .filter(function (s) { return s.status === 'Active'; })
      .sort(function (a, b) { return a.fullName.localeCompare(b.fullName); })
      .map(function (s) { return { value: s.id, label: s.fullName + (s.position ? ' — ' + s.position : '') }; });
  };

  /** Names usable in "prepared by / approved by" fields. */
  DB.personNames = function () {
    var names = DB.cache.staff.map(function (s) { return s.fullName; })
      .concat(DB.cache.users.map(function (u) { return u.fullName; }));
    return U.unique(names).sort();
  };

  DB.accountName = function (id) {
    var a = DB.get('accounts', id);
    return a ? a.name : 'Unassigned account';
  };

  DB.vendorName = function (id) {
    var v = DB.get('vendors', id);
    return v ? v.name : '';
  };

  DB.staffName = function (id) {
    var s = DB.get('staff', id);
    return s ? s.fullName : '';
  };

  /** The configured financial year, with safe fallbacks. */
  DB.financialYear = function () {
    var fy = DB.settings().financialYear || {};
    var year = new Date().getFullYear();
    return {
      label: fy.label || String(year),
      start: U.Dates.isValidISO(fy.start) ? fy.start : year + '-04-01',
      end: U.Dates.isValidISO(fy.end) ? fy.end : (year + 1) + '-03-31'
    };
  };

  GOMS.DB = DB;
})(window);
