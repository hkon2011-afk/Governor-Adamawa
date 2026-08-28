/* ==========================================================================
 * ui.js — reusable interface components.
 *
 * Every module in the application builds its screens from these primitives,
 * which is what keeps behaviour (validation, sorting, paging, exporting,
 * confirmation, printing, accessibility) identical everywhere.
 *
 *   UI.toast          transient status message
 *   UI.modal          generic dialog with focus trapping
 *   UI.confirm        confirmation dialog (replaces window.confirm)
 *   UI.formModal      declarative form dialog with validation
 *   UI.dataTable      searchable, sortable, filterable, paginated table
 *   UI.detail         read-only record view
 *   UI.printHTML      send generated markup to the printer
 *   UI.previewDocument  on-screen A4 preview with Print / PDF actions
 * ========================================================================== */
(function (global) {
  'use strict';

  var GOMS = global.GOMS = global.GOMS || {};
  var U = GOMS.Utils;
  var M = U.Money, D = U.Dates;
  var UI = {};

  /* ========================================================== TOASTS ==== */

  UI.toast = function (message, type, title, ms) {
    var root = document.getElementById('toast-root');
    if (!root) return;
    var node = U.el('div', { class: 'toast ' + (type || 'info') }, [
      U.el('div', { class: 'toast-msg' }, [
        title ? U.el('strong', { text: title }) : null,
        U.el('span', { text: message })
      ]),
      U.el('button', {
        class: 'toast-close', type: 'button', 'aria-label': 'Dismiss notification',
        html: '&times;', onclick: function () { node.remove(); }
      })
    ]);
    root.appendChild(node);
    setTimeout(function () { if (node.parentNode) node.remove(); }, ms || (type === 'error' ? 8000 : 4200));
    return node;
  };

  UI.success = function (msg, title) { return UI.toast(msg, 'ok', title || 'Saved'); };
  UI.error = function (msg, title) { return UI.toast(msg, 'error', title || 'Error'); };
  UI.warn = function (msg, title) { return UI.toast(msg, 'warn', title || 'Attention'); };

  /* ========================================================== MODALS ==== */

  var openModals = [];

  function focusables(root) {
    return U.$$('a[href],button:not([disabled]),input:not([disabled]):not([type=hidden]),' +
      'select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])', root)
      .filter(function (n) { return n.offsetParent !== null || n === document.activeElement; });
  }

  /**
   * Open a dialog. Returns a handle with { close(), el, body, setBusy() }.
   * options: { title, subtitle, body, footer, size, dismissible, onClose }
   */
  UI.modal = function (options) {
    options = options || {};
    var previousFocus = document.activeElement;

    var body = U.el('div', { class: 'modal-body' + (options.flush ? ' flush' : '') });
    if (options.body) {
      if (typeof options.body === 'string') body.innerHTML = options.body;
      else U.append(body, options.body);
    }

    var titleId = U.uid('mt');
    var head = U.el('div', { class: 'modal-head' }, [
      U.el('div', {}, [
        U.el('h2', { id: titleId, text: options.title || '' }),
        options.subtitle ? U.el('p', { class: 'sub', text: options.subtitle }) : null
      ]),
      U.el('button', {
        class: 'icon-btn', type: 'button', 'aria-label': 'Close dialog', html: '&times;',
        onclick: function () { handle.close(); }
      })
    ]);

    var foot = null;
    if (options.footer && options.footer.length) {
      foot = U.el('div', { class: 'modal-foot' });
      U.append(foot, options.footer);
    }

    var panel = U.el('div', {
      class: 'modal ' + (options.size ? 'modal-' + options.size : ''),
      role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId
    }, [head, body, foot]);

    var backdrop = U.el('div', { class: 'modal-backdrop' }, [panel]);

    backdrop.addEventListener('mousedown', function (ev) {
      if (ev.target === backdrop && options.dismissible !== false) handle.close();
    });

    function onKey(ev) {
      if (ev.key === 'Escape' && options.dismissible !== false) {
        ev.stopPropagation();
        handle.close();
      } else if (ev.key === 'Tab') {
        var items = focusables(panel);
        if (!items.length) return;
        var first = items[0], last = items[items.length - 1];
        if (ev.shiftKey && document.activeElement === first) { ev.preventDefault(); last.focus(); }
        else if (!ev.shiftKey && document.activeElement === last) { ev.preventDefault(); first.focus(); }
      }
    }
    backdrop.addEventListener('keydown', onKey);

    var handle = {
      el: backdrop,
      panel: panel,
      body: body,
      foot: foot,
      closed: false,
      close: function () {
        if (handle.closed) return;
        handle.closed = true;
        backdrop.remove();
        openModals = openModals.filter(function (m) { return m !== handle; });
        if (!openModals.length) document.body.style.overflow = '';
        if (previousFocus && previousFocus.focus) { try { previousFocus.focus(); } catch (e) {} }
        if (options.onClose) options.onClose();
      },
      setBusy: function (busy, label) {
        U.$$('button', foot || panel).forEach(function (b) { b.disabled = !!busy; });
        var submit = U.$('button[type=submit]', panel);
        if (submit && label) {
          if (busy) { submit.dataset.prev = submit.textContent; submit.textContent = label; }
          else if (submit.dataset.prev) submit.textContent = submit.dataset.prev;
        }
      }
    };

    document.getElementById('modal-root').appendChild(backdrop);
    document.body.style.overflow = 'hidden';
    openModals.push(handle);

    setTimeout(function () {
      var target = U.$('[data-autofocus]', panel) || focusables(body)[0] || focusables(panel)[0];
      if (target) target.focus();
    }, 30);

    return handle;
  };

  /**
   * Confirmation dialog. Resolves true/false. Used for every destructive action.
   */
  UI.confirm = function (options) {
    options = options || {};
    return new Promise(function (resolve) {
      var settled = false;
      function finish(value) {
        if (settled) return;
        settled = true;
        modal.close();
        resolve(value);
      }
      var content = U.el('div', {}, [
        U.el('p', { text: options.message || 'Are you sure?' }),
        options.detail ? U.el('p', { class: 'muted small', text: options.detail }) : null,
        options.warning ? U.el('p', { class: 'notice notice-warn', text: options.warning }) : null
      ]);
      var modal = UI.modal({
        title: options.title || 'Please confirm',
        size: 'sm',
        body: content,
        onClose: function () { finish(false); },
        footer: [
          U.el('button', {
            class: 'btn', type: 'button', text: options.cancelLabel || 'Cancel',
            onclick: function () { finish(false); }
          }),
          U.el('button', {
            class: 'btn ' + (options.danger === false ? 'btn-primary' : 'btn-danger'),
            type: 'button', 'data-autofocus': '', text: options.confirmLabel || 'Confirm',
            onclick: function () { finish(true); }
          })
        ]
      });
    });
  };

  UI.confirmDelete = function (what, extra) {
    return UI.confirm({
      title: 'Delete ' + what + '?',
      message: 'Are you sure you want to delete this ' + what + '? This action cannot be easily undone.',
      detail: extra || 'A record of the deletion will be kept in the audit log.',
      confirmLabel: 'Delete permanently'
    });
  };

  /* ============================================================ FORMS === */

  function fieldId(name) { return 'fld_' + name + '_' + Math.random().toString(36).slice(2, 7); }

  /**
   * Build one form control. Returns { wrap, input, spec, read(), setError() }.
   */
  function buildField(spec, value) {
    var id = fieldId(spec.name || 'x');
    var errId = id + '_err';
    var helpId = id + '_help';
    var input;

    if (spec.type === 'section') {
      var fs = U.el('fieldset', { class: 'field-section' }, [U.el('legend', { text: spec.label })]);
      return { wrap: fs, input: null, spec: spec, read: function () { return undefined; }, setError: function () {} };
    }

    if (spec.type === 'static') {
      var st = U.el('div', { class: 'field' + (spec.full ? ' field-full' : '') }, [
        U.el('span', { class: 'lbl', text: spec.label }),
        U.el('div', { class: spec.mono ? 'mono' : '', text: value === undefined || value === null || value === '' ? '—' : String(value) }),
        spec.help ? U.el('p', { class: 'field-hint', text: spec.help }) : null
      ]);
      return { wrap: st, input: null, spec: spec, read: function () { return value; }, setError: function () {} };
    }

    var label = U.el('label', { for: id }, [
      spec.label,
      spec.required ? U.el('span', { class: 'req', 'aria-hidden': 'true', text: ' *' }) : null
    ]);

    var described = [];
    if (spec.help) described.push(helpId);

    switch (spec.type) {
      case 'textarea':
        input = U.el('textarea', {
          id: id, name: spec.name, rows: spec.rows || 4,
          class: spec.tall ? 'tall' : '',
          placeholder: spec.placeholder || '', maxlength: spec.maxlength || 20000
        });
        input.value = value === undefined || value === null ? '' : String(value);
        break;
      case 'select':
        input = U.el('select', { id: id, name: spec.name });
        (spec.options || []).forEach(function (opt) {
          var o = typeof opt === 'object' ? opt : { value: opt, label: opt };
          input.appendChild(U.el('option', { value: o.value, text: o.label, disabled: !!o.disabled }));
        });
        if (spec.placeholder) {
          input.insertBefore(U.el('option', { value: '', text: spec.placeholder }), input.firstChild);
        }
        input.value = value === undefined || value === null ? '' : String(value);
        if (input.selectedIndex === -1) input.selectedIndex = 0;
        break;
      case 'checkbox':
        input = U.el('input', { id: id, name: spec.name, type: 'checkbox' });
        input.checked = !!value;
        break;
      case 'money':
        input = U.el('input', {
          id: id, name: spec.name, type: 'text', inputmode: 'decimal',
          placeholder: spec.placeholder || '0.00', autocomplete: 'off'
        });
        input.value = (value === undefined || value === null || value === '') ? '' : M.plain(value);
        break;
      case 'file':
        input = U.el('input', { id: id, name: spec.name, type: 'file', accept: spec.accept || '' });
        break;
      default:
        input = U.el('input', {
          id: id, name: spec.name, type: spec.type || 'text',
          placeholder: spec.placeholder || '',
          maxlength: spec.maxlength || (spec.type === 'text' ? 300 : null),
          min: spec.min, max: spec.max, step: spec.step,
          autocomplete: spec.autocomplete || 'off'
        });
        input.value = value === undefined || value === null ? '' : String(value);
    }

    if (spec.readonly) input.readOnly = true;
    if (spec.disabled) input.disabled = true;
    if (spec.required) input.setAttribute('aria-required', 'true');
    input.setAttribute('aria-describedby', described.join(' '));

    var control = input;
    if (spec.type === 'money') {
      control = U.el('div', { class: 'money-input' }, [
        U.el('span', { class: 'cur', 'aria-hidden': 'true', text: M.config.symbol }),
        input
      ]);
    }

    var errNode = U.el('p', { class: 'field-error', id: errId, role: 'alert' });
    var wrap;
    if (spec.type === 'checkbox') {
      wrap = U.el('div', { class: 'field field-check' + (spec.full ? ' field-full' : '') }, [
        input, U.el('div', {}, [label, spec.help ? U.el('p', { class: 'field-hint', id: helpId, text: spec.help }) : null, errNode])
      ]);
    } else {
      wrap = U.el('div', { class: 'field' + (spec.full ? ' field-full' : '') }, [
        label, control,
        spec.help ? U.el('p', { class: 'field-hint', id: helpId, text: spec.help }) : null,
        errNode
      ]);
    }

    var fileState = { picked: null, existing: value || null };
    if (spec.type === 'file') {
      var info = U.el('div');
      wrap.appendChild(info);
      function renderFileInfo() {
        U.clear(info);
        var f = fileState.picked || fileState.existing;
        if (!f) return;
        info.appendChild(U.el('div', { class: 'attach-row' }, [
          U.el('span', { 'aria-hidden': 'true', text: '📎' }),
          U.el('span', { class: 'an', text: f.name + ' (' + U.formatBytes(f.size) + ')' }),
          U.el('button', {
            type: 'button', class: 'row-act danger', text: 'Remove',
            onclick: function () { fileState.picked = null; fileState.existing = null; input.value = ''; renderFileInfo(); }
          })
        ]));
      }
      input.addEventListener('change', function () {
        var file = input.files && input.files[0];
        if (!file) return;
        U.readFileAsDataURL(file, spec.maxSize || 2 * 1024 * 1024).then(function (result) {
          fileState.picked = result;
          renderFileInfo();
        }).catch(function (err) {
          input.value = '';
          errNode.textContent = err.message;
        });
      });
      renderFileInfo();
    }

    return {
      wrap: wrap,
      input: input,
      spec: spec,
      read: function () {
        if (spec.type === 'checkbox') return input.checked;
        if (spec.type === 'file') return fileState.picked || fileState.existing || null;
        if (spec.type === 'money') return M.toMinor(input.value.trim());
        if (spec.type === 'number') return input.value.trim() === '' ? null : Number(input.value);
        return U.sanitise(input.value, spec.maxlength || 20000);
      },
      raw: function () { return spec.type === 'checkbox' ? input.checked : input.value; },
      setError: function (message) {
        errNode.textContent = message || '';
        if (input) input.setAttribute('aria-invalid', message ? 'true' : 'false');
      },
      focus: function () { if (input) input.focus(); }
    };
  }

  function validateField(field, value, all) {
    var spec = field.spec;
    if (spec.type === 'section' || spec.type === 'static') return null;

    if (spec.required) {
      if (spec.type === 'money') {
        if (!M.isValid(value)) return 'Enter a valid amount.';
      } else if (spec.type === 'checkbox') {
        if (!value) return 'This must be ticked to continue.';
      } else if (spec.type === 'file') {
        if (!value) return 'A file is required.';
      } else if (spec.type === 'number') {
        if (value === null || !isFinite(value)) return 'Enter a valid number.';
      } else if (!U.Validate.required(value)) {
        return 'This field is required.';
      }
    }

    if (spec.type === 'money' && field.raw().trim() !== '' && !M.isValid(value)) {
      return 'That is not a valid amount.';
    }
    if (spec.type === 'money' && M.isValid(value)) {
      if (spec.positive && value <= 0) return 'The amount must be greater than zero.';
      if (spec.nonNegative && value < 0) return 'The amount cannot be negative.';
      if (spec.maxMinor !== undefined && value > spec.maxMinor) {
        return 'The amount cannot exceed ' + M.format(spec.maxMinor) + '.';
      }
    }
    if (spec.type === 'number' && value !== null) {
      if (!isFinite(value)) return 'Enter a valid number.';
      if (spec.min !== undefined && value < Number(spec.min)) return 'The minimum is ' + spec.min + '.';
      if (spec.max !== undefined && value > Number(spec.max)) return 'The maximum is ' + spec.max + '.';
      if (spec.integer && Math.floor(value) !== value) return 'Enter a whole number.';
    }
    if (spec.type === 'date' && value && !D.isValidISO(value)) return 'Enter a valid date.';
    if (spec.type === 'date' && value && spec.notFuture && value > D.today()) return 'The date cannot be in the future.';
    if (spec.type === 'email' && value && !U.Validate.email(value)) return 'Enter a valid email address.';
    if (spec.type === 'tel' && value && !U.Validate.phone(value)) return 'Enter a valid telephone number.';
    if (spec.minlength && value && String(value).length < spec.minlength) {
      return 'Enter at least ' + spec.minlength + ' characters.';
    }
    if (typeof spec.validate === 'function') return spec.validate(value, all) || null;
    return null;
  }

  /**
   * Declarative form dialog.
   * options: { title, subtitle, fields[], values{}, submitLabel, size, columns,
   *            onSubmit(values) -> Promise, extraFooter[], notice }
   * Resolves with the submitted values, or null when cancelled.
   */
  UI.formModal = function (options) {
    options = options || {};
    var values = options.values || {};
    var fields = (options.fields || []).filter(Boolean);

    return new Promise(function (resolve) {
      var built = [];
      var grid = U.el('div', { class: 'form-grid' + (options.columns === 3 ? ' form-grid-3' : (options.columns === 1 ? ' form-grid-1' : '')) });
      if (options.columns === 1) grid.style.gridTemplateColumns = '1fr';

      fields.forEach(function (spec) {
        var f = buildField(spec, values[spec.name] !== undefined ? values[spec.name] : spec.value);
        built.push(f);
        grid.appendChild(f.wrap);
      });

      var formError = U.el('p', { class: 'field-error form-error', role: 'alert' });
      var form = U.el('form', { novalidate: true, autocomplete: 'off' }, [
        options.notice ? U.el('p', { class: 'notice notice-info', text: options.notice }) : null,
        grid,
        formError
      ]);

      var submitted = false;

      function collect() {
        var out = {};
        built.forEach(function (f) {
          if (f.spec.type === 'section' || f.spec.type === 'static') return;
          out[f.spec.name] = f.read();
        });
        return out;
      }

      function runValidation() {
        var all = collect();
        var firstBad = null;
        built.forEach(function (f) {
          if (f.spec.type === 'section' || f.spec.type === 'static') return;
          var msg = validateField(f, all[f.spec.name], all);
          f.setError(msg);
          if (msg && !firstBad) firstBad = f;
        });
        return { ok: !firstBad, values: all, firstBad: firstBad };
      }

      form.addEventListener('submit', function (ev) {
        ev.preventDefault();
        if (submitted) return;
        formError.textContent = '';
        var result = runValidation();
        if (!result.ok) {
          formError.textContent = 'Please correct the highlighted fields.';
          if (result.firstBad) result.firstBad.focus();
          return;
        }
        if (!options.onSubmit) { submitted = true; modal.close(); resolve(result.values); return; }

        submitted = true;
        modal.setBusy(true, 'Saving…');
        Promise.resolve()
          .then(function () { return options.onSubmit(result.values, { modal: modal }); })
          .then(function (outcome) {
            if (outcome === false) {           // handler vetoed; keep dialog open
              submitted = false;
              modal.setBusy(false);
              return;
            }
            modal.close();
            resolve(result.values);
          })
          .catch(function (err) {
            // A rejected save is usually a validation message meant for the user.
            // Only genuine programming faults belong in the diagnostics error log.
            if (err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError) {
              U.logError('form.submit', err);
            } else if (global.console && console.warn) {
              console.warn('[GOMS:form] ' + (err && err.message));
            }
            submitted = false;
            modal.setBusy(false);
            formError.textContent = err && err.message ? err.message : 'The record could not be saved.';
          });
      });

      var footer = [];
      (options.extraFooter || []).forEach(function (b) { footer.push(b); });
      footer.push(U.el('span', { class: 'spacer' }));
      footer.push(U.el('button', {
        class: 'btn', type: 'button', text: options.cancelLabel || 'Cancel',
        onclick: function () { modal.close(); }
      }));
      if (options.showReset) {
        footer.push(U.el('button', {
          class: 'btn', type: 'button', text: 'Reset',
          onclick: function () {
            built.forEach(function (f) {
              if (!f.input) return;
              var initial = values[f.spec.name] !== undefined ? values[f.spec.name] : f.spec.value;
              if (f.spec.type === 'checkbox') f.input.checked = !!initial;
              else if (f.spec.type === 'money') f.input.value = M.isValid(initial) ? M.plain(initial) : '';
              else f.input.value = initial === undefined || initial === null ? '' : String(initial);
              f.setError('');
            });
          }
        }));
      }
      footer.push(U.el('button', {
        class: 'btn btn-primary', type: 'submit', text: options.submitLabel || 'Save',
        onclick: function () { form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event('submit', { cancelable: true })); }
      }));

      var modal = UI.modal({
        title: options.title,
        subtitle: options.subtitle,
        size: options.size || 'lg',
        body: form,
        footer: footer,
        dismissible: options.dismissible,
        onClose: function () { if (!submitted) resolve(null); }
      });
    });
  };

  /* ======================================================= DATA TABLE === */

  var tableState = {};

  /**
   * Build a full-featured table.
   * config = {
   *   id, columns[{key,label,value(row),html(row),node(row),sortable,sortValue(row),
   *                align,csv(row),width,hide}],
   *   rows[], searchFields[keys|fn], filters[{key,label,options,match(row,value)}],
   *   pageSize, sort{key,dir}, rowActions[{label,title,onClick,perm,danger,when(row)}],
   *   onRowClick(row), empty{title,message,actionLabel,onAction,icon},
   *   toolbar[nodes], footer(rowsAfterFilter) -> [cells], exportName, stackable,
   *   rowClass(row), summary(rowsAfterFilter) -> node
   * }
   */
  UI.dataTable = function (config) {
    var id = config.id || 'tbl';
    var state = tableState[id] = tableState[id] || {
      search: '', sort: config.sort || null, page: 1,
      pageSize: config.pageSize || 15, filters: {}
    };
    if (config.sort && !state.sort) state.sort = config.sort;

    var container = U.el('div', { class: 'panel' });

    /* ---- toolbar ---- */
    var toolbar = U.el('div', { class: 'table-toolbar' });
    var searchWrap = U.el('div', { class: 'table-search' }, [
      U.el('span', { class: 'gs-icon', 'aria-hidden': 'true', html: '&#9906;' })
    ]);
    var searchInput = U.el('input', {
      type: 'search', value: state.search, 'aria-label': 'Search ' + (config.title || 'records'),
      placeholder: config.searchPlaceholder || 'Search…'
    });
    searchInput.addEventListener('input', U.debounce(function () {
      state.search = searchInput.value;
      state.page = 1;
      redraw();
    }, 180));
    searchWrap.appendChild(searchInput);
    toolbar.appendChild(searchWrap);

    (config.filters || []).forEach(function (filter) {
      var sel = U.el('select', { 'aria-label': filter.label });
      var opts = [{ value: '', label: filter.allLabel || ('All ' + filter.label.toLowerCase()) }]
        .concat(filter.options || []);
      opts.forEach(function (o) {
        var opt = typeof o === 'object' ? o : { value: o, label: o };
        sel.appendChild(U.el('option', { value: opt.value, text: opt.label }));
      });
      sel.value = state.filters[filter.key] || '';
      sel.addEventListener('change', function () {
        state.filters[filter.key] = sel.value;
        state.page = 1;
        redraw();
      });
      toolbar.appendChild(U.el('div', { class: 'table-filter' }, [
        U.el('label', { text: filter.label }), sel
      ]));
    });

    var tools = U.el('div', { class: 'table-tools' });
    (config.toolbar || []).forEach(function (node) { if (node) tools.appendChild(node); });

    if (config.exportName) {
      tools.appendChild(U.el('button', {
        class: 'btn btn-sm', type: 'button', text: 'CSV',
        title: 'Export the filtered rows to a CSV file',
        onclick: function () {
          var rows = applyAll();
          var cols = config.columns.filter(function (c) { return c.key !== '_actions'; });
          U.exportCSV(config.exportName + '-' + D.today() + '.csv', cols.map(function (c) {
            return {
              label: c.label,
              csv: c.csv || function (row) {
                if (c.value) { var v = c.value(row); return typeof v === 'object' ? '' : v; }
                return row[c.key];
              }
            };
          }), rows);
          UI.success(U.pluralise(rows.length, 'row') + ' exported to CSV.', 'Export complete');
          if (GOMS.Audit) GOMS.Audit.log('export', config.module || id, '', 'Exported ' + rows.length + ' rows to CSV');
        }
      }));
      tools.appendChild(U.el('button', {
        class: 'btn btn-sm', type: 'button', text: 'JSON',
        title: 'Export the filtered rows to a JSON file',
        onclick: function () {
          var rows = applyAll();
          U.exportJSON(config.exportName + '-' + D.today() + '.json', rows);
          UI.success(U.pluralise(rows.length, 'record') + ' exported to JSON.', 'Export complete');
          if (GOMS.Audit) GOMS.Audit.log('export', config.module || id, '', 'Exported ' + rows.length + ' records to JSON');
        }
      }));
    }
    if (config.onPrint) {
      tools.appendChild(U.el('button', {
        class: 'btn btn-sm', type: 'button', text: 'Print',
        onclick: function () { config.onPrint(applyAll()); }
      }));
    }
    if (tools.childNodes.length) toolbar.appendChild(tools);
    container.appendChild(toolbar);

    var summaryHost = U.el('div');
    container.appendChild(summaryHost);

    var scroll = U.el('div', { class: 'table-scroll' });
    container.appendChild(scroll);
    var footHost = U.el('div');
    container.appendChild(footHost);

    /* ---- data pipeline ---- */
    function searchRow(row) {
      if (!state.search) return true;
      var fields = config.searchFields || config.columns.map(function (c) { return c.key; });
      return fields.some(function (f) {
        var v = typeof f === 'function' ? f(row) : row[f];
        return U.matches(v, state.search);
      });
    }

    function filterRow(row) {
      return (config.filters || []).every(function (filter) {
        var v = state.filters[filter.key];
        if (!v) return true;
        if (filter.match) return filter.match(row, v);
        return String(row[filter.key] === undefined ? '' : row[filter.key]) === v;
      });
    }

    function applyAll() {
      var rows = (config.rows || []).filter(function (r) { return searchRow(r) && filterRow(r); });
      if (state.sort && state.sort.key) {
        var col = config.columns.find(function (c) { return c.key === state.sort.key; });
        var pick = (col && col.sortValue) || function (row) { return row[state.sort.key]; };
        rows = U.sortBy(rows, pick, state.sort.dir);
      }
      return rows;
    }

    function redraw() {
      var rows = applyAll();
      U.clear(scroll); U.clear(footHost); U.clear(summaryHost);

      if (config.summary) {
        var s = config.summary(rows);
        if (s) summaryHost.appendChild(s);
      }

      if (!rows.length) {
        var isFiltered = state.search || Object.keys(state.filters).some(function (k) { return state.filters[k]; });
        scroll.appendChild(UI.empty(isFiltered ? {
          icon: '🔍',
          title: 'No matching records',
          message: 'No records match the current search or filters. Try clearing them.',
          actionLabel: 'Clear filters',
          onAction: function () {
            state.search = ''; state.filters = {}; searchInput.value = '';
            U.$$('select', toolbar).forEach(function (s2) { s2.value = ''; });
            redraw();
          }
        } : (config.empty || { title: 'Nothing here yet', message: 'No records have been created.' })));
        return;
      }

      var totalPages = Math.max(1, Math.ceil(rows.length / state.pageSize));
      if (state.page > totalPages) state.page = totalPages;
      var start = (state.page - 1) * state.pageSize;
      var pageRows = state.pageSize >= 100000 ? rows : rows.slice(start, start + state.pageSize);

      var table = U.el('table', { class: 'data-table' + (config.stackable === false ? '' : ' stackable') });
      var thead = U.el('thead');
      var htr = U.el('tr');
      config.columns.forEach(function (col) {
        if (col.hide) return;
        var th = U.el('th', {
          class: (col.align === 'right' ? 't-right ' : '') + (col.key === '_actions' ? 'cell-actions' : ''),
          scope: 'col', style: col.width ? { width: col.width } : null
        });
        if (col.sortable) {
          th.classList.add('sortable');
          th.tabIndex = 0;
          th.setAttribute('role', 'columnheader');
          var active = state.sort && state.sort.key === col.key;
          if (active) th.setAttribute('aria-sort', state.sort.dir === 'desc' ? 'descending' : 'ascending');
          th.innerHTML = U.esc(col.label) +
            '<span class="sort-ind" aria-hidden="true">' + (active ? (state.sort.dir === 'desc' ? '▼' : '▲') : '⇅') + '</span>';
          function toggle() {
            var dir = (state.sort && state.sort.key === col.key && state.sort.dir === 'asc') ? 'desc' : 'asc';
            state.sort = { key: col.key, dir: dir };
            redraw();
          }
          th.addEventListener('click', toggle);
          th.addEventListener('keydown', function (ev) {
            if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); toggle(); }
          });
        } else {
          th.textContent = col.label;
        }
        htr.appendChild(th);
      });
      thead.appendChild(htr);
      table.appendChild(thead);

      var tbody = U.el('tbody');
      pageRows.forEach(function (row) {
        var tr = U.el('tr', { class: config.rowClass ? config.rowClass(row) : '' });
        if (config.onRowClick) {
          tr.classList.add('row-click');
          tr.tabIndex = 0;
          tr.addEventListener('click', function (ev) {
            if (ev.target.closest('button')) return;
            config.onRowClick(row);
          });
          tr.addEventListener('keydown', function (ev) {
            if (ev.key === 'Enter') { ev.preventDefault(); config.onRowClick(row); }
          });
        }
        config.columns.forEach(function (col) {
          if (col.hide) return;
          var td = U.el('td', {
            class: (col.align === 'right' ? 't-right ' : '') + (col.key === '_actions' ? 'cell-actions' : '') + (col.class ? ' ' + col.class : ''),
            dataset: { label: col.label }
          });
          if (col.key === '_actions') {
            (config.rowActions || []).forEach(function (action) {
              if (action.when && !action.when(row)) return;
              if (action.perm && GOMS.Auth && !GOMS.Auth.can(action.perm)) return;
              td.appendChild(U.el('button', {
                class: 'row-act' + (action.danger ? ' danger' : ''),
                type: 'button', text: action.label, title: action.title || action.label,
                onclick: function (ev) { ev.stopPropagation(); action.onClick(row); }
              }));
            });
          } else if (col.node) {
            var n = col.node(row);
            if (n) td.appendChild(n);
          } else if (col.html) {
            td.innerHTML = col.html(row);
          } else {
            var v = col.value ? col.value(row) : row[col.key];
            td.textContent = (v === null || v === undefined || v === '') ? '—' : String(v);
          }
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);

      if (config.footer) {
        var cells = config.footer(rows);
        if (cells && cells.length) {
          var tfoot = U.el('tfoot');
          var ftr = U.el('tr');
          cells.forEach(function (c) {
            ftr.appendChild(U.el('td', {
              class: c.align === 'right' ? 't-right' : '',
              colspan: c.colspan || 1, text: c.text === undefined ? '' : c.text
            }));
          });
          tfoot.appendChild(ftr);
          table.appendChild(tfoot);
        }
      }

      scroll.appendChild(table);

      /* ---- pagination ---- */
      var foot = U.el('div', { class: 'table-foot' });
      foot.appendChild(U.el('div', {
        class: 'muted',
        text: rows.length === (config.rows || []).length
          ? U.pluralise(rows.length, 'record')
          : rows.length + ' of ' + (config.rows || []).length + ' records'
      }));

      if (totalPages > 1) {
        var pager = U.el('div', { class: 'pager', role: 'navigation', 'aria-label': 'Pagination' });
        function pageBtn(label, page, disabled, current) {
          return U.el('button', {
            type: 'button', text: label, disabled: disabled,
            'aria-current': current ? 'page' : null,
            'aria-label': typeof label === 'number' ? 'Page ' + label : label,
            onclick: function () { state.page = page; redraw(); scroll.scrollIntoView({ block: 'nearest' }); }
          });
        }
        pager.appendChild(pageBtn('‹', Math.max(1, state.page - 1), state.page === 1));
        var from = Math.max(1, state.page - 2), to = Math.min(totalPages, from + 4);
        from = Math.max(1, to - 4);
        if (from > 1) pager.appendChild(pageBtn(1, 1, false, state.page === 1));
        if (from > 2) pager.appendChild(U.el('span', { class: 'muted', text: '…' }));
        for (var p = from; p <= to; p++) pager.appendChild(pageBtn(p, p, false, p === state.page));
        if (to < totalPages - 1) pager.appendChild(U.el('span', { class: 'muted', text: '…' }));
        if (to < totalPages) pager.appendChild(pageBtn(totalPages, totalPages, false, state.page === totalPages));
        pager.appendChild(pageBtn('›', Math.min(totalPages, state.page + 1), state.page === totalPages));
        foot.appendChild(pager);
      }

      var sizeSel = U.el('select', { 'aria-label': 'Rows per page' });
      [10, 15, 25, 50, 100].forEach(function (n) {
        sizeSel.appendChild(U.el('option', { value: n, text: n }));
      });
      sizeSel.value = String(state.pageSize);
      sizeSel.addEventListener('change', function () {
        state.pageSize = Number(sizeSel.value); state.page = 1; redraw();
      });
      foot.appendChild(U.el('div', { class: 'page-size' }, [U.el('span', { text: 'Rows:' }), sizeSel]));
      footHost.appendChild(foot);
    }

    redraw();
    container.refresh = redraw;
    return container;
  };

  UI.resetTableState = function (id) { delete tableState[id]; };

  /* ====================================================== SMALL PIECES == */

  UI.empty = function (options) {
    options = options || {};
    return U.el('div', { class: 'empty' }, [
      U.el('div', { class: 'empty-ico', 'aria-hidden': 'true', text: options.icon || '📋' }),
      U.el('h3', { text: options.title || 'Nothing here yet' }),
      U.el('p', { text: options.message || '' }),
      options.actionLabel && options.onAction
        ? U.el('button', { class: 'btn btn-primary', type: 'button', text: options.actionLabel, onclick: options.onAction })
        : null
    ]);
  };

  var TONE_MAP = {
    draft: '', 'not started': '', pending: 'warn', submitted: 'info', 'under review': 'warn',
    reviewed: 'info', approved: 'ok', completed: 'ok', paid: 'ok', active: 'ok', received: 'info',
    dispatched: 'ok', delivered: 'ok', closed: '', archived: '', rejected: 'danger',
    cancelled: 'danger', void: 'danger', voided: 'danger', overdue: 'danger', disabled: 'danger',
    lost: 'danger', disposed: '', transferred: 'info', 'under maintenance': 'warn',
    'in progress': 'info', 'in review': 'warn', assigned: 'info', actioned: 'ok', posted: 'ok',
    'low stock': 'danger', 'out of stock': 'danger', 'in stock': 'ok', high: 'danger',
    urgent: 'danger', medium: 'warn', normal: '', low: '', routine: '', confidential: 'danger',
    restricted: 'warn', internal: 'info', public: 'ok', 'on leave': 'warn', suspended: 'danger',
    retired: '', resigned: '', destroyed: 'danger', open: 'info', scheduled: 'info', held: 'ok'
  };

  UI.badge = function (text, tone) {
    var t = tone === undefined ? TONE_MAP[String(text || '').toLowerCase()] : tone;
    return U.el('span', { class: 'badge' + (t ? ' badge-' + t : ''), text: text || '—' });
  };

  UI.badgeHTML = function (text, tone) {
    var t = tone === undefined ? TONE_MAP[String(text || '').toLowerCase()] : tone;
    return '<span class="badge' + (t ? ' badge-' + t : '') + '">' + U.esc(text || '—') + '</span>';
  };

  UI.money = function (minor, opts) {
    var m = M.safe(minor);
    return U.el('span', {
      class: 'num' + ((opts && opts.colour) ? (m < 0 ? ' neg' : (m > 0 ? ' pos' : '')) : ''),
      text: M.format(m, opts)
    });
  };

  UI.kpi = function (options) {
    var node = U.el(options.onClick ? 'button' : 'div', {
      class: 'kpi' + (options.tone ? ' tone-' + options.tone : ''),
      type: options.onClick ? 'button' : null,
      dataset: options.onClick ? {} : { static: '1' },
      onclick: options.onClick || null,
      title: options.title || (options.onClick ? 'Open module' : null)
    }, [
      U.el('span', { class: 'kpi-label', text: options.label }),
      U.el('span', { class: 'kpi-value', text: options.value }),
      options.note ? U.el('span', { class: 'kpi-note', text: options.note }) : null
    ]);
    return node;
  };

  UI.pageHeader = function (options) {
    var actions = U.el('div', { class: 'page-actions' });
    (options.actions || []).forEach(function (a) { if (a) actions.appendChild(a); });
    return U.el('div', { class: 'page-head' }, [
      U.el('div', {}, [
        U.el('h1', { text: options.title }),
        options.subtitle ? U.el('p', { class: 'sub', text: options.subtitle }) : null
      ]),
      actions
    ]);
  };

  UI.panel = function (title, bodyNodes, headActions, flush) {
    var head = null;
    if (title || headActions) {
      head = U.el('div', { class: 'panel-head' }, [U.el('h2', { text: title || '' })]);
      if (headActions) {
        var wrap = U.el('div', { class: 'btn-row' });
        (Array.isArray(headActions) ? headActions : [headActions]).forEach(function (a) { if (a) wrap.appendChild(a); });
        head.appendChild(wrap);
      }
    }
    var body = U.el('div', { class: 'panel-body' + (flush ? ' flush' : '') });
    U.append(body, bodyNodes);
    return U.el('div', { class: 'panel' }, [head, body]);
  };

  UI.button = function (label, handler, variant, options) {
    options = options || {};
    return U.el('button', {
      class: 'btn ' + (variant || '') + (options.small ? ' btn-sm' : ''),
      type: 'button', text: label, title: options.title || null,
      disabled: options.disabled || false,
      onclick: handler
    });
  };

  /** Definition list for record details. items = [{label, value, block, full}] */
  UI.definitionList = function (items) {
    var dl = U.el('dl', { class: 'dl' });
    items.forEach(function (item) {
      if (!item) return;
      dl.appendChild(U.el('dt', { text: item.label }));
      var dd = U.el('dd', { class: item.block ? 'block' : '' });
      if (item.node) dd.appendChild(item.node);
      else if (item.html) dd.innerHTML = item.html;
      else dd.textContent = (item.value === null || item.value === undefined || item.value === '') ? '—' : String(item.value);
      dl.appendChild(dd);
    });
    return dl;
  };

  /** Read-only record dialog. sections = [{title, items[]}] */
  UI.detail = function (options) {
    var body = U.el('div');
    (options.sections || []).forEach(function (section) {
      if (!section) return;
      if (section.title) body.appendChild(U.el('h3', { class: 'upper-label', text: section.title, style: { marginTop: '18px' } }));
      if (section.node) body.appendChild(section.node);
      else body.appendChild(UI.definitionList(section.items || []));
    });
    var footer = (options.actions || []).slice();
    footer.push(U.el('span', { class: 'spacer' }));
    var modal;
    footer.push(U.el('button', { class: 'btn', type: 'button', text: 'Close', onclick: function () { modal.close(); } }));
    modal = UI.modal({
      title: options.title, subtitle: options.subtitle, size: options.size || 'lg',
      body: body, footer: footer
    });
    return modal;
  };

  UI.timeline = function (entries) {
    var ul = U.el('ul', { class: 'timeline' });
    (entries || []).forEach(function (e) {
      ul.appendChild(U.el('li', {}, [
        U.el('div', { class: 'tl-t', text: e.title }),
        U.el('div', { class: 'tl-s', text: e.subtitle })
      ]));
    });
    if (!entries || !entries.length) {
      ul.appendChild(U.el('li', {}, [U.el('div', { class: 'tl-s', text: 'No history recorded.' })]));
    }
    return ul;
  };

  /* ========================================================== PRINTING == */

  /** Send generated document markup to the printer. */
  UI.printHTML = function (html, auditLabel) {
    var root = document.getElementById('print-root');
    if (!root) return;
    root.innerHTML = html;
    document.body.classList.add('is-printing');

    var cleaned = false;
    function cleanup() {
      if (cleaned) return;
      cleaned = true;
      document.body.classList.remove('is-printing');
      root.innerHTML = '';
      global.removeEventListener('afterprint', cleanup);
    }
    global.addEventListener('afterprint', cleanup);
    setTimeout(function () {
      try { global.print(); } catch (err) { U.logError('print', err); UI.error('Printing is not available in this browser.'); }
      setTimeout(cleanup, 1500);
    }, 60);

    if (auditLabel && GOMS.Audit) GOMS.Audit.log('print', auditLabel.module || 'documents', auditLabel.id || '', auditLabel.text || 'Printed a document');
  };

  /**
   * Show an A4 preview with Print and PDF actions.
   * "Export PDF" uses the browser's own print-to-PDF, which produces a proper
   * vector A4 document without bundling a PDF library.
   */
  UI.previewDocument = function (options) {
    var shell = U.el('div', { class: 'preview-shell', html: options.html });
    var footer = [];
    (options.extraActions || []).forEach(function (b) { footer.push(b); });
    footer.push(U.el('span', { class: 'spacer' }));
    footer.push(U.el('button', {
      class: 'btn', type: 'button', text: 'Export PDF',
      title: 'Opens the print dialog — choose "Save as PDF" as the destination',
      onclick: function () {
        UI.toast('Choose "Save as PDF" as the destination in the print dialog.', 'info', 'Export PDF');
        UI.printHTML(options.html, options.audit);
      }
    }));
    footer.push(U.el('button', {
      class: 'btn btn-primary', type: 'button', text: 'Print',
      onclick: function () { UI.printHTML(options.html, options.audit); }
    }));
    footer.push(U.el('button', { class: 'btn', type: 'button', text: 'Close', onclick: function () { modal.close(); } }));

    var modal = UI.modal({
      title: options.title || 'Document preview',
      subtitle: options.subtitle,
      size: 'xl', flush: true,
      body: shell,
      footer: footer
    });
    return modal;
  };

  GOMS.UI = UI;
})(window);
