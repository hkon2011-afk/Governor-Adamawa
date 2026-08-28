# Government Operations Management System

A professional, offline-capable administrative and financial operations
management system for a government or public-sector office. It runs
entirely in the browser — no server, no build step, no external services.

---

## 1. Running it locally

There is nothing to install and nothing to build.

1. Copy the `government-operations/` folder onto the computer that will use it.
2. Open `index.html` in a modern browser (Chrome, Edge, or Firefox — desktop
   is the primary target; tablet and phone are supported for lighter use).
3. That's it. The application boots, creates its local database, and shows
   the first-time setup screen.

**Serving over HTTP instead of `file://`.** Everything works when you open
`index.html` directly from disk. If your browser's Private Browsing / strict
mode denies `file://` pages access to IndexedDB, the app automatically falls
back to `localStorage` (a banner tells you when this happens — see
[§5](#5-storage-architecture)). For the smoothest experience, or when
distributing to several machines, serve the folder with any static file
server, e.g.:

```bash
cd government-operations
python3 -m http.server 8000
# then open http://localhost:8000/
```

No Node.js, npm install, bundler, or internet connection is required at any
point. The application loads zero third-party libraries — even the charts
are drawn with hand-written `<canvas>` code — so it keeps working with no
network access after the first load.

---

## 2. First run and default sign-in

On first launch you'll see a **setup screen**, not a login screen, because
the database is empty. It asks for:

- Organisation name and department
- Administrator's full name, username and password
- Currency and financial year
- An optional logo (used on every printed document)

Submitting this form creates the **first administrator account** (role
`admin`, full permissions) and signs you in immediately. There is no
hard-coded default password — you choose the administrator's credentials
during setup.

**To explore without entering real data**, click **"Load demonstration
data"** on the login screen (before setup) or from the user menu after
signing in. This generates a full year of fictional accounts, transactions,
memos, correspondence, staff, vendors, assets, inventory, meetings and
tasks, plus three extra demo accounts (`finance`, `records`, `manager`, all
with password `demo1234`) so you can see each role's view. Everything it
creates is clearly fictional — no real names or data.

---

## 3. File / folder structure

```text
government-operations/
├── index.html          Application shell: all screens, the app is a single page
├── README.md            This file
├── css/
│   └── styles.css       All styling, including the A4 print stylesheet
└── js/
    ├── utils.js          DOM helpers, HTML escaping, money (integer minor-unit
    │                     arithmetic), dates, validation, CSV/file helpers
    ├── database.js        IndexedDB persistence (localStorage fallback),
    │                     document numbering, audit log storage, backup/restore
    ├── auth.js            Password hashing (PBKDF2), sessions, roles & permissions
    ├── charts.js           Dependency-free <canvas> charting (bar/line/doughnut)
    ├── ui.js               Reusable components: modals, forms, data tables, toasts
    ├── finance.js           Accounts, income, expenses, payments, receipts, budgets
    ├── memos.js             Document builder (Doc), memos, document generator
    ├── records.js            Correspondence, records archive, staff, vendors,
    │                     assets, inventory, meetings, tasks
    ├── reports.js            The reporting suite (financial + administrative)
    ├── settings.js           Settings, categories, users & roles, audit log,
    │                     backup/restore UI
    ├── demo.js               Optional fictional demonstration data generator
    └── app.js                Boot sequence, routing, dashboard, navigation,
                          notifications, global search
```

Scripts are loaded as plain `<script>` tags in dependency order (see the
bottom of `index.html`) — there are no ES modules, so the page can be opened
directly from disk without CORS restrictions, and no bundler is needed. Every
file attaches its exports to a single global namespace, `window.GOMS`
(`GOMS.DB`, `GOMS.Auth`, `GOMS.Finance`, `GOMS.UI`, and so on), which keeps
the "single file per concern" structure while still behaving like one
cohesive application.

---

## 4. Why this architecture (not a bigger framework)

The brief asked for something that works offline, needs no build step, and
is easy to install on an ordinary computer. A framework (React, Vue, a
bundler) would add a build pipeline and a dependency tree that contradicts
"open `index.html` and it works." Plain, modular ES6+ JavaScript with a
small in-house component library (`ui.js`) gives the same practical
benefits — reusable forms, tables, modals — without that cost. The trade-off
is more hand-written plumbing in `ui.js`; that plumbing is deliberately kept
small and is used *everywhere*, so behaviour (validation, search, sorting,
paging, printing) is consistent across all twenty-plus modules rather than
reimplemented per screen.

---

## 5. Storage architecture

All data lives in **IndexedDB**, one object store per record type
(accounts, transactions, memos, staff, and so on — 24 stores in total). At
boot, the entire database is loaded into an in-memory cache
(`GOMS.DB.cache`), so every screen reads synchronously and instantly; writes
update the cache immediately and persist to IndexedDB in the background.
This is what makes "record an expense → dashboard updates" feel immediate
everywhere in the app.

If IndexedDB is unavailable (some browsers restrict it for pages opened
directly from `file://`), the app automatically falls back to
**`localStorage`**, and if that too is unavailable, to **in-memory only**
(a clear warning is shown, since nothing survives a refresh in that mode).
You can check which backend is active at any time in **Settings → Backup
and restore → Storage backend**.

**Money.** Every amount is stored as an *integer number of minor units*
(pence/cents) — never a floating-point decimal — so repeated additions and
subtractions can never accumulate rounding error. Conversion to a decimal
happens only when displaying or exporting a value (`utils.js`, the `Money`
helpers).

**Document numbers** (`MEMO-2026-0001`, `EXP-2026-0001`, …) come from
per-series, per-year counters stored in their own `counters` collection, so
numbers never repeat even after records are deleted, and administrators may
still override a generated number by hand (with a uniqueness check).

---

## 6. Backup and restore

**Backup** (Settings → Backup and restore → Export backup, or the user
menu) serialises the *entire* database — every collection, including users,
settings, and the audit log — into one JSON file with a manifest
(`application`, `exportedAt`, `exportedBy`, per-collection counts). Download
it and store it somewhere safe (a USB drive, a shared drive, etc.) — nothing
is uploaded anywhere.

**Restore** (administrators only) asks you to choose that JSON file. Before
touching anything, it:

1. **Validates the structure** — rejects files that aren't a recognised
   backup, that are missing a `data` section, or that contain zero user
   accounts (which would lock everyone out).
2. **Shows a warning and requires explicit confirmation.**
3. **Downloads a safety copy of the current data first**, automatically,
   before replacing anything.
4. Only then replaces every collection and signs you out (since the
   restored file may contain different user accounts / passwords).

Restoring never happens silently — there is always a warning, a
confirmation, and an automatic safety copy first.

---

## 7. Roles and permissions

Five built-in roles (Administrator, Finance Officer, Records Officer,
Manager, Standard User) each carry a sensible default permission set, and an
administrator can further customise permissions **per individual user** in
**Users & Roles** (a full module × action grid: view / create / edit /
delete / approve / print / export / manage). The sidebar, every button, and
every route (`#/module`) check permissions — a user without access to a
module cannot navigate to it even by typing the URL fragment directly.

---

## 8. Printing

Every printable document (memos, letters, receipts, payment vouchers,
account statements, reports, registers, meeting minutes) is built by one
shared function, `GOMS.Doc.render()`, which produces the same A4 letterhead,
signature blocks and footer every time. Printing works by moving that markup
into a hidden `#print-root` and toggling a `.is-printing` class on `<body>`;
the `@media print` rules in `styles.css` then hide the entire application
shell (sidebar, top bar, buttons, filters) so only the document itself
reaches paper. "Export PDF" simply opens the same print dialog and points
you to "Save as PDF" — this avoids bundling a PDF-generation library while
still producing a proper vector PDF via the browser's own print engine.

---

## 9. Known limitations

Please read this section before relying on the system for real records.

- **This is a local, single-browser application, not a multi-user server
  system.** Every user signs in on the *same* browser storage. There is no
  network layer, no central database, and no way for two people on two
  computers to see the same live data unless you manually export/import
  backups between them.
- **Data lives in the browser profile on one computer.** Clearing browser
  data, using a different browser/profile, or reinstalling the OS will
  remove it unless a backup was exported first.
- **Anyone with access to that computer/profile can read the underlying
  database.** Password hashing (PBKDF2-HMAC-SHA-256, or an in-house
  iterated-SHA-256 fallback where Web Crypto is unavailable) protects
  *login credentials*, but it does not encrypt the stored records
  themselves — this is a browser storage engine, not an encrypted vault.
- **Session/idle timeout, permission checks and audit logging are enforced
  in client-side JavaScript.** A sufficiently technical user with local
  access to the browser's developer tools could bypass them. This is
  normal for any purely client-side application and is not a defect
  specific to this build.
- **No server-side validation exists**, because there is no server.
  Referential integrity (e.g. "this vendor is used by 3 expenses") is
  enforced by the application logic, not by a database engine.
- This system is **not government-certified, not independently security
  audited, and not represented as production-secure**. It is a genuinely
  functional, data-driven administrative tool suitable for a single office
  on a single trusted computer, for training, for a pilot, or as a
  foundation to build on — not a drop-in replacement for an authenticated
  multi-user government IT system.

---

## 10. Recommended next steps for production / multi-user deployment

To turn this into a secure, multi-user, official deployment, the
recommended path is:

1. **Add a real backend and database.** Keep the same data model
   (`js/database.js`'s collections map almost directly onto tables/documents)
   but move storage to a server-side database (PostgreSQL, etc.) behind an
   authenticated API.
2. **Move authentication server-side.** Verify passwords and issue signed
   session tokens (e.g. JWT) from the server; never trust a client-only
   session for access control.
3. **Enforce permissions on the server**, not only in the UI — treat every
   client-side permission check in `auth.js` as a UX convenience, and
   duplicate the real check in the API.
4. **Use HTTPS/TLS in transit**, and consider encryption at rest for the
   database.
5. **Centralise the audit log** on the server so it cannot be altered from
   any client, and consider write-once storage or periodic export/sealing.
6. **Add real-time sync** (websockets or polling) so multiple simultaneous
   users see consistent data, replacing the "one browser, one dataset"
   model.
7. **Formal security review and penetration testing** before handling
   sensitive official records at scale.

The application's module boundaries (`GOMS.Finance`, `GOMS.Auth`,
`GOMS.DB`, etc.) are written so that `database.js` and `auth.js` are the
only files that would need to change to talk to a real backend instead of
IndexedDB — the UI and business-logic modules call generic methods like
`DB.put(...)`, `DB.get(...)`, `Auth.can(...)` rather than talking to
IndexedDB directly, which should make that migration tractable.

---

## 11. Quick tour of what's implemented

Every item from the brief is implemented as a real, working feature (not a
placeholder): memos with the government template and print preview; a
document generator for letters/notices/circulars/minutes/requisitions/
approvals/certificates/reports; multi-account finance with income, expenses,
payments (Draft → Submitted → Under Review → Approved → Rejected → Paid →
Cancelled, with duplicate-posting protection and an optional automatic
expense on payment), receipts, budgets with configurable warning thresholds,
vendors with transaction history; incoming/outgoing correspondence; a
records archive with retention/classification; staff directory; assets;
inventory with stock receive/issue/adjust and low-stock alerts; meetings
with minutes and action items that can become tasks; a task tracker with
overdue highlighting; a full reporting suite (financial + administrative)
with filtering, CSV/JSON export and A4 printing; an account statement with a
running balance; account reconciliation against an external balance;
role-based permissions; an append-only audit log; global search across every
module; in-app notifications (budget/stock/approval/overdue/backup); JSON
backup and restore with validation and an automatic safety copy; and a
first-run setup wizard. All financial figures — dashboard cards, reports,
statements, budget utilisation — are computed live from the same stored
transactions; nothing is hard-coded or duplicated per screen.
