/* ==========================================================================
 * charts.js — small canvas charting library (bar, stacked bar, line,
 * horizontal bar, doughnut).
 *
 * Written in-house rather than pulled from a CDN: the application must work
 * fully offline from a local folder, and a charting dependency is the single
 * most common reason such pages break when there is no network. Every chart
 * also emits a visually-hidden data table so the figures are available to
 * screen readers and to printing.
 *
 * Values are plain numbers. Monetary charts pass minor units and a formatter.
 * ========================================================================== */
(function (global) {
  'use strict';

  var GOMS = global.GOMS = global.GOMS || {};
  var U = GOMS.Utils;
  var Charts = {};

  Charts.palette = [
    '#1b3a5c', '#2f7d6a', '#8a6d1f', '#8c3b2e', '#4a6fa5',
    '#6a8f3c', '#7a5aa0', '#b07d2c', '#3f7f8f', '#9d5464',
    '#5b6b7d', '#2f8f5e'
  ];

  Charts.colorAt = function (i) { return Charts.palette[i % Charts.palette.length]; };

  var FONT = '11px -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif';
  var FONT_BOLD = '600 11px -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif';
  var INK = '#4a5866', GRID = '#e7ecf1', AXIS = '#b9c3ce';

  /* ------------------------------------------------------------ helpers -- */

  function niceCeil(value) {
    if (!isFinite(value) || value <= 0) return 1;
    var exp = Math.floor(Math.log10(value));
    var base = Math.pow(10, exp);
    var frac = value / base;
    var step = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 2.5 ? 2.5 : frac <= 5 ? 5 : 10;
    return step * base;
  }

  function axisTicks(max, min) {
    min = min || 0;
    if (max === min) max = min + 1;
    var span = niceCeil(max - min);
    var step = niceCeil(span / 4);
    var top = Math.ceil(max / step) * step;
    var bottom = min < 0 ? Math.floor(min / step) * step : 0;
    var ticks = [];
    for (var v = bottom; v <= top + step / 2; v += step) ticks.push(Math.round(v));
    return { ticks: ticks, min: bottom, max: top || 1 };
  }

  function setupCanvas(canvas, cssWidth, cssHeight) {
    var dpr = global.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(cssWidth * dpr));
    canvas.height = Math.max(1, Math.round(cssHeight * dpr));
    canvas.style.width = cssWidth + 'px';
    canvas.style.height = cssHeight + 'px';
    var ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssWidth, cssHeight);
    return ctx;
  }

  function truncateText(ctx, text, maxWidth) {
    var s = String(text);
    if (ctx.measureText(s).width <= maxWidth) return s;
    while (s.length > 1 && ctx.measureText(s + '…').width > maxWidth) s = s.slice(0, -1);
    return s + '…';
  }

  /* ------------------------------------------------------- data summary -- */

  function buildDataTable(spec) {
    var fmt = spec.format || function (v) { return String(v); };
    var html = '<table><caption>' + U.esc(spec.title || 'Chart data') + '</caption><thead><tr><th>Item</th>';
    (spec.series || []).forEach(function (s) { html += '<th>' + U.esc(s.name) + '</th>'; });
    html += '</tr></thead><tbody>';
    (spec.labels || []).forEach(function (label, i) {
      html += '<tr><th scope="row">' + U.esc(label) + '</th>';
      (spec.series || []).forEach(function (s) { html += '<td>' + U.esc(fmt(s.data[i] || 0)) + '</td>'; });
      html += '</tr>';
    });
    return html + '</tbody></table>';
  }

  /* --------------------------------------------------------- renderers --- */

  function drawAxes(ctx, box, scale, labels, opts) {
    var fmt = opts.axisFormat || opts.format || String;
    ctx.font = FONT;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'right';
    ctx.strokeStyle = GRID;
    ctx.lineWidth = 1;

    scale.ticks.forEach(function (t) {
      var y = box.y + box.h - ((t - scale.min) / (scale.max - scale.min)) * box.h;
      ctx.beginPath();
      ctx.moveTo(box.x, Math.round(y) + 0.5);
      ctx.lineTo(box.x + box.w, Math.round(y) + 0.5);
      ctx.strokeStyle = t === 0 ? AXIS : GRID;
      ctx.stroke();
      ctx.fillStyle = INK;
      ctx.fillText(fmt(t), box.x - 8, y);
    });

    // x labels
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    var slot = box.w / Math.max(1, labels.length);
    var skip = Math.ceil((labels.length * 46) / Math.max(1, box.w));
    labels.forEach(function (label, i) {
      if (skip > 1 && i % skip !== 0) return;
      var x = box.x + slot * i + slot / 2;
      ctx.fillStyle = INK;
      ctx.fillText(truncateText(ctx, label, slot * (skip || 1) - 4), x, box.y + box.h + 8);
    });
  }

  function renderBar(ctx, spec, size, hit) {
    var labels = spec.labels || [];
    var series = spec.series || [];
    var stacked = !!spec.stacked;
    var box = { x: 58, y: 12, w: size.w - 72, h: size.h - 44 };
    if (box.w <= 20 || box.h <= 20) return;

    var max = 0, min = 0;
    labels.forEach(function (_, i) {
      if (stacked) {
        var sum = 0;
        series.forEach(function (s) { sum += Math.max(0, Number(s.data[i]) || 0); });
        max = Math.max(max, sum);
      } else {
        series.forEach(function (s) {
          var v = Number(s.data[i]) || 0;
          max = Math.max(max, v); min = Math.min(min, v);
        });
      }
    });
    var scale = axisTicks(max, min);
    drawAxes(ctx, box, scale, labels, spec);

    var slot = box.w / Math.max(1, labels.length);
    var groupPad = Math.min(14, slot * 0.22);
    var innerW = slot - groupPad;
    var barW = stacked ? innerW : innerW / Math.max(1, series.length);
    var zeroY = box.y + box.h - ((0 - scale.min) / (scale.max - scale.min)) * box.h;

    labels.forEach(function (label, i) {
      var baseX = box.x + slot * i + groupPad / 2;
      var stackTop = zeroY;
      series.forEach(function (s, si) {
        var v = Number(s.data[i]) || 0;
        var hgt = Math.abs(v / (scale.max - scale.min)) * box.h;
        var x = stacked ? baseX : baseX + barW * si;
        var y, w = Math.max(1, barW - (stacked ? 0 : 1.5));
        if (stacked) { y = stackTop - hgt; stackTop = y; }
        else y = v >= 0 ? zeroY - hgt : zeroY;
        ctx.fillStyle = s.color || Charts.colorAt(si);
        ctx.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.max(1, Math.round(hgt)));
        hit.push({ x: x, y: y, w: w, h: Math.max(2, hgt), label: label, series: s.name, value: v, color: ctx.fillStyle });
      });
    });
  }

  function renderLine(ctx, spec, size, hit) {
    var labels = spec.labels || [];
    var series = spec.series || [];
    var box = { x: 58, y: 12, w: size.w - 72, h: size.h - 44 };
    if (box.w <= 20 || box.h <= 20) return;

    var max = 0, min = 0;
    series.forEach(function (s) {
      s.data.forEach(function (v) {
        v = Number(v) || 0;
        max = Math.max(max, v); min = Math.min(min, v);
      });
    });
    var scale = axisTicks(max, min);
    drawAxes(ctx, box, scale, labels, spec);

    var stepX = labels.length > 1 ? box.w / (labels.length - 1) : 0;
    function px(i) { return labels.length > 1 ? box.x + stepX * i : box.x + box.w / 2; }
    function py(v) { return box.y + box.h - (((Number(v) || 0) - scale.min) / (scale.max - scale.min)) * box.h; }

    series.forEach(function (s, si) {
      var color = s.color || Charts.colorAt(si);
      if (spec.area && labels.length > 1) {
        ctx.beginPath();
        ctx.moveTo(px(0), py(0));
        s.data.forEach(function (v, i) { ctx.lineTo(px(i), py(v)); });
        ctx.lineTo(px(s.data.length - 1), py(0));
        ctx.closePath();
        ctx.globalAlpha = 0.10; ctx.fillStyle = color; ctx.fill(); ctx.globalAlpha = 1;
      }
      ctx.beginPath();
      ctx.lineWidth = 2; ctx.strokeStyle = color;
      ctx.lineJoin = 'round';
      s.data.forEach(function (v, i) { i ? ctx.lineTo(px(i), py(v)) : ctx.moveTo(px(i), py(v)); });
      ctx.stroke();
      s.data.forEach(function (v, i) {
        var x = px(i), y = py(v);
        ctx.beginPath(); ctx.arc(x, y, 3, 0, Math.PI * 2);
        ctx.fillStyle = '#fff'; ctx.fill();
        ctx.lineWidth = 2; ctx.strokeStyle = color; ctx.stroke();
        hit.push({ x: x - 9, y: y - 9, w: 18, h: 18, label: labels[i], series: s.name, value: v, color: color });
      });
    });
  }

  function renderHBar(ctx, spec, size, hit) {
    var labels = spec.labels || [];
    var data = (spec.series[0] && spec.series[0].data) || [];
    var labelW = Math.min(150, Math.max(70, size.w * 0.32));
    var box = { x: labelW, y: 8, w: size.w - labelW - 60, h: size.h - 16 };
    if (box.w <= 20) return;
    var max = 0;
    data.forEach(function (v) { max = Math.max(max, Number(v) || 0); });
    max = niceCeil(max) || 1;

    var rowH = box.h / Math.max(1, labels.length);
    var barH = Math.min(20, Math.max(6, rowH - 8));
    ctx.font = FONT; ctx.textBaseline = 'middle';

    labels.forEach(function (label, i) {
      var y = box.y + rowH * i + rowH / 2;
      var w = Math.max(1, ((Number(data[i]) || 0) / max) * box.w);
      ctx.textAlign = 'right'; ctx.fillStyle = INK;
      ctx.fillText(truncateText(ctx, label, labelW - 12), labelW - 10, y);
      ctx.fillStyle = spec.series[0].color || Charts.colorAt(i);
      ctx.fillRect(box.x, Math.round(y - barH / 2), Math.round(w), barH);
      ctx.textAlign = 'left'; ctx.fillStyle = INK; ctx.font = FONT_BOLD;
      ctx.fillText((spec.format || String)(data[i] || 0), box.x + w + 6, y);
      ctx.font = FONT;
      hit.push({ x: box.x, y: y - barH / 2, w: w, h: barH, label: label, series: spec.series[0].name, value: data[i] || 0, color: ctx.fillStyle });
    });
  }

  function renderDoughnut(ctx, spec, size, hit) {
    var labels = spec.labels || [];
    var data = (spec.series[0] && spec.series[0].data) || [];
    var total = data.reduce(function (a, b) { return a + (Number(b) || 0); }, 0);
    var cx = size.w / 2, cy = size.h / 2;
    var radius = Math.max(20, Math.min(size.w, size.h) / 2 - 12);
    var inner = radius * 0.58;

    if (total <= 0) {
      ctx.beginPath(); ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.strokeStyle = GRID; ctx.lineWidth = radius - inner; ctx.stroke();
      return;
    }

    var angle = -Math.PI / 2;
    data.forEach(function (v, i) {
      var slice = ((Number(v) || 0) / total) * Math.PI * 2;
      if (slice <= 0) return;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, radius, angle, angle + slice);
      ctx.closePath();
      ctx.fillStyle = Charts.colorAt(i);
      ctx.fill();
      hit.push({
        arc: { cx: cx, cy: cy, from: angle, to: angle + slice, r0: inner, r1: radius },
        label: labels[i], series: spec.series[0].name, value: v, color: Charts.colorAt(i),
        percent: (Number(v) / total) * 100
      });
      angle += slice;
    });

    ctx.beginPath(); ctx.arc(cx, cy, inner, 0, Math.PI * 2);
    ctx.fillStyle = '#fff'; ctx.fill();

    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = INK; ctx.font = FONT;
    ctx.fillText(spec.centreLabel || 'Total', cx, cy - 9);
    ctx.fillStyle = '#16202b';
    ctx.font = '600 14px -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif';
    ctx.fillText(truncateText(ctx, (spec.format || String)(total), inner * 1.8), cx, cy + 9);
  }

  /* ---------------------------------------------------------- public API -- */

  /**
   * Render a chart into a container element.
   * spec = { type, labels[], series[{name,data[],color}], height, format(v),
   *          axisFormat(v), stacked, area, legend, title, centreLabel, empty }
   */
  Charts.render = function (container, spec) {
    if (!container) return;
    U.clear(container);
    spec = spec || {};
    var series = spec.series || [];
    var hasData = series.some(function (s) {
      return (s.data || []).some(function (v) { return Number(v); });
    });

    if (!hasData) {
      container.appendChild(U.el('div', { class: 'chart-empty', text: spec.empty || 'No data to display for this period.' }));
      return;
    }

    var height = spec.height || 240;
    var box = U.el('div', { class: 'chart-box' });
    var canvas = U.el('canvas', { role: 'img' });
    box.appendChild(canvas);
    container.appendChild(box);

    var tip = U.el('div', { class: 'chart-tip', hidden: true });
    box.appendChild(tip);

    var hit = [];
    var fmt = spec.format || function (v) { return String(v); };

    function paint() {
      var w = container.clientWidth || 300;
      var h = spec.type === 'hbar'
        ? Math.max(height, (spec.labels || []).length * 26 + 20)
        : height;
      hit = [];
      var ctx = setupCanvas(canvas, w, h);
      var size = { w: w, h: h };
      try {
        if (spec.type === 'line') renderLine(ctx, spec, size, hit);
        else if (spec.type === 'doughnut') renderDoughnut(ctx, spec, size, hit);
        else if (spec.type === 'hbar') renderHBar(ctx, spec, size, hit);
        else renderBar(ctx, spec, size, hit);
      } catch (err) {
        U.logError('charts.render', err);
        U.clear(container);
        container.appendChild(U.el('div', { class: 'chart-empty', text: 'This chart could not be drawn.' }));
      }
    }

    paint();

    // Accessible summary + hidden data table
    var summary = (spec.title || 'Chart') + '. ' + series.map(function (s) {
      return s.name + ': ' + (s.data || []).length + ' values';
    }).join('; ') + '.';
    canvas.setAttribute('aria-label', summary);
    var table = U.el('div', { class: 'visually-hidden', html: buildDataTable(spec) });
    container.appendChild(table);

    // Legend
    if (spec.legend !== false) {
      var legend = U.el('div', { class: 'chart-legend' });
      if (spec.type === 'doughnut' || spec.type === 'hbar') {
        (spec.labels || []).forEach(function (label, i) {
          if (spec.type === 'hbar') return;
          legend.appendChild(U.el('span', { class: 'lg' }, [
            U.el('span', { class: 'sw', style: { background: Charts.colorAt(i) } }),
            U.el('span', { text: label })
          ]));
        });
      } else {
        series.forEach(function (s, i) {
          legend.appendChild(U.el('span', { class: 'lg' }, [
            U.el('span', { class: 'sw', style: { background: s.color || Charts.colorAt(i) } }),
            U.el('span', { text: s.name })
          ]));
        });
      }
      if (legend.childNodes.length) container.appendChild(legend);
    }

    // Tooltip interaction
    canvas.addEventListener('mousemove', function (ev) {
      var rect = canvas.getBoundingClientRect();
      var x = ev.clientX - rect.left, y = ev.clientY - rect.top;
      var found = null;
      for (var i = 0; i < hit.length; i++) {
        var h = hit[i];
        if (h.arc) {
          var dx = x - h.arc.cx, dy = y - h.arc.cy;
          var dist = Math.sqrt(dx * dx + dy * dy);
          if (dist >= h.arc.r0 && dist <= h.arc.r1) {
            var ang = Math.atan2(dy, dx);
            var from = h.arc.from, to = h.arc.to;
            var norm = ang < -Math.PI / 2 ? ang + Math.PI * 2 : ang;
            if (norm >= from && norm <= to) { found = h; break; }
          }
        } else if (x >= h.x - 2 && x <= h.x + h.w + 2 && y >= h.y - 4 && y <= h.y + h.h + 4) {
          found = h; break;
        }
      }
      if (found) {
        tip.hidden = false;
        tip.innerHTML = '<strong>' + U.esc(found.label) + '</strong><br>' +
          U.esc(found.series) + ': ' + U.esc(fmt(found.value)) +
          (found.percent !== undefined ? ' (' + found.percent.toFixed(1) + '%)' : '');
        tip.style.left = x + 'px';
        tip.style.top = Math.max(24, y) + 'px';
      } else {
        tip.hidden = true;
      }
    });
    canvas.addEventListener('mouseleave', function () { tip.hidden = true; });

    // Redraw on resize (throttled)
    var repaint = U.debounce(paint, 120);
    if (global.ResizeObserver) {
      var ro = new ResizeObserver(repaint);
      ro.observe(container);
      container._gomsRO = ro;
    } else {
      global.addEventListener('resize', repaint);
    }
  };

  /** Simple inline utilisation bar used in tables and budget cards. */
  Charts.progressBar = function (percent, tone) {
    var p = Math.max(0, Math.min(100, Number(percent) || 0));
    var cls = 'progress' + (tone ? ' ' + tone : '');
    var wrap = U.el('div', { class: cls, role: 'img', 'aria-label': p.toFixed(0) + '% used' });
    wrap.appendChild(U.el('span', { style: { width: p + '%' } }));
    return wrap;
  };

  GOMS.Charts = Charts;
})(window);
