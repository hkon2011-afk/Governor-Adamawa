/* ==========================================================================
 * auth.js — accounts, password hashing, sessions, roles and permissions.
 *
 * Passwords are never stored. Each account keeps { algo, salt, iterations,
 * hash }. Where the Web Crypto API is available (all modern browsers, including
 * pages opened from file://) PBKDF2-HMAC-SHA-256 is used. A pure-JavaScript
 * iterated SHA-256 is provided as a fallback so the application still works in
 * restricted environments — it is weaker, and the interface says so.
 *
 * This is a LOCAL application. Anyone with access to the computer profile can
 * read the underlying database directly. See README "Security" before using it
 * for official records.
 * ========================================================================== */
(function (global) {
  'use strict';

  var GOMS = global.GOMS = global.GOMS || {};
  var U = GOMS.Utils, DB = GOMS.DB;

  var Auth = {};
  var SESSION_KEY = 'goms.session';
  var PBKDF2_ITERATIONS = 150000;
  var JS_ITERATIONS = 20000;

  /* =======================================================================
   * SHA-256 (fallback implementation)
   * ===================================================================== */

  var K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];

  function sha256Bytes(bytes) {
    var h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    var len = bytes.length;
    var withPad = new Uint8Array((((len + 8) >> 6) + 1) * 64);
    withPad.set(bytes);
    withPad[len] = 0x80;
    var bitLenHi = Math.floor((len * 8) / 4294967296);
    var bitLenLo = (len * 8) >>> 0;
    var dv = new DataView(withPad.buffer);
    dv.setUint32(withPad.length - 8, bitLenHi);
    dv.setUint32(withPad.length - 4, bitLenLo);

    var w = new Int32Array(64);
    for (var off = 0; off < withPad.length; off += 64) {
      var i;
      for (i = 0; i < 16; i++) w[i] = dv.getInt32(off + i * 4);
      for (i = 16; i < 64; i++) {
        var g0 = w[i - 15], g1 = w[i - 2];
        var s0 = ((g0 >>> 7) | (g0 << 25)) ^ ((g0 >>> 18) | (g0 << 14)) ^ (g0 >>> 3);
        var s1 = ((g1 >>> 17) | (g1 << 15)) ^ ((g1 >>> 19) | (g1 << 13)) ^ (g1 >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
      }
      var a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
      for (i = 0; i < 64; i++) {
        var S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        var ch = (e & f) ^ (~e & g);
        var t1 = (hh + S1 + ch + K[i] + w[i]) | 0;
        var S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var t2 = (S0 + maj) | 0;
        hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
      h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + hh) | 0;
    }
    var out = new Uint8Array(32);
    for (var j = 0; j < 8; j++) {
      out[j * 4] = (h[j] >>> 24) & 0xff; out[j * 4 + 1] = (h[j] >>> 16) & 0xff;
      out[j * 4 + 2] = (h[j] >>> 8) & 0xff; out[j * 4 + 3] = h[j] & 0xff;
    }
    return out;
  }

  function utf8Bytes(str) {
    if (global.TextEncoder) return new TextEncoder().encode(str);
    var esc = unescape(encodeURIComponent(str)), out = new Uint8Array(esc.length);
    for (var i = 0; i < esc.length; i++) out[i] = esc.charCodeAt(i);
    return out;
  }

  function toHex(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0');
    return s;
  }

  function randomHex(byteLength) {
    var a = new Uint8Array(byteLength);
    if (global.crypto && global.crypto.getRandomValues) global.crypto.getRandomValues(a);
    else for (var i = 0; i < byteLength; i++) a[i] = Math.floor(Math.random() * 256);
    return toHex(a);
  }

  function concatBytes(a, b) {
    var out = new Uint8Array(a.length + b.length);
    out.set(a, 0); out.set(b, a.length);
    return out;
  }

  /* =======================================================================
   * Password hashing
   * ===================================================================== */

  function subtleAvailable() {
    return !!(global.crypto && global.crypto.subtle && global.crypto.subtle.importKey);
  }

  Auth.hashAlgorithmLabel = function () {
    return subtleAvailable()
      ? 'PBKDF2-HMAC-SHA-256, ' + PBKDF2_ITERATIONS.toLocaleString() + ' iterations'
      : 'Iterated SHA-256 (JavaScript fallback), ' + JS_ITERATIONS.toLocaleString() + ' iterations';
  };

  function pbkdf2(password, saltHex, iterations) {
    var enc = utf8Bytes(password);
    var salt = utf8Bytes(saltHex);
    return global.crypto.subtle.importKey('raw', enc, { name: 'PBKDF2' }, false, ['deriveBits'])
      .then(function (key) {
        return global.crypto.subtle.deriveBits(
          { name: 'PBKDF2', salt: salt, iterations: iterations, hash: 'SHA-256' }, key, 256);
      })
      .then(function (bits) { return toHex(new Uint8Array(bits)); });
  }

  function jsIterated(password, saltHex, iterations) {
    var digest = sha256Bytes(utf8Bytes(saltHex + ':' + password));
    var saltBytes = utf8Bytes(saltHex);
    for (var i = 0; i < iterations; i++) digest = sha256Bytes(concatBytes(digest, saltBytes));
    return Promise.resolve(toHex(digest));
  }

  /** Produce a stored credential record for a plain-text password. */
  Auth.hashPassword = function (password) {
    var salt = randomHex(16);
    if (subtleAvailable()) {
      return pbkdf2(password, salt, PBKDF2_ITERATIONS).then(function (hash) {
        return { algo: 'PBKDF2-SHA256', salt: salt, iterations: PBKDF2_ITERATIONS, hash: hash };
      }).catch(function (err) {
        U.logError('auth.pbkdf2', err);
        return jsIterated(password, salt, JS_ITERATIONS).then(function (hash) {
          return { algo: 'JS-SHA256', salt: salt, iterations: JS_ITERATIONS, hash: hash };
        });
      });
    }
    return jsIterated(password, salt, JS_ITERATIONS).then(function (hash) {
      return { algo: 'JS-SHA256', salt: salt, iterations: JS_ITERATIONS, hash: hash };
    });
  };

  /** Constant-time-ish comparison of two hex digests. */
  function digestsEqual(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    var diff = 0;
    for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
  }

  Auth.verifyPassword = function (password, credential) {
    if (!credential || !credential.hash) return Promise.resolve(false);
    var compute = credential.algo === 'PBKDF2-SHA256' && subtleAvailable()
      ? pbkdf2(password, credential.salt, credential.iterations)
      : jsIterated(password, credential.salt, credential.iterations);
    return compute.then(function (hash) { return digestsEqual(hash, credential.hash); })
      .catch(function (err) { U.logError('auth.verify', err); return false; });
  };

  /* =======================================================================
   * Roles and permissions
   * ===================================================================== */

  Auth.MODULES = [
    { key: 'dashboard', label: 'Dashboard' },
    { key: 'memos', label: 'Memos' },
    { key: 'documents', label: 'Document Generator' },
    { key: 'incoming', label: 'Incoming Correspondence' },
    { key: 'outgoing', label: 'Outgoing Correspondence' },
    { key: 'records', label: 'Records Archive' },
    { key: 'accounts', label: 'Accounts' },
    { key: 'income', label: 'Income' },
    { key: 'expenses', label: 'Expenses' },
    { key: 'payments', label: 'Payments' },
    { key: 'receipts', label: 'Receipts' },
    { key: 'budgets', label: 'Budgets' },
    { key: 'vendors', label: 'Vendors' },
    { key: 'staff', label: 'Staff' },
    { key: 'assets', label: 'Assets' },
    { key: 'inventory', label: 'Inventory' },
    { key: 'meetings', label: 'Meetings' },
    { key: 'tasks', label: 'Tasks' },
    { key: 'reports', label: 'Reports' },
    { key: 'audit', label: 'Audit Log' },
    { key: 'settings', label: 'Settings' },
    { key: 'users', label: 'Users & Roles' }
  ];

  Auth.ACTIONS = ['view', 'create', 'edit', 'delete', 'approve', 'print', 'export', 'manage'];

  Auth.ROLES = {
    admin: { label: 'Administrator', description: 'Unrestricted access to every module and to system settings.' },
    finance: { label: 'Finance Officer', description: 'Accounts, income, expenses, payments, budgets and financial reports.' },
    records: { label: 'Records Officer', description: 'Memos, correspondence, documents, records archive and meetings.' },
    manager: { label: 'Manager', description: 'Oversight: reads everything operational and grants approvals.' },
    user: { label: 'Standard User', description: 'Creates and views records within assigned areas.' }
  };

  function grant(modules, actions) {
    var out = [];
    modules.forEach(function (m) { actions.forEach(function (a) { out.push(m + ':' + a); }); });
    return out;
  }

  var VCPE = ['view', 'create', 'print', 'export'];
  var VCEPE = ['view', 'create', 'edit', 'print', 'export'];
  var FULL = ['view', 'create', 'edit', 'delete', 'print', 'export'];

  /** Default permission set per role. Editable per user in Users & Roles. */
  Auth.defaultPermissions = function (role) {
    switch (role) {
      case 'admin':
        return ['*'];
      case 'finance':
        return [].concat(
          ['dashboard:view'],
          grant(['accounts', 'income', 'expenses', 'payments', 'receipts', 'budgets', 'vendors'], FULL),
          ['payments:approve', 'expenses:approve'],
          grant(['reports'], ['view', 'print', 'export']),
          ['memos:view', 'memos:create', 'memos:print', 'incoming:view', 'outgoing:view',
            'records:view', 'assets:view', 'inventory:view', 'staff:view', 'tasks:view',
            'tasks:create', 'tasks:edit', 'meetings:view', 'audit:view']
        );
      case 'records':
        return [].concat(
          ['dashboard:view'],
          grant(['memos', 'documents', 'incoming', 'outgoing', 'records', 'meetings'], FULL),
          grant(['staff', 'vendors', 'assets', 'inventory'], VCEPE),
          grant(['tasks'], FULL),
          grant(['reports'], ['view', 'print', 'export']),
          ['accounts:view', 'income:view', 'expenses:view', 'payments:view', 'budgets:view']
        );
      case 'manager':
        return [].concat(
          ['dashboard:view'],
          grant(Auth.MODULES.filter(function (m) {
            return ['settings', 'users'].indexOf(m.key) === -1;
          }).map(function (m) { return m.key; }), ['view', 'print', 'export']),
          ['memos:approve', 'payments:approve', 'documents:approve', 'outgoing:approve',
            'expenses:approve', 'records:approve', 'memos:create', 'memos:edit',
            'tasks:create', 'tasks:edit', 'meetings:create', 'meetings:edit']
        );
      default:
        return [
          'dashboard:view',
          'memos:view', 'memos:create', 'memos:print',
          'incoming:view', 'incoming:create',
          'outgoing:view', 'outgoing:create',
          'records:view', 'documents:view', 'documents:create', 'documents:print',
          'tasks:view', 'tasks:create', 'tasks:edit',
          'meetings:view', 'staff:view', 'inventory:view', 'assets:view',
          'reports:view', 'reports:print'
        ];
    }
  };

  Auth.permissionsFor = function (user) {
    if (!user) return [];
    if (Array.isArray(user.permissions) && user.permissions.length) return user.permissions;
    return Auth.defaultPermissions(user.role);
  };

  /** Does the signed-in user hold "module:action"? */
  Auth.can = function (permission) {
    var user = Auth.currentUser();
    if (!user) return false;
    if (user.status !== 'active') return false;
    var perms = Auth.permissionsFor(user);
    if (perms.indexOf('*') !== -1) return true;
    if (perms.indexOf(permission) !== -1) return true;
    var mod = permission.split(':')[0];
    return perms.indexOf(mod + ':*') !== -1;
  };

  Auth.canAny = function (permissions) {
    return permissions.some(Auth.can);
  };

  Auth.isAdmin = function () {
    var u = Auth.currentUser();
    return !!u && u.role === 'admin';
  };

  /**
   * Guard for an action. Returns true when allowed; otherwise shows a message
   * and returns false, so callers can simply `if (!Auth.require(p)) return;`.
   */
  Auth.require = function (permission, quiet) {
    if (Auth.can(permission)) return true;
    if (!quiet && GOMS.UI && GOMS.UI.toast) {
      GOMS.UI.toast('You do not have permission to perform this action.', 'error', 'Access denied');
    }
    return false;
  };

  /* =======================================================================
   * Users
   * ===================================================================== */

  Auth.createUser = function (data) {
    var username = U.sanitise(data.username, 40).toLowerCase();
    if (!U.Validate.username(username)) {
      return Promise.reject(new Error('Username must be 3–40 characters: letters, numbers, dot, dash or underscore.'));
    }
    if (DB.find('users', function (u) { return u.username === username; })) {
      return Promise.reject(new Error('That username is already in use.'));
    }
    if (!data.password || String(data.password).length < 8) {
      return Promise.reject(new Error('The password must be at least 8 characters long.'));
    }
    return Auth.hashPassword(String(data.password)).then(function (credential) {
      var user = {
        id: U.uid('usr'),
        username: username,
        fullName: U.sanitise(data.fullName, 120) || username,
        role: Auth.ROLES[data.role] ? data.role : 'user',
        position: U.sanitise(data.position, 120) || '',
        department: U.sanitise(data.department, 120) || '',
        email: U.sanitise(data.email, 120) || '',
        phone: U.sanitise(data.phone, 40) || '',
        status: data.status === 'disabled' ? 'disabled' : 'active',
        permissions: Array.isArray(data.permissions) ? data.permissions : null,
        credential: credential,
        mustChangePassword: !!data.mustChangePassword,
        lastLoginAt: null,
        failedAttempts: 0
      };
      return DB.put('users', user);
    });
  };

  Auth.setPassword = function (userId, newPassword) {
    var user = DB.get('users', userId);
    if (!user) return Promise.reject(new Error('User not found.'));
    if (!newPassword || String(newPassword).length < 8) {
      return Promise.reject(new Error('The password must be at least 8 characters long.'));
    }
    return Auth.hashPassword(String(newPassword)).then(function (credential) {
      user.credential = credential;
      user.mustChangePassword = false;
      return DB.put('users', user);
    }).then(function (u) {
      GOMS.Audit.log('password.change', 'users', u.id, 'Password changed for ' + u.username);
      return u;
    });
  };

  /* =======================================================================
   * Session handling
   * ===================================================================== */

  var session = null;
  var idleTimer = null;

  function timeoutMinutes() {
    var s = DB.settings();
    var m = s.security && Number(s.security.sessionTimeoutMinutes);
    return isFinite(m) && m > 0 ? m : 30;
  }

  function writeSession() {
    try {
      if (session) global.localStorage.setItem(SESSION_KEY, JSON.stringify(session));
      else global.localStorage.removeItem(SESSION_KEY);
    } catch (e) { /* storage may be unavailable; session then lives in memory */ }
  }

  Auth.currentUser = function () {
    if (!session) return null;
    return DB.get('users', session.userId);
  };

  Auth.session = function () { return session; };

  /** Restore a session saved before a page refresh, if it has not expired. */
  Auth.restoreSession = function () {
    try {
      var raw = global.localStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      var saved = JSON.parse(raw);
      if (!saved || !saved.userId) return null;
      var user = DB.get('users', saved.userId);
      if (!user || user.status !== 'active') { Auth.clearSession(); return null; }
      var idleMs = Date.now() - new Date(saved.lastActivity).getTime();
      if (!isFinite(idleMs) || idleMs > timeoutMinutes() * 60000) { Auth.clearSession(); return null; }
      session = saved;
      Auth.touch();
      return user;
    } catch (err) {
      U.logError('auth.restore', err);
      return null;
    }
  };

  Auth.login = function (username, password) {
    var uname = String(username || '').trim().toLowerCase();
    var user = DB.find('users', function (u) { return u.username === uname; });
    if (!user) {
      // Same message whether the user exists or not.
      return Promise.resolve({ ok: false, message: 'Incorrect username or password.' });
    }
    if (user.status !== 'active') {
      return Promise.resolve({ ok: false, message: 'This account has been disabled. Contact an administrator.' });
    }
    return Auth.verifyPassword(String(password || ''), user.credential).then(function (valid) {
      if (!valid) {
        user.failedAttempts = (user.failedAttempts || 0) + 1;
        DB.put('users', user);
        GOMS.Audit.log('login.failed', 'users', user.id, 'Failed sign-in attempt for ' + user.username);
        return { ok: false, message: 'Incorrect username or password.' };
      }
      user.failedAttempts = 0;
      user.lastLoginAt = U.Dates.now();
      DB.put('users', user);
      session = { userId: user.id, startedAt: U.Dates.now(), lastActivity: U.Dates.now() };
      writeSession();
      Auth.startIdleWatch();
      GOMS.Audit.log('login', 'users', user.id, user.fullName + ' signed in');
      return { ok: true, user: user };
    });
  };

  Auth.logout = function (reason) {
    var user = Auth.currentUser();
    if (user) {
      GOMS.Audit.log('logout', 'users', user.id,
        user.fullName + ' signed out' + (reason ? ' (' + reason + ')' : ''));
    }
    Auth.clearSession();
  };

  Auth.clearSession = function () {
    session = null;
    writeSession();
    if (idleTimer) { clearInterval(idleTimer); idleTimer = null; }
  };

  /** Record activity so the idle timer restarts. */
  Auth.touch = function () {
    if (!session) return;
    session.lastActivity = U.Dates.now();
    writeSession();
  };

  Auth.idleSecondsRemaining = function () {
    if (!session) return 0;
    var elapsed = (Date.now() - new Date(session.lastActivity).getTime()) / 1000;
    return Math.max(0, Math.round(timeoutMinutes() * 60 - elapsed));
  };

  Auth.startIdleWatch = function () {
    if (idleTimer) clearInterval(idleTimer);
    idleTimer = setInterval(function () {
      if (!session) return;
      if (Auth.idleSecondsRemaining() <= 0) {
        Auth.logout('session timeout');
        if (GOMS.App && GOMS.App.showLogin) {
          GOMS.App.showLogin('Your session ended after a period of inactivity. Please sign in again.');
        }
      }
    }, 15000);

    var touch = U.debounce(Auth.touch, 5000);
    ['click', 'keydown', 'pointerdown', 'scroll'].forEach(function (ev) {
      document.addEventListener(ev, touch, { passive: true });
    });
  };

  GOMS.Auth = Auth;
})(window);
