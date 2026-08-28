/* ==========================================================================
 * utils.js — shared primitives: DOM, escaping, money, dates, validation,
 * file/CSV helpers. No dependencies. Attaches to window.GOMS.Utils.
 *
 * MONEY POLICY
 * ------------
 * Every monetary value in this application is stored and calculated as an
 * INTEGER number of minor units (pence/cents). Floating point maths is never
 * used for money. Conversion to a decimal happens only at display time.
 * ========================================================================== */
(function (global) {
  'use strict';

  var GOMS = global.GOMS = global.GOMS || {};
  var U = {};

  /* ---------------------------------------------------------------- DOM -- */

  U.$ = function (sel, root) { return (root || document).querySelector(sel); };
  U.$$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };

  /**
   * Create an element. attrs supports: class, text, html, dataset, style,
   * on<Event> handlers, and any plain attribute.
   */
  U.el = function (tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === null || v === undefined || v === false) return;
        if (k === 'class' || k === 'className') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k === 'html') node.innerHTML = v;
        else if (k === 'dataset') Object.keys(v).forEach(function (d) { node.dataset[d] = v[d]; });
        else if (k === 'style' && typeof v === 'object') Object.assign(node.style, v);
        else if (k.slice(0, 2) === 'on' && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
        else if (v === true) node.setAttribute(k, '');
        else node.setAttribute(k, v);
      });
    }
    U.append(node, children);
    return node;
  };

  U.append = function (node, children) {
    if (children === null || children === undefined) return node;
    (Array.isArray(children) ? children : [children]).forEach(function (c) {
      if (c === null || c === undefined || c === false) return;
      node.appendChild(typeof c === 'object' && c.nodeType ? c : document.createTextNode(String(c)));
    });
    return node;
  };

  U.clear = function (node) { while (node && node.firstChild) node.removeChild(node.firstChild); return node; };

  /** Escape for safe interpolation into an HTML string. */
  U.esc = function (value) {
    if (value === null || value === undefined) return '';
    return String(value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  };

  /** Escape then convert newlines to <br> — for free text shown as HTML. */
  U.escLines = function (value) { return U.esc(value).replace(/\r?\n/g, '<br>'); };

  /* Control characters that must never enter stored records. */
  var CONTROL_CHARS = new RegExp('[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F]', 'g');

  /**
   * Basic input sanitisation for stored free text: strips control characters
   * and trims. Output is always escaped as well, so this is defence in depth.
   */
  U.sanitise = function (value, maxLen) {
    if (value === null || value === undefined) return '';
    var s = String(value).replace(CONTROL_CHARS, '').trim();
    if (maxLen && s.length > maxLen) s = s.slice(0, maxLen);
    return s;
  };

  U.uid = function (prefix) {
    var rnd;
    if (global.crypto && global.crypto.getRandomValues) {
      var a = new Uint32Array(2); global.crypto.getRandomValues(a);
      rnd = a[0].toString(36) + a[1].toString(36);
    } else {
      rnd = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    }
    return (prefix || 'id') + '_' + Date.now().toString(36) + '_' + rnd.slice(0, 8);
  };

  U.debounce = function (fn, wait) {
    var t; return function () {
      var ctx = this, args = arguments;
      clearTimeout(t); t = setTimeout(function () { fn.apply(ctx, args); }, wait || 200);
    };
  };

  U.deepClone = function (obj) {
    if (obj === null || typeof obj !== 'object') return obj;
    if (global.structuredClone) { try { return global.structuredClone(obj); } catch (e) { /* fall through */ } }
    return JSON.parse(JSON.stringify(obj));
  };

  /* -------------------------------------------------------------- MONEY -- */

  var Money = {};
  /** Display configuration, refreshed from Settings at boot. */
  Money.config = { code: 'GBP', symbol: '£' };

  var SYMBOLS = {
    GBP: '£', USD: '$', EUR: '€', NGN: '₦', GHS: '₵', KES: 'KSh',
    ZAR: 'R', CAD: 'C$', AUD: 'A$', INR: '₹', JPY: '¥', XOF: 'CFA'
  };
  Money.symbolFor = function (code) { return SYMBOLS[code] || (code ? code + ' ' : ''); };
  Money.setCurrency = function (code) {
    Money.config.code = code || 'GBP';
    Money.config.symbol = Money.symbolFor(Money.config.code);
  };

  /**
   * Parse user input into integer minor units. Accepts "1,234.5", "GBP 12",
   * "(50)" for negative. Returns NaN when the value is not a valid amount —
   * callers MUST check Money.isValid before storing.
   */
  Money.toMinor = function (input) {
    if (input === null || input === undefined || input === '') return NaN;
    if (typeof input === 'number') {
      if (!isFinite(input)) return NaN;
      return Math.round(input * 100);
    }
    var s = String(input).trim();
    s = s.replace(/[^0-9.\-()]/g, '');           // drop symbols, spaces, separators
    if (s === '') return NaN;
    var negative = false;
    if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1); }
    if (s.charAt(0) === '-') { negative = true; s = s.slice(1); }
    if (!/^\d*(\.\d*)?$/.test(s) || s === '' || s === '.') return NaN;
    var parts = s.split('.');
    var whole = parts[0] || '0';
    var frac = parts[1] || '';
    if (whole.length > 15) return NaN;            // beyond safe integer range
    var minor = Number(whole) * 100 + Number((frac + '00').slice(0, 2) || '0');
    if (frac.length > 2 && Number(frac.charAt(2)) >= 5) minor += 1;   // round half up
    if (!isFinite(minor) || minor > Number.MAX_SAFE_INTEGER) return NaN;
    return negative ? -minor : minor;
  };

  Money.isValid = function (minor) {
    return typeof minor === 'number' && isFinite(minor) && Math.abs(minor) <= Number.MAX_SAFE_INTEGER;
  };

  /** Coerce any stored value to a safe integer minor amount (never NaN). */
  Money.safe = function (minor) {
    var n = Number(minor);
    return isFinite(n) ? Math.round(n) : 0;
  };

  /** Minor units -> decimal number (display/export only). */
  Money.toDecimal = function (minor) { return Money.safe(minor) / 100; };

  /** Plain decimal string, no symbol — used for CSV and form inputs. */
  Money.plain = function (minor) {
    var m = Money.safe(minor), neg = m < 0; m = Math.abs(m);
    var s = Math.floor(m / 100) + '.' + String(m % 100).padStart(2, '0');
    return (neg ? '-' : '') + s;
  };

  /** Formatted for display, e.g. "£1,234.56". */
  Money.format = function (minor, opts) {
    opts = opts || {};
    var m = Money.safe(minor);
    var neg = m < 0;
    var abs = Math.abs(m);
    var whole = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    var frac = String(abs % 100).padStart(2, '0');
    var body = whole + (opts.noDecimals ? '' : '.' + frac);
    var sym = opts.noSymbol ? '' : Money.config.symbol;
    var out = sym + body;
    if (neg) out = opts.brackets ? '(' + out + ')' : '-' + out;
    else if (opts.signed) out = '+' + out;
    return out;
  };

  /** Short form for dense dashboard cards. */
  Money.compact = function (minor) {
    var m = Money.safe(minor), neg = m < 0, abs = Math.abs(m) / 100, out;
    if (abs >= 1e9) out = (abs / 1e9).toFixed(2) + 'bn';
    else if (abs >= 1e6) out = (abs / 1e6).toFixed(2) + 'm';
    else if (abs >= 100000) out = (abs / 1000).toFixed(1) + 'k';
    else return Money.format(minor);
    return (neg ? '-' : '') + Money.config.symbol + out;
  };

  Money.sum = function (list, pick) {
    var total = 0;
    for (var i = 0; i < list.length; i++) {
      total += Money.safe(pick ? pick(list[i], i) : list[i]);
    }
    return total;
  };

  /** Percentage as a safe number (0 when the denominator is 0). */
  Money.percent = function (part, whole) {
    var w = Money.safe(whole);
    if (w === 0) return 0;
    var p = (Money.safe(part) / w) * 100;
    return isFinite(p) ? p : 0;
  };

  /** Amount in words — used on receipts and payment vouchers. */
  Money.inWords = function (minor) {
    var ones = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten',
      'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
    var tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
    function below1000(n) {
      var out = '';
      if (n >= 100) { out += ones[Math.floor(n / 100)] + ' Hundred'; n %= 100; if (n) out += ' and '; }
      if (n >= 20) { out += tens[Math.floor(n / 10)]; n %= 10; if (n) out += '-' + ones[n]; }
      else if (n > 0) out += ones[n];
      return out;
    }
    function whole(n) {
      if (n === 0) return 'Zero';
      var scales = [[1e9, 'Billion'], [1e6, 'Million'], [1e3, 'Thousand']], out = '';
      for (var i = 0; i < scales.length; i++) {
        var v = Math.floor(n / scales[i][0]);
        if (v > 0) { out += (out ? ' ' : '') + below1000(v) + ' ' + scales[i][1]; n %= scales[i][0]; }
      }
      if (n > 0) out += (out ? ' and ' : '') + below1000(n);
      return out;
    }
    var m = Money.safe(minor), neg = m < 0; m = Math.abs(m);
    var major = Math.floor(m / 100), cents = m % 100;
    var names = {
      GBP: ['Pounds', 'Pence'], USD: ['Dollars', 'Cents'], EUR: ['Euros', 'Cents'],
      NGN: ['Naira', 'Kobo'], GHS: ['Cedis', 'Pesewas'], KES: ['Shillings', 'Cents'],
      ZAR: ['Rand', 'Cents'], INR: ['Rupees', 'Paise'], CAD: ['Dollars', 'Cents'], AUD: ['Dollars', 'Cents']
    };
    var unit = names[Money.config.code] || [Money.config.code, 'Cents'];
    var txt = whole(major) + ' ' + unit[0];
    if (cents > 0) txt += ' and ' + below1000(cents) + ' ' + unit[1];
    return (neg ? 'Minus ' : '') + txt + ' only';
  };

  U.Money = Money;

  /* -------------------------------------------------------------- DATES -- */

  var D = {};
  D.config = { format: 'DD/MM/YYYY' };
  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
    'August', 'September', 'October', 'November', 'December'];
  var MON = MONTHS.map(function (m) { return m.slice(0, 3); });
  D.MONTHS = MONTHS; D.MON = MON;

  /** Local calendar date as YYYY-MM-DD (never UTC-shifted). */
  D.today = function () { return D.toISO(new Date()); };

  D.toISO = function (date) {
    if (!(date instanceof Date) || isNaN(date.getTime())) return '';
    return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') +
      '-' + String(date.getDate()).padStart(2, '0');
  };

  /** Parse YYYY-MM-DD as a LOCAL date (avoids timezone off-by-one). */
  D.parse = function (iso) {
    if (!iso) return null;
    if (iso instanceof Date) return isNaN(iso.getTime()) ? null : iso;
    var m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) { var d = new Date(iso); return isNaN(d.getTime()) ? null : d; }
    var dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return isNaN(dt.getTime()) ? null : dt;
  };

  D.isValidISO = function (iso) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(iso || ''))) return false;
    var d = D.parse(iso);
    return !!d && D.toISO(d) === iso;
  };

  D.format = function (iso, fmt) {
    var d = D.parse(iso);
    if (!d) return '—';
    var dd = String(d.getDate()).padStart(2, '0'),
        mm = String(d.getMonth() + 1).padStart(2, '0'),
        yyyy = d.getFullYear();
    switch (fmt || D.config.format) {
      case 'MM/DD/YYYY': return mm + '/' + dd + '/' + yyyy;
      case 'YYYY-MM-DD': return yyyy + '-' + mm + '-' + dd;
      case 'D MMM YYYY': return d.getDate() + ' ' + MON[d.getMonth()] + ' ' + yyyy;
      case 'DD MMMM YYYY': return dd + ' ' + MONTHS[d.getMonth()] + ' ' + yyyy;
      default: return dd + '/' + mm + '/' + yyyy;
    }
  };

  D.formatLong = function (iso) { return D.format(iso, 'DD MMMM YYYY'); };

  /** Timestamps are stored as full ISO 8601 strings (machine-readable). */
  D.now = function () { return new Date().toISOString(); };

  D.formatDateTime = function (ts) {
    if (!ts) return '—';
    var d = new Date(ts);
    if (isNaN(d.getTime())) return '—';
    return D.format(D.toISO(d)) + ' ' + String(d.getHours()).padStart(2, '0') + ':' +
      String(d.getMinutes()).padStart(2, '0');
  };

  D.formatTime = function (ts) {
    var d = ts ? new Date(ts) : new Date();
    if (isNaN(d.getTime())) return '';
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  };

  D.dateOnly = function (ts) {
    if (!ts) return '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(ts)) return ts;
    var d = new Date(ts);
    return isNaN(d.getTime()) ? '' : D.toISO(d);
  };

  D.addDays = function (iso, days) {
    var d = D.parse(iso) || new Date();
    d.setDate(d.getDate() + days);
    return D.toISO(d);
  };

  D.addMonths = function (iso, months) {
    var d = D.parse(iso) || new Date();
    d.setMonth(d.getMonth() + months);
    return D.toISO(d);
  };

  D.startOfMonth = function (iso) { return (iso || D.today()).slice(0, 7) + '-01'; };
  D.endOfMonth = function (iso) {
    var d = D.parse(iso) || new Date();
    return D.toISO(new Date(d.getFullYear(), d.getMonth() + 1, 0));
  };
  D.monthKey = function (iso) { return String(iso || '').slice(0, 7); };
  D.monthLabel = function (key) {
    var p = String(key || '').split('-');
    if (p.length < 2) return key || '';
    return MON[Number(p[1]) - 1] + ' ' + p[0];
  };

  /** Inclusive range test on ISO dates (string comparison is safe for ISO). */
  D.inRange = function (iso, from, to) {
    var v = D.dateOnly(iso);
    if (!v) return false;
    if (from && v < from) return false;
    if (to && v > to) return false;
    return true;
  };

  D.daysBetween = function (a, b) {
    var da = D.parse(a), db = D.parse(b);
    if (!da || !db) return 0;
    return Math.round((db - da) / 86400000);
  };

  /** List of month keys spanning two dates, oldest first. */
  D.monthsBetween = function (from, to) {
    var out = [], d = D.parse(D.startOfMonth(from)), end = D.parse(D.startOfMonth(to));
    if (!d || !end) return out;
    var guard = 0;
    while (d <= end && guard++ < 600) {
      out.push(D.toISO(d).slice(0, 7));
      d.setMonth(d.getMonth() + 1);
    }
    return out;
  };

  U.Dates = D;

  /* --------------------------------------------------------- VALIDATION -- */

  var V = {};
  V.required = function (v) { return v !== null && v !== undefined && String(v).trim() !== ''; };
  V.email = function (v) { return !v || /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(v).trim()); };
  V.phone = function (v) { return !v || /^[0-9+()\-.\s]{6,25}$/.test(String(v).trim()); };
  V.username = function (v) { return /^[A-Za-z0-9._-]{3,40}$/.test(String(v || '').trim()); };
  V.positiveMoney = function (minor) { return Money.isValid(minor) && minor > 0; };
  V.nonNegativeMoney = function (minor) { return Money.isValid(minor) && minor >= 0; };
  V.integer = function (v) { var n = Number(v); return isFinite(n) && Math.floor(n) === n; };
  V.nonNegativeInt = function (v) { return V.integer(v) && Number(v) >= 0; };
  U.Validate = V;

  /* -------------------------------------------------------------- FILES -- */

  U.readFileAsDataURL = function (file, maxBytes) {
    return new Promise(function (resolve, reject) {
      if (!file) return resolve(null);
      if (maxBytes && file.size > maxBytes) {
        return reject(new Error('File is too large (' + U.formatBytes(file.size) +
          '). Maximum allowed is ' + U.formatBytes(maxBytes) + '.'));
      }
      var fr = new FileReader();
      fr.onload = function () {
        resolve({ name: file.name, type: file.type || 'application/octet-stream', size: file.size, dataUrl: fr.result });
      };
      fr.onerror = function () { reject(new Error('The file could not be read.')); };
      fr.readAsDataURL(file);
    });
  };

  U.readFileAsText = function (file) {
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onload = function () { resolve(fr.result); };
      fr.onerror = function () { reject(new Error('The file could not be read.')); };
      fr.readAsText(file);
    });
  };

  U.formatBytes = function (bytes) {
    var b = Number(bytes) || 0;
    if (b < 1024) return b + ' B';
    if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
    return (b / 1048576).toFixed(2) + ' MB';
  };

  U.downloadBlob = function (content, filename, mime) {
    try {
      var blob = content instanceof Blob ? content : new Blob([content], { type: mime || 'text/plain;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var a = U.el('a', { href: url, download: filename, style: { display: 'none' } });
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 1500);
      return true;
    } catch (err) {
      U.logError('download', err);
      return false;
    }
  };

  /* ---------------------------------------------------------------- CSV -- */

  U.toCSV = function (columns, rows) {
    function cell(v) {
      if (v === null || v === undefined) return '';
      var s = String(v);
      return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    }
    var lines = [columns.map(function (c) { return cell(c.label); }).join(',')];
    rows.forEach(function (row) {
      lines.push(columns.map(function (c) {
        return cell(typeof c.csv === 'function' ? c.csv(row)
          : (typeof c.value === 'function' ? c.value(row) : row[c.key]));
      }).join(','));
    });
    // Byte-order mark keeps spreadsheet software happy with UTF-8 currency symbols
    return '﻿' + lines.join('\r\n');
  };

  U.exportCSV = function (filename, columns, rows) {
    return U.downloadBlob(U.toCSV(columns, rows), filename, 'text/csv;charset=utf-8');
  };

  U.exportJSON = function (filename, data) {
    return U.downloadBlob(JSON.stringify(data, null, 2), filename, 'application/json');
  };

  /* --------------------------------------------------------------- MISC -- */

  U.initials = function (name) {
    var parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  };

  U.truncate = function (s, n) {
    s = String(s === null || s === undefined ? '' : s);
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  };

  U.titleCase = function (s) {
    return String(s || '').replace(/\w\S*/g, function (t) { return t.charAt(0).toUpperCase() + t.slice(1); });
  };

  U.pluralise = function (n, one, many) {
    return n === 1 ? (n + ' ' + one) : (n + ' ' + (many || one + 's'));
  };

  /** Case/diacritic-insensitive substring test used by every search box. */
  U.matches = function (haystack, needle) {
    if (!needle) return true;
    return U.norm(haystack).indexOf(U.norm(needle)) !== -1;
  };

  var COMBINING_MARKS = new RegExp('[\\u0300-\\u036F]', 'g');
  U.norm = function (s) {
    s = String(s === null || s === undefined ? '' : s).toLowerCase();
    return s.normalize ? s.normalize('NFD').replace(COMBINING_MARKS, '') : s;
  };

  U.sortBy = function (list, key, dir) {
    var mul = dir === 'desc' ? -1 : 1;
    return list.slice().sort(function (a, b) {
      var va = typeof key === 'function' ? key(a) : a[key];
      var vb = typeof key === 'function' ? key(b) : b[key];
      if (va === null || va === undefined) va = '';
      if (vb === null || vb === undefined) vb = '';
      if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * mul;
      return String(va).localeCompare(String(vb), undefined, { numeric: true, sensitivity: 'base' }) * mul;
    });
  };

  U.groupBy = function (list, key) {
    return list.reduce(function (acc, item) {
      var k = typeof key === 'function' ? key(item) : item[key];
      k = (k === null || k === undefined || k === '') ? 'Unspecified' : k;
      (acc[k] = acc[k] || []).push(item);
      return acc;
    }, {});
  };

  U.unique = function (list) {
    return list.filter(function (v, i, arr) {
      return v !== null && v !== undefined && v !== '' && arr.indexOf(v) === i;
    });
  };

  /** Application error log (in memory; surfaced in Settings > Diagnostics). */
  U.errorLog = [];
  U.logError = function (context, err) {
    var entry = {
      at: new Date().toISOString(),
      context: context,
      message: (err && err.message) || String(err),
      stack: (err && err.stack) || ''
    };
    U.errorLog.push(entry);
    if (U.errorLog.length > 100) U.errorLog.shift();
    if (global.console && console.error) console.error('[GOMS:' + context + ']', err);
    return entry;
  };

  GOMS.Utils = U;
})(window);
