/**
 * Renderer smoke tests using a minimal DOM + CanvasXpress stub — no browser.
 * Verifies the grid scaffold, one canvas per layout item + control, and that
 * every instance receives the dashboard's broadcastGroup.
 *
 * Run with `node --test`.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { renderDashboard, annotationValues, annotationNames, extractClickValue } from '../src/renderDashboard.js';
import { installDom } from './helpers/dom-stub.js';

var SPEC = {
  id: 'sales-overview',
  broadcastGroup: 'grp-sales',
  layout: {
    cols: 12,
    items: [
      { panel: 'bar', x: 0, y: 0, w: 6, h: 3 },
      { panel: 'pie', x: 6, y: 0, w: 6, h: 3 }
    ]
  },
  data: { sales: { kind: 'inline', value: { y: { vars: ['R'], smps: ['A'], data: [[1]] } } } },
  panels: {
    bar: { title: 'Bar', dataRef: 'sales', config: { graphType: 'Bar' } },
    pie: { title: 'Pie', dataRef: 'sales', config: { graphType: 'Pie' } }
  },
  controls: [{ kind: 'table', dataRef: 'sales' }]
};

var created;

/**
 * A CanvasXpress stub recording each instantiation.
 * @param {string} id - Target canvas id.
 * @param {object} data - Resolved data.
 * @param {object} config - Merged config.
 * @returns {void}
 */
function CanvasXpressStub(id, data, config) {
  created.push({ id: id, data: data, config: config });
}

beforeEach(function () {
  installDom();
  created = [];
});

test('renders one canvas per layout item and control, all in the broadcast group', async function () {
  var container = document.createElement('div');
  document.body.appendChild(container);

  var handle = await renderDashboard(SPEC, container, { CanvasXpress: CanvasXpressStub });

  // 2 panels + 1 control = 3 instances.
  assert.equal(created.length, 3);
  assert.equal(handle.instances.length, 3);

  // Every instance got the dashboard broadcastGroup, and the engine's own
  // DataFilter-UI filter broadcast is disabled so it never double-applies with
  // the dashboard's annotation "+ Control" (broadcastFilter defaults true engine-side).
  created.forEach(function (c) {
    assert.equal(c.config.broadcastGroup, 'grp-sales');
    assert.equal(c.config.broadcastFilter, false);
  });

  // Grid is a uniform repeat of 12 equal columns.
  var colTpl = container.querySelector('.cxd-grid').style.gridTemplateColumns;
  assert.equal(colTpl, 'repeat(12, minmax(0, 1fr))');

  // One canvas element per instance exists in the DOM.
  assert.equal(container.querySelectorAll('canvas').length, 3);
});

test('shares a single resolved data object across panels with the same dataRef', async function () {
  var container = document.createElement('div');
  await renderDashboard(SPEC, container, { CanvasXpress: CanvasXpressStub });
  var datas = created.map(function (c) { return c.data; });
  // All three reference the identical inline object (shared fetch/object).
  assert.ok(datas[0] === datas[1] && datas[1] === datas[2]);
});

test('control table defaults to view:"table"', async function () {
  var container = document.createElement('div');
  await renderDashboard(SPEC, container, { CanvasXpress: CanvasXpressStub });
  var control = created[created.length - 1];
  assert.equal(control.config.view, 'table');
});

test('provenance footer renders only when panel.provenance.show, with the auto method line', async function () {
  var spec = JSON.parse(JSON.stringify(SPEC));
  spec.controls = [];
  spec.panels.bar.provenance = { show: true, notes: 'demo data' };   // footer expected
  spec.panels.pie.provenance = { show: false };                      // opted out, no footer
  var container = document.createElement('div');
  await renderDashboard(spec, container, { CanvasXpress: CanvasXpressStub });
  var footers = container.querySelectorAll('.cxd-panel-footer');
  assert.equal(footers.length, 1, 'exactly one footer (bar only)');
  assert.equal(footers[0].textContent, 'inline data; plotted as Bar — demo data');
});

test('throws on an invalid spec', async function () {
  var container = document.createElement('div');
  await assert.rejects(
    Promise.resolve().then(function () {
      return renderDashboard({ id: 'x' }, container, { CanvasXpress: CanvasXpressStub });
    }),
    /Invalid dashboard spec/
  );
});

test('honors per-panel broadcast:false opt-out', async function () {
  var container = document.createElement('div');
  var spec = JSON.parse(JSON.stringify(SPEC));
  spec.panels.bar.broadcast = false;
  await renderDashboard(spec, container, { CanvasXpress: CanvasXpressStub });
  var bar = created.find(function (c) { return c.config.graphType === 'Bar'; });
  assert.equal(bar.config.broadcast, false);
});

test('background + image + gap padding are applied to the whole container', async function () {
  var container = document.createElement('div');
  var spec = {
    id: 'bg',
    background: '#123456',
    backgroundImage: 'https://x/i.png',
    layout: { gap: 16, items: [{ panel: 'p', x: 0, y: 0, w: 6, h: 3 }] },
    data: { s: { kind: 'inline', value: { y: { vars: ['A'], smps: ['a'], data: [[1]] } } } },
    panels: { p: { dataRef: 's', config: { graphType: 'Bar' } } }
  };
  var handle = await renderDashboard(spec, container, { CanvasXpress: CanvasXpressStub });
  await handle.ready;
  assert.equal(container.style.backgroundColor, '#123456');
  assert.match(container.style.backgroundImage, /url\("https:\/\/x\/i\.png"\)/);
  assert.equal(container.style.backgroundSize, 'cover', 'image covers (fills) without changing aspect ratio');
  assert.equal(container.style.padding, '16px', 'gap becomes an even background margin around the grid');
  // The backdrop fills the available vertical space instead of collapsing to the
  // panels' height (no explicit height set).
  assert.match(container.style.minHeight, /^calc\(100vh - \d+px\)$/, 'background stretches to the viewport bottom');
});

test('a background image without an explicit height stretches to fill; an explicit height wins', async function () {
  var base = {
    id: 'bgh',
    backgroundImage: 'https://x/i.png',
    layout: { items: [{ panel: 'p', x: 0, y: 0, w: 6, h: 3 }] },
    data: { s: { kind: 'inline', value: { y: { vars: ['A'], smps: ['a'], data: [[1]] } } } },
    panels: { p: { dataRef: 's', config: { graphType: 'Bar' } } }
  };
  var auto = document.createElement('div');
  var h1 = await renderDashboard(base, auto, { CanvasXpress: CanvasXpressStub });
  await h1.ready;
  assert.match(auto.style.minHeight, /^calc\(100vh - \d+px\)$/, 'auto height → fill vertical space');

  var fixed = document.createElement('div');
  var h2 = await renderDashboard(Object.assign({ height: 500 }, base), fixed, { CanvasXpress: CanvasXpressStub });
  await h2.ready;
  assert.equal(fixed.style.height, '500px');
  assert.equal(fixed.style.minHeight, '', 'an explicit height suppresses the fill min-height');
});

test('explicit width/height are applied (px) and enable scroll; unset fills', async function () {
  var base = {
    id: 'sz',
    layout: { items: [{ panel: 'p', x: 0, y: 0, w: 6, h: 3 }] },
    data: { s: { kind: 'inline', value: { y: { vars: ['A'], smps: ['a'], data: [[1]] } } } },
    panels: { p: { dataRef: 's', config: { graphType: 'Bar' } } }
  };
  var sized = document.createElement('div');
  var h1 = await renderDashboard(Object.assign({ width: 800, height: 600 }, base), sized, { CanvasXpress: CanvasXpressStub });
  await h1.ready;
  assert.equal(sized.style.width, '800px');
  assert.equal(sized.style.height, '600px');
  assert.equal(sized.style.overflow, 'auto');

  var unsized = document.createElement('div');
  var h2 = await renderDashboard(base, unsized, { CanvasXpress: CanvasXpressStub });
  await h2.ready;
  assert.equal(unsized.style.width, '');
  assert.equal(unsized.style.height, '');
});

test('panel.measures projects the data to the selected numeric columns', async function () {
  var container = document.createElement('div');
  var spec = {
    id: 'proj',
    layout: { items: [{ panel: 'p', x: 0, y: 0, w: 6, h: 3 }] },
    data: { s: { kind: 'inline', value: {
      y: { vars: ['A', 'B', 'C'], smps: ['s1', 's2'], data: [[1, 2], [3, 4], [5, 6]] },
      x: { Region: ['N', 'S'] }
    } } },
    panels: { p: { dataRef: 's', measures: ['C', 'A'], config: { graphType: 'Bar' } } }
  };
  var handle = await renderDashboard(spec, container, { CanvasXpress: CanvasXpressStub });
  await handle.ready;
  assert.equal(created.length, 1);
  // Only C and A survive, in the requested order; rows follow; x preserved.
  assert.deepEqual(created[0].data.y.vars, ['C', 'A']);
  assert.deepEqual(created[0].data.y.data, [[5, 6], [1, 2]]);
  assert.deepEqual(created[0].data.x.Region, ['N', 'S']);
});

// ---- Phase 2: connector data binding ----

var CONNECTOR_DATA = { y: { vars: ['R'], smps: ['A', 'B'], data: [[1, 2]] } };

/**
 * Fake fetch returning the connector payload and counting calls.
 * @param {object} [body] - Payload to return (defaults to CONNECTOR_DATA).
 * @returns {function} fetch stub with a `.calls` array.
 */
function connectorFetch(body) {
  var payload = JSON.stringify(body != null ? body : CONNECTOR_DATA);
  var fn = function () {
    fn.calls++;
    return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve(payload); } });
  };
  fn.calls = 0;
  return fn;
}

var CONNECTOR_SPEC = {
  id: 'live',
  layout: { items: [
    { panel: 'a', x: 0, y: 0, w: 6, h: 3 },
    { panel: 'b', x: 6, y: 0, w: 6, h: 3 }
  ] },
  data: { sales: { kind: 'connector', url: '/api/data?source=sales' } },
  panels: {
    a: { dataRef: 'sales', config: { graphType: 'Bar' } },
    b: { dataRef: 'sales', config: { graphType: 'Pie' } }
  }
};

test('binds panels to connector data and issues one shared request', async function () {
  var container = document.createElement('div');
  var fetchStub = connectorFetch();
  var handle = await renderDashboard(CONNECTOR_SPEC, container, {
    CanvasXpress: CanvasXpressStub, fetch: fetchStub, cache: new Map()
  });
  await handle.ready;
  assert.equal(fetchStub.calls, 1, 'panels sharing a dataRef share one fetch');
  assert.equal(created.length, 2);
  // Panel a (Bar) gets the connector data as is; panel b is a one-column Pie,
  // so its rows become the slices (transposed).
  var bar = created.filter(function (c) { return c.config.graphType === 'Bar'; })[0];
  var pie = created.filter(function (c) { return c.config.graphType === 'Pie'; })[0];
  assert.deepEqual(bar.data, CONNECTOR_DATA);
  assert.deepEqual(pie.data.y, { vars: ['A', 'B'], smps: ['R'], data: [[1], [2]] });
});

test('shows the empty state when a connector returns no rows', async function () {
  var container = document.createElement('div');
  var fetchStub = connectorFetch({ y: { vars: [], smps: [], data: [] } });
  var handle = await renderDashboard(CONNECTOR_SPEC, container, {
    CanvasXpress: CanvasXpressStub, fetch: fetchStub, cache: new Map()
  });
  await handle.ready;
  // No instances created for empty data; cells report the empty state.
  assert.equal(created.length, 0);
  var panels = container.querySelectorAll('.cxd-panel');
  panels.forEach(function (p) { assert.equal(p.attributes['data-state'], 'empty'); });
});

test('shows an error overlay when a connector fetch fails', async function () {
  var container = document.createElement('div');
  var failing = function () {
    return Promise.resolve({ ok: false, status: 500, text: function () {
      return Promise.resolve(JSON.stringify({ detail: 'Database error' }));
    } });
  };
  var handle = await renderDashboard(CONNECTOR_SPEC, container, {
    CanvasXpress: CanvasXpressStub, fetch: failing, cache: new Map()
  });
  await handle.ready;
  assert.equal(created.length, 0);
  var overlay = container.querySelector('.cxd-error');
  assert.ok(overlay);
  assert.match(overlay.textContent, /Database error/);
});

test('scheduled refresh re-fetches and live-updates bound instances', async function () {
  var container = document.createElement('div');
  var fetchStub = connectorFetch();
  var updates = [];
  /**
   * Instance stub recording updateData calls.
   * @param {string} id - Canvas id.
   * @param {object} data - Data.
   * @returns {void}
   */
  function UpdatingStub(id, data) {
    var self = this;
    self.updateData = function (d) { updates.push(d); };
  }
  var spec = JSON.parse(JSON.stringify(CONNECTOR_SPEC));
  spec.data.sales.refresh = 0.02; // 20ms
  var handle = await renderDashboard(spec, container, {
    CanvasXpress: UpdatingStub, fetch: fetchStub, cache: new Map()
  });
  await delay(70); // allow a couple of ticks
  handle.destroy();
  assert.ok(fetchStub.calls >= 2, 'polled the source at least once after initial load');
  assert.ok(updates.length >= 1, 'live-updated bound instances');
});

/**
 * Await a timeout.
 * @param {number} ms - Milliseconds.
 * @returns {Promise<void>} Resolves after ms.
 */
function delay(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

test('annotationValues returns unique values in first-appearance order', function () {
  var data = { y: {}, x: { Tissue: ['Liver', 'Kidney', 'Liver', null, 'Lung'] } };
  assert.deepEqual(annotationValues(data, 'x', 'Tissue'), ['Liver', 'Kidney', 'Lung']);
  assert.deepEqual(annotationValues(data, 'x', 'Missing'), []);
  assert.deepEqual(annotationValues(data, 'z', 'Tissue'), []);
});

test('renders an annotation-filter control panel as a widget, not a graph', async function () {
  var spec = {
    id: 'ann-dash',
    layout: { cols: 12, items: [
      { panel: 'bar', x: 0, y: 0, w: 6, h: 3 },
      { panel: 'ctl', x: 0, y: 0, w: 4, h: 1 }
    ] },
    data: { d: { kind: 'inline', value: {
      y: { vars: ['V1'], smps: ['A', 'B', 'C'], data: [[1, 2, 3]] },
      x: { Tissue: ['Liver', 'Kidney', 'Liver'] }
    } } },
    panels: {
      bar: { title: 'Bar', dataRef: 'd', config: { graphType: 'Bar' } },
      ctl: { type: 'control', title: 'Tissue', dataRef: 'd',
        compartment: 'x', annotation: 'Tissue', style: 'buttons' }
    }
  };
  var container = document.createElement('div');
  var handle = await renderDashboard(spec, container, { CanvasXpress: CanvasXpressStub });
  await handle.ready;

  // Only the graph panel instantiated CanvasXpress.
  assert.equal(created.length, 1);
  // The widget rendered: label + "All" + one button per unique value.
  var widget = container.querySelector('.cxd-annctl');
  assert.ok(widget, 'widget rendered');
  assert.equal(widget.querySelector('.cxd-annctl-label').textContent, 'Tissue');
  var buttons = container.querySelectorAll('.cxd-annctl-segbtn');
  assert.deepEqual(buttons.map(function (b) { return b.textContent; }), ['All', 'Liver', 'Kidney']);
});

test('an unconfigured control shows a hint instead of inputs', async function () {
  var spec = {
    id: 'ann-dash-2',
    layout: { cols: 12, items: [{ panel: 'ctl', x: 0, y: 0, w: 4, h: 1 }] },
    data: { d: { kind: 'inline', value: { y: { vars: ['V1'], smps: ['A'], data: [[1]] } } } },
    panels: { ctl: { type: 'control', dataRef: 'd', compartment: 'x', annotation: '' } }
  };
  var container = document.createElement('div');
  var handle = await renderDashboard(spec, container, { CanvasXpress: CanvasXpressStub });
  await handle.ready;
  assert.ok(container.querySelector('.cxd-annctl-hint'));
  assert.equal(created.length, 0);
});

test('annotationValues/annotationNames understand tabular 2D-array datasets', function () {
  var tab = [
    ['id', 'bill_len', 'species', 'island'],
    ['s1', 39.1, 'Adelie', 'Torgersen'],
    ['s2', 46.5, 'Gentoo', 'Biscoe'],
    ['s3', '', 'Adelie', 'Torgersen']
  ];
  assert.deepEqual(annotationNames(tab, 'x'), ['species', 'island']);
  assert.deepEqual(annotationNames(tab, 'z'), []);
  assert.deepEqual(annotationValues(tab, 'x', 'species'), ['Adelie', 'Gentoo']);
  assert.deepEqual(annotationValues(tab, 'x', 'bill_len'), [39.1, 46.5]);
  assert.deepEqual(annotationValues(tab, 'x', 'missing'), []);
  assert.deepEqual(annotationValues(tab, 'z', 'species'), []);
});

test('a control bound to a tabular dataset renders its value buttons', async function () {
  var spec = {
    id: 'tab-dash',
    layout: { cols: 12, items: [{ panel: 'ctl', x: 0, y: 0, w: 4, h: 1 }] },
    data: { d: { kind: 'inline', value: null } },
    panels: { ctl: { type: 'control', title: 'Species', dataRef: 'd',
      compartment: 'x', annotation: 'species', style: 'buttons' } }
  };
  // Inline sources must be objects per the validator; bypass it and hand the
  // tabular array straight through (as a dataset fetch would).
  spec.data.d.value = [['id', 'species'], ['s1', 'Adelie'], ['s2', 'Gentoo']];
  var container = document.createElement('div');
  var handle = await renderDashboard(spec, container, { CanvasXpress: CanvasXpressStub, validate: false });
  await handle.ready;
  var buttons = container.querySelectorAll('.cxd-annctl-segbtn');
  assert.deepEqual(buttons.map(function (b) { return b.textContent; }), ['All', 'Adelie', 'Gentoo']);
});

test('control label is hidden when hideTitle is set', async function () {
  var spec = {
    id: 'lbl-dash',
    layout: { cols: 12, items: [{ panel: 'ctl', x: 0, y: 0, w: 4, h: 1 }] },
    data: { d: { kind: 'inline', value: {
      y: { vars: ['V'], smps: ['a', 'b'], data: [[1, 2]] }, x: { T: ['p', 'q'] }
    } } },
    panels: { ctl: { type: 'control', title: 'T', hideTitle: true, dataRef: 'd',
      compartment: 'x', annotation: 'T', style: 'buttons' } }
  };
  var container = document.createElement('div');
  var handle = await renderDashboard(spec, container, { CanvasXpress: CanvasXpressStub });
  await handle.ready;
  assert.equal(container.querySelector('.cxd-annctl-label'), null);
  assert.equal(container.querySelectorAll('.cxd-annctl-segbtn').length, 3);
});

test('control auto-detects a variable annotation stored with the wrong compartment', async function () {
  var spec = {
    id: 'comp-dash',
    layout: { cols: 12, items: [{ panel: 'ctl', x: 0, y: 0, w: 4, h: 1 }] },
    data: { d: { kind: 'inline', value: {
      y: { vars: ['V1', 'V2'], smps: ['a'], data: [[1], [2]] },
      z: { Pathway: ['P1', 'P2'] }
    } } },
    panels: { ctl: { type: 'control', dataRef: 'd',
      compartment: 'x', annotation: 'Pathway', style: 'buttons' } }
  };
  var container = document.createElement('div');
  var handle = await renderDashboard(spec, container, { CanvasXpress: CanvasXpressStub });
  await handle.ready;
  var buttons = container.querySelectorAll('.cxd-annctl-segbtn');
  assert.deepEqual(buttons.map(function (b) { return b.textContent; }), ['All', 'P1', 'P2']);
});

test('text and control panels honor align/valign within their cells', async function () {
  var spec = {
    id: 'align-dash',
    layout: { cols: 12, items: [
      { panel: 't', x: 0, y: 0, w: 4, h: 2 },
      { panel: 'c', x: 4, y: 0, w: 4, h: 2 }
    ] },
    data: { d: { kind: 'inline', value: {
      y: { vars: ['V'], smps: ['a', 'b'], data: [[1, 2]] }, x: { T: ['p', 'q'] }
    } } },
    panels: {
      t: { type: 'text', text: 'Hi', align: 'center', valign: 'bottom' },
      c: { type: 'control', dataRef: 'd', annotation: 'T', style: 'buttons',
           align: 'right', valign: 'middle' }
    }
  };
  var container = document.createElement('div');
  var handle = await renderDashboard(spec, container, { CanvasXpress: CanvasXpressStub });
  await handle.ready;

  var textBody = container.querySelector('.cxd-text').parentNode;
  assert.equal(textBody.style.alignItems, 'center');
  assert.equal(textBody.style.justifyContent, 'flex-end');
  assert.equal(container.querySelector('.cxd-text').style.textAlign, 'center');

  var ctlBody = container.querySelector('.cxd-annctl').parentNode;
  assert.equal(ctlBody.style.alignItems, 'flex-end');
  assert.equal(ctlBody.style.justifyContent, 'center');
});

test('a param control re-queries the source and live-updates bound panels', async function () {
  // A CX stub whose instances record updateData(...) calls.
  var live = [];
  function LiveCX(id, data, config) {
    var inst = { id: id, data: data, config: config, updates: [] };
    inst.updateData = function (d) { inst.updates.push(d); };
    live.push(inst);
    return inst;
  }

  // fetch returns data tagged with the region query param so we can prove the
  // bound panel received the re-queried data.
  function paramFetch(url) {
    var m = /region=([^&]+)/.exec(url);
    var region = m ? decodeURIComponent(m[1]) : 'none';
    var body = JSON.stringify({ y: { vars: ['R'], smps: [region], data: [[1]] } });
    return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve(body); } });
  }

  var spec = {
    id: 'live',
    params: { region: { value: null, type: 'string' } },
    layout: { cols: 12, items: [
      { panel: 'pick', x: 0, y: 0, w: 3, h: 1 },
      { panel: 'bar', x: 0, y: 1, w: 6, h: 3 }
    ] },
    data: { sales: { kind: 'connector', url: '/api/data', query: { region: '$region' }, ttl: 0 } },
    panels: {
      pick: { type: 'control', mode: 'param', param: 'region', style: 'dropdown', options: ['EMEA', 'APAC'] },
      bar: { dataRef: 'sales', config: { graphType: 'Bar' } }
    }
  };

  var container = document.createElement('div');
  document.body.appendChild(container);
  var handle = await renderDashboard(spec, container, { CanvasXpress: LiveCX, fetch: paramFetch });
  await handle.ready;

  assert.equal(live.length, 1, 'one bound bar instance');
  var bar = live[0];
  assert.equal(bar.updates.length, 0, 'no update before a selection');

  // Pick EMEA (option index 1: [All, EMEA, APAC]) and fire change.
  var select = container.querySelector('.cxd-annctl-select');
  assert.ok(select, 'param control renders a dropdown');
  select.value = '1';
  select.dispatchEvent('change');
  await new Promise(function (r) { setTimeout(r, 0); });

  assert.equal(bar.updates.length, 1, 'bound panel live-updated once');
  assert.equal(bar.updates[0].y.smps[0], 'EMEA', 'panel got EMEA-scoped data');
});

test('a param control sources its choices from optionsFrom (a distinct-values query)', async function () {
  var live = [];
  function LiveCX(id, data, config) {
    var inst = { id: id, data: data, config: config, updates: [] };
    inst.updateData = function (d) { inst.updates.push(d); };
    live.push(inst);
    return inst;
  }
  // regions source lists the choices; sales source is what the param queries.
  function routeFetch(url) {
    var body;
    if (/source=regions/.test(url)) {
      body = JSON.stringify({ y: { vars: ['V'], smps: ['s1', 's2'], data: [[1, 2]] },
        x: { region: ['EMEA', 'APAC'] } });
    } else {
      var m = /region=([^&]+)/.exec(url);
      body = JSON.stringify({ y: { vars: ['R'], smps: [m ? m[1] : 'none'], data: [[1]] } });
    }
    return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve(body); } });
  }
  var spec = {
    id: 'live2',
    params: { region: { value: null } },
    layout: { cols: 12, items: [
      { panel: 'pick', x: 0, y: 0, w: 3, h: 1 },
      { panel: 'bar', x: 0, y: 1, w: 6, h: 3 }
    ] },
    data: {
      regions: { kind: 'connector', url: '/api/data?source=regions' },
      sales: { kind: 'connector', url: '/api/data?source=sales', query: { region: '$region' }, ttl: 0 }
    },
    panels: {
      pick: { type: 'control', mode: 'param', param: 'region', style: 'dropdown',
              optionsFrom: { dataRef: 'regions', annotation: 'region', compartment: 'x' } },
      bar: { dataRef: 'sales', config: { graphType: 'Bar' } }
    }
  };
  var container = document.createElement('div');
  document.body.appendChild(container);
  var handle = await renderDashboard(spec, container, { CanvasXpress: LiveCX, fetch: routeFetch });
  await handle.ready;

  var select = container.querySelector('.cxd-annctl-select');
  assert.ok(select, 'dropdown rendered from optionsFrom');
  // Options: All, EMEA, APAC (3 <option> children).
  assert.equal(select.children.length, 3, 'All + two region choices');
});

test('a search param control applies typed text to the parameter (debounced)', async function () {
  var live = [];
  function LiveCX(id, data, config) {
    var inst = { id: id, data: data, config: config, updates: [] };
    inst.updateData = function (d) { inst.updates.push(d); };
    live.push(inst);
    return inst;
  }
  function q(url) {
    var m = /q=([^&]+)/.exec(url);
    var body = JSON.stringify({ y: { vars: ['R'], smps: [m ? decodeURIComponent(m[1]) : 'all'], data: [[1]] } });
    return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve(body); } });
  }
  var spec = {
    id: 'search',
    params: { term: { value: null } },
    layout: { cols: 12, items: [
      { panel: 'box', x: 0, y: 0, w: 3, h: 1 },
      { panel: 'bar', x: 0, y: 1, w: 6, h: 3 }
    ] },
    data: { rows: { kind: 'connector', url: '/api/data', query: { q: '$term' }, ttl: 0 } },
    panels: {
      box: { type: 'control', mode: 'param', param: 'term', style: 'search', debounce: 0 },
      bar: { dataRef: 'rows', config: { graphType: 'Bar' } }
    }
  };
  var container = document.createElement('div');
  document.body.appendChild(container);
  var handle = await renderDashboard(spec, container, { CanvasXpress: LiveCX, fetch: q });
  await handle.ready;

  var input = container.querySelector('.cxd-annctl-search');
  assert.ok(input, 'search box rendered');
  input.value = 'acme';
  input.dispatchEvent('input');
  await new Promise(function (r) { setTimeout(r, 0); });
  assert.equal(live[0].updates.length, 1, 'bound panel updated once');
  assert.equal(live[0].updates[0].y.smps[0], 'acme');
});

test('clicking a mark sets a dashboard param (cross-filter) and refreshes bound panels', async function () {
  var made = [];
  function ClickCX(id, data, config, events) {
    var inst = { id: id, data: data, config: config, events: events, updates: [] };
    inst.updateData = function (d) { inst.updates.push(d); };
    made.push(inst);
    return inst;
  }
  function q(url) {
    var m = /region=([^&]+)/.exec(url);
    var body = JSON.stringify({ y: { vars: ['R'], smps: [m ? decodeURIComponent(m[1]) : 'all'], data: [[1]] } });
    return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve(body); } });
  }
  var spec = {
    id: 'xfilter',
    params: { region: { value: null } },
    layout: { cols: 12, items: [
      { panel: 'src', x: 0, y: 0, w: 6, h: 3 },
      { panel: 'dst', x: 6, y: 0, w: 6, h: 3 }
    ] },
    data: {
      all: { kind: 'inline', value: { y: { vars: ['R'], smps: ['EMEA', 'APAC'], data: [[1, 2]] } } },
      detail: { kind: 'connector', url: '/api/data', query: { region: '$region' }, ttl: 0 }
    },
    panels: {
      src: { dataRef: 'all', clickParam: 'region', config: { graphType: 'Bar' } },
      dst: { dataRef: 'detail', config: { graphType: 'Bar' } }
    }
  };
  var container = document.createElement('div');
  document.body.appendChild(container);
  var handle = await renderDashboard(spec, container, { CanvasXpress: ClickCX, fetch: q });
  await handle.ready;

  var src = made.find(function (m) { return m.config.graphType === 'Bar' && m.events && typeof m.events.click === 'function'; });
  assert.ok(src, 'source panel got a click handler');
  var dst = made.find(function (m) { return m.id !== src.id; });
  assert.equal(dst.updates.length, 0);

  // Simulate a CanvasXpress click on the "EMEA" sample.
  src.events.click({ y: { smps: ['EMEA'] } }, {}, null);
  await new Promise(function (r) { setTimeout(r, 0); });
  assert.equal(dst.updates.length, 1, 'the other panel re-queried on click');
  assert.equal(dst.updates[0].y.smps[0], 'EMEA');
});

// --- kind:"join" sources ---

/**
 * A fetch stub serving a region-scoped "sales" source and a static "clin"
 * source, counting calls per source.
 * @returns {function} fetch stub with `.calls` = { sales, clin }.
 */
function blendFetch() {
  var fn = function (url) {
    var body;
    if (/source=clin/.test(url)) {
      fn.calls.clin++;
      body = { y: { vars: ['Dose'], smps: ['EMEA', 'APAC', 'none'], data: [[1, 2, 3]] }, x: { Arm: ['drug', 'placebo', 'drug'] } };
    } else {
      fn.calls.sales++;
      var m = /region=([^&]+)/.exec(url);
      body = { y: { vars: ['R'], smps: [m ? decodeURIComponent(m[1]) : 'none'], data: [[fn.calls.sales]] } };
    }
    var text = JSON.stringify(body);
    return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve(text); } });
  };
  fn.calls = { sales: 0, clin: 0 };
  return fn;
}

var BLEND_SPEC = {
  id: 'blend',
  params: { region: { value: null, type: 'string' } },
  layout: { cols: 12, items: [
    { panel: 'pick', x: 0, y: 0, w: 3, h: 1 },
    { panel: 'raw', x: 0, y: 1, w: 6, h: 3 },
    { panel: 'joined', x: 6, y: 1, w: 6, h: 3 }
  ] },
  data: {
    sales: { kind: 'connector', url: '/api/data?source=sales', query: { region: '$region' } },
    clin: { kind: 'connector', url: '/api/data?source=clin' },
    blend: { kind: 'join', left: 'sales', right: 'clin', how: 'left' }
  },
  panels: {
    pick: { type: 'control', mode: 'param', param: 'region', style: 'dropdown', options: ['EMEA', 'APAC'] },
    raw: { dataRef: 'sales', config: { graphType: 'Bar' } },
    joined: { dataRef: 'blend', config: { graphType: 'Bar' } }
  }
};

/**
 * CX stub whose instances record `updateData` calls.
 * @param {object[]} live - Array collecting the instances.
 * @returns {function} Constructor.
 */
function recordingCX(live) {
  return function (id, data, config) {
    var inst = { id: id, data: data, config: config, updates: [] };
    inst.updateData = function (d) { inst.updates.push(d); };
    live.push(inst);
    return inst;
  };
}

test('a join panel renders the blended data and shares its inputs\' fetches', async function () {
  var live = [];
  var fetchStub = blendFetch();
  var container = document.createElement('div');
  document.body.appendChild(container);
  var handle = await renderDashboard(BLEND_SPEC, container, {
    CanvasXpress: recordingCX(live), fetch: fetchStub, cache: new Map()
  });
  await handle.ready;
  assert.deepEqual(fetchStub.calls, { sales: 1, clin: 1 }, 'the join reused the raw panel\'s sales fetch');
  var joined = live.filter(function (i) { return i.data.y.vars.length === 2; })[0];
  assert.ok(joined, 'join panel rendered');
  assert.deepEqual(joined.data.y.vars, ['R', 'Dose']);
  assert.deepEqual(joined.data.x, { Arm: ['drug'] });
  handle.destroy();
});

test('a param change re-queries the input and live-updates the join panel too', async function () {
  var live = [];
  var fetchStub = blendFetch();
  var container = document.createElement('div');
  document.body.appendChild(container);
  var handle = await renderDashboard(BLEND_SPEC, container, {
    CanvasXpress: recordingCX(live), fetch: fetchStub, cache: new Map()
  });
  await handle.ready;

  var select = container.querySelector('.cxd-annctl-select');
  select.value = '2';   // [All, EMEA, APAC] -> APAC
  select.dispatchEvent('change');
  await delay(0);
  await delay(0);

  assert.equal(fetchStub.calls.sales, 2, 'sales re-queried once (shared by raw + join)');
  var raw = live[0];
  var joined = live[1];
  assert.equal(raw.updates.length, 1);
  assert.equal(raw.updates[0].y.smps[0], 'APAC');
  assert.equal(joined.updates.length, 1, 'join panel live-updated');
  assert.deepEqual(joined.updates[0].y.smps, ['APAC']);
  assert.deepEqual(joined.updates[0].y.data, [[2], [2]]);
  assert.deepEqual(joined.updates[0].x, { Arm: ['placebo'] });
  handle.destroy();
});

test('a scheduled refresh of an input recomputes the join panel', async function () {
  var live = [];
  var fetchStub = blendFetch();
  var spec = JSON.parse(JSON.stringify(BLEND_SPEC));
  spec.data.sales.refresh = 0.02; // 20ms
  var container = document.createElement('div');
  var handle = await renderDashboard(spec, container, {
    CanvasXpress: recordingCX(live), fetch: fetchStub, cache: new Map()
  });
  await handle.ready;
  await delay(70);
  handle.destroy();
  var joined = live[1];
  assert.ok(joined.updates.length >= 1, 'join panel updated after the input refreshed');
  var last = joined.updates[joined.updates.length - 1];
  assert.deepEqual(last.y.vars, ['R', 'Dose']);
  assert.ok(last.y.data[0][0] >= 2, 'join carries the refreshed sales value');
  assert.equal(fetchStub.calls.clin, 1, 'the unrefreshed input is not refetched');
});

// --- cross-source marking & filtering (spec.relationships) ---

var REL_SPEC = {
  id: 'rel',
  layout: { cols: 12, items: [
    { panel: 'expr', x: 0, y: 0, w: 4, h: 3 },
    { panel: 'clin', x: 4, y: 0, w: 4, h: 3 },
    { panel: 'genes', x: 8, y: 0, w: 4, h: 3 },
    { panel: 'arm', x: 0, y: 3, w: 3, h: 1 }
  ] },
  relationships: [
    { left: 'expr', right: 'clin', on: { left: 'smps', right: 'patient_id' } },
    { left: 'expr', right: 'genes', on: { left: 'Top', right: 'vars' } }
  ],
  data: {
    expr: { kind: 'inline', value: { y: { vars: ['GeneA'], smps: ['p1', 'p2', 'p3'], data: [[1, 2, 3]] }, x: { Top: ['TP53', 'EGFR', 'MYC'] } } },
    clin: { kind: 'inline', value: { y: { vars: ['Age'], smps: ['c1', 'c2', 'c3', 'c4'], data: [[61, 55, 70, 48]] },
      x: { patient_id: ['p3', 'p1', 'p2', 'p2'], Arm: ['drug', 'placebo', 'drug', 'placebo'] } } },
    genes: { kind: 'inline', axis: 'vars', value: { y: { vars: ['TP53', 'EGFR', 'MYC'], smps: ['logFC', 'P'], data: [[1, 2], [3, 4], [5, 6]] } } }
  },
  panels: {
    expr: { dataRef: 'expr', config: { graphType: 'Bar' } },
    clin: { dataRef: 'clin', config: { graphType: 'Bar', highlightSmp: ['c1'] } },
    genes: { dataRef: 'genes', config: { graphType: 'Scatter2D' } },
    arm: { type: 'control', mode: 'filter', dataRef: 'clin', compartment: 'x', annotation: 'Arm', style: 'dropdown' }
  }
};

/**
 * CX stub exposing what marking/filtering touch: data, events, highlight
 * config, draw(), and the filter API — all recorded.
 * @param {object[]} live - Array collecting the instances.
 * @returns {function} Constructor (with a static `selector`).
 */
function markingCX(live) {
  function MarkCX(id, data, config, events) {
    var inst = {
      id: id, data: data, config: config, events: events || {}, draws: 0, filters: [],
      highlightSmp: config.highlightSmp || [], highlightVar: config.highlightVar || [], highlightMode: 'highlight'
    };
    inst.draw = function () { inst.draws++; };
    inst.resetDataFilter = function () { inst.filters.push(['reset']); };
    inst.modifyFilter = function (type, annotation, op, value) { inst.filters.push(['annotation', annotation, value]); };
    inst.filterUserData = function (target, ns, op, values) { inst.filters.push([target, values]); };
    live.push(inst);
    return inst;
  }
  MarkCX.selector = { smps: {}, vars: {} };
  return MarkCX;
}

/**
 * Find the stub instance bound to a panel id.
 * @param {object[]} live - Instances.
 * @param {string} panel - Panel id.
 * @returns {object} The instance.
 */
function panelInst(live, panel) {
  return live.filter(function (i) { return i.id.indexOf('-panel-' + panel + '-') !== -1; })[0];
}

test('a selection marks the related rows of panels on related sources', async function () {
  var live = [];
  var CX = markingCX(live);
  var container = document.createElement('div');
  document.body.appendChild(container);
  var handle = await renderDashboard(REL_SPEC, container, { CanvasXpress: CX });
  await handle.ready;
  var expr = panelInst(live, 'expr');
  var clin = panelInst(live, 'clin');
  var genes = panelInst(live, 'genes');
  assert.equal(typeof expr.events.select, 'function', 'bound panels get a select hook');

  // The engine's selector holds p2 (a Bar click); the engine then fires select.
  CX.selector = { smps: { p2: true }, vars: { GeneA: true } };
  expr.events.select.call(expr, {});
  await delay(0);
  assert.deepEqual(clin.highlightSmp, ['c3', 'c4']);
  assert.equal(clin.highlightMode, 'focus');
  assert.deepEqual(genes.highlightVar, ['EGFR']);
  assert.deepEqual(genes.highlightSmp, []);
  assert.ok(clin.draws >= 1 && genes.draws >= 1, 'marked panels redrawn');
  assert.deepEqual(expr.highlightSmp, [], 'the origin keeps its native selection');

  // An empty selection (Esc / click on empty space) restores every panel.
  CX.selector = { smps: {}, vars: {} };
  expr.events.select.call(expr, {});
  await delay(0);
  assert.deepEqual(clin.highlightSmp, ['c1'], 'author highlight restored');
  assert.equal(clin.highlightMode, 'highlight');
  assert.deepEqual(genes.highlightVar, []);
  handle.destroy();
});

test('a selection with no related rows dims the related panel entirely', async function () {
  var live = [];
  var CX = markingCX(live);
  var container = document.createElement('div');
  var spec = JSON.parse(JSON.stringify(REL_SPEC));
  spec.markingMode = 'ghost';
  // No clinical row points at p1 any more.
  spec.data.clin.value.x.patient_id = ['p3', 'p9', 'p2', 'p2'];
  var handle = await renderDashboard(spec, container, { CanvasXpress: CX });
  await handle.ready;
  var clin = panelInst(live, 'clin');
  var genes = panelInst(live, 'genes');
  var expr = panelInst(live, 'expr');
  // Mark TP53 (KRAS is not a row of genes and is ignored): TP53 -> p1 -> no clin row.
  CX.selector = { smps: {}, vars: { KRAS: true, TP53: true } };
  genes.events.select.call(genes, {});
  await delay(0);
  assert.deepEqual(expr.highlightSmp, ['p1']);
  assert.equal(expr.highlightMode, 'ghost', 'spec.markingMode applies');
  assert.equal(clin.highlightSmp.length, 1);
  assert.ok(clin.data.y.smps.indexOf(clin.highlightSmp[0]) === -1, 'a name no row carries: everything dimmed');
  handle.destroy();
});

test('a filter pick narrows panels on related sources that lack the annotation', async function () {
  var live = [];
  var CX = markingCX(live);
  var container = document.createElement('div');
  document.body.appendChild(container);
  var handle = await renderDashboard(REL_SPEC, container, { CanvasXpress: CX });
  await handle.ready;
  var expr = panelInst(live, 'expr');
  var clin = panelInst(live, 'clin');
  var genes = panelInst(live, 'genes');
  [expr, clin, genes].forEach(function (i) { i.filters = []; });

  var select = container.querySelector('.cxd-annctl-select');
  select.value = '1';   // [All, drug, placebo] -> drug (c1 -> p3, c3 -> p2)
  select.dispatchEvent('change');
  await delay(0);

  assert.deepEqual(clin.filters.slice(1), [['annotation', 'Arm', 'drug']], 'native annotation filter');
  assert.deepEqual(expr.filters.slice(1), [['filterSmpBy', ['p2', 'p3']]], 'related samples kept');
  assert.deepEqual(genes.filters.slice(1), [['filterVarBy', ['EGFR', 'MYC']]], 'two hops, variables axis');

  select.value = '0';   // All
  select.dispatchEvent('change');
  await delay(0);
  assert.deepEqual(expr.filters[expr.filters.length - 1], ['reset'], 'All clears the related filter');
  handle.destroy();
});

test('markingMode "filter": a selection cross-filters related panels, leaving the origin', async function () {
  var live = [];
  var CX = markingCX(live);
  var container = document.createElement('div');
  document.body.appendChild(container);
  var spec = JSON.parse(JSON.stringify(REL_SPEC));
  spec.markingMode = 'filter';
  var handle = await renderDashboard(spec, container, { CanvasXpress: CX });
  await handle.ready;
  var expr = panelInst(live, 'expr');
  var clin = panelInst(live, 'clin');
  var genes = panelInst(live, 'genes');
  [expr, clin, genes].forEach(function (i) { i.filters = []; });

  // Select p2 in expr: clin relates via patient_id (p2 -> c3, c4), genes via
  // Top (p2 -> EGFR). The origin panel is never narrowed by its own selection.
  CX.selector = { smps: { p2: true }, vars: { GeneA: true } };
  expr.events.select.call(expr, {});
  await delay(0);
  assert.deepEqual(clin.filters.slice(1), [['filterSmpBy', ['c3', 'c4']]], 'related samples filtered, not highlighted');
  assert.deepEqual(genes.filters.slice(1), [['filterVarBy', ['EGFR']]], 'related variables filtered (second hop)');
  assert.deepEqual(expr.filters[expr.filters.length - 1], ['reset'], 'the origin panel is left unfiltered');
  assert.deepEqual(clin.highlightSmp, ['c1'], 'filter mode does not touch highlight state');
  var chip = container.querySelector('.cxd-xfilter-reset');
  assert.ok(chip && chip.style.display !== 'none', 'the reset control appears while cross-filtering');

  // The reset control clears the cross-filter on every related panel.
  [expr, clin, genes].forEach(function (i) { i.filters = []; });
  chip.onclick();
  await delay(0);
  assert.deepEqual(clin.filters[clin.filters.length - 1], ['reset'], 'reset clears the cross-filter');
  assert.deepEqual(genes.filters[genes.filters.length - 1], ['reset'], 'genes cross-filter cleared too');
  assert.equal(chip.style.display, 'none', 'the reset control hides once cleared');

  // A genuine empty selection (an empty-space click, well after the real one)
  // also clears it.
  CX.selector = { smps: { p2: true }, vars: { GeneA: true } };
  expr.events.select.call(expr, {});
  await delay(0);
  assert.ok(chip.style.display !== 'none', 'cross-filtering again re-shows the control');
  [expr, clin, genes].forEach(function (i) { i.filters = []; });
  await delay(160); // past the spurious-deselect window, so this empty is a real clear
  CX.selector = { smps: {}, vars: {} };
  expr.events.select.call(expr, {});
  await delay(0);
  assert.deepEqual(clin.filters[clin.filters.length - 1], ['reset'], 'empty selection clears the cross-filter');
  assert.equal(chip.style.display, 'none', 'and hides the reset control');
  handle.destroy();
});

test('markingMode "filter": a bar chart\'s auto-deselect does not wipe the cross-filter', async function () {
  var live = [];
  var CX = markingCX(live);
  var container = document.createElement('div');
  document.body.appendChild(container);
  var spec = JSON.parse(JSON.stringify(REL_SPEC));
  spec.markingMode = 'filter';
  var handle = await renderDashboard(spec, container, { CanvasXpress: CX });
  await handle.ready;
  var expr = panelInst(live, 'expr');
  var clin = panelInst(live, 'clin');
  [expr, clin].forEach(function (i) { i.filters = []; });

  // A bar reports the pick, then fires select again EMPTY ~instantly as it
  // auto-deselects. The second (spurious) empty must NOT clear the filter.
  CX.selector = { smps: { p2: true }, vars: { GeneA: true } };
  expr.events.select.call(expr, {});
  await delay(0);
  CX.selector = { smps: {}, vars: {} };
  expr.events.select.call(expr, {});   // spurious empty, immediately after
  await delay(0);
  var chip = container.querySelector('.cxd-xfilter-reset');
  assert.ok(chip && chip.style.display !== 'none', 'the cross-filter survives the auto-deselect');
  assert.deepEqual(clin.filters[clin.filters.length - 1], ['filterSmpBy', ['c3', 'c4']],
    'related panel stays filtered to the picked rows');
  handle.destroy();
});

test('markingMode "filter": Escape clears the cross-filter (the engine advertises it)', async function () {
  var live = [];
  var CX = markingCX(live);
  var container = document.createElement('div');
  document.body.appendChild(container);
  var spec = JSON.parse(JSON.stringify(REL_SPEC));
  spec.markingMode = 'filter';
  var handle = await renderDashboard(spec, container, { CanvasXpress: CX });
  await handle.ready;
  var expr = panelInst(live, 'expr');
  var clin = panelInst(live, 'clin');

  CX.selector = { smps: { p2: true }, vars: { GeneA: true } };
  expr.events.select.call(expr, {});
  await delay(0);
  var chip = container.querySelector('.cxd-xfilter-reset');
  assert.ok(chip && chip.style.display !== 'none', 'cross-filter is active');

  [expr, clin].forEach(function (i) { i.filters = []; });
  document.dispatchEvent('keydown', { key: 'Escape' });
  await delay(0);
  assert.equal(chip.style.display, 'none', 'Escape hides the reset control');
  assert.deepEqual(clin.filters[clin.filters.length - 1], ['reset'], 'Escape reopens the cross-filtered panel');
  handle.destroy();
});

// --- Filters panel (type:"filters") + filter schemes ---

/**
 * REL_SPEC plus a Filters panel over clin and a declared scheme.
 * @returns {object} Spec.
 */
function filtersSpec() {
  var spec = JSON.parse(JSON.stringify(REL_SPEC));
  delete spec.panels.arm;
  spec.layout.items = spec.layout.items.filter(function (it) { return it.panel !== 'arm'; });
  spec.layout.items.push({ panel: 'filters', x: 0, y: 3, w: 3, h: 4 });
  spec.panels.filters = { type: 'filters', dataRef: 'clin', fields: ['Arm', 'Age'] };
  spec.filterSchemes = { 'Drug arm': [{ dataRef: 'clin', field: 'Arm', values: ['drug'] }] };
  return spec;
}

/**
 * The checkbox for one value in a Filters panel.
 * @param {HTMLElement} container - Dashboard container.
 * @param {string} value - Value.
 * @returns {object} The checkbox element.
 */
function valueBox(container, value) {
  return container.querySelectorAll('.cxd-filters-cb').filter(function (b) { return b.value === value; })[0];
}

test('a Filters panel filters its source and, through relationships, the others', async function () {
  var live = [];
  var CX = markingCX(live);
  var container = document.createElement('div');
  document.body.appendChild(container);
  var handle = await renderDashboard(filtersSpec(), container, { CanvasXpress: CX });
  await handle.ready;
  var expr = panelInst(live, 'expr');
  var clin = panelInst(live, 'clin');
  var genes = panelInst(live, 'genes');
  assert.deepEqual(container.querySelectorAll('.cxd-filters-label').map(function (l) { return l.textContent; }), ['Arm', 'Age']);
  assert.equal(container.querySelector('.cxd-panel-title').textContent, 'Filters', 'default title');
  [expr, clin, genes].forEach(function (i) { i.filters = []; });

  var placebo = valueBox(container, 'placebo');
  placebo.checked = false;
  placebo.dispatchEvent('change');
  assert.deepEqual(handle.getFilterState(), [{ dataRef: 'clin', field: 'Arm', values: ['drug'] }]);
  assert.deepEqual(clin.filters.slice(1), [['filterSmpBy', ['c1', 'c3']]], 'own source: row filter');
  assert.deepEqual(expr.filters.slice(1), [['filterSmpBy', ['p2', 'p3']]], 'related source, in its row order');
  assert.deepEqual(genes.filters.slice(1), [['filterVarBy', ['EGFR', 'MYC']]], 'two hops');

  // Narrow further with a range: Age >= 65 keeps c3 (70) only.
  var min = container.querySelector('.cxd-filters-min');
  min.value = '65';
  min.dispatchEvent('change');
  assert.deepEqual(clin.filters[clin.filters.length - 1], ['filterSmpBy', ['c3']]);
  assert.deepEqual(expr.filters[expr.filters.length - 1], ['filterSmpBy', ['p2']]);

  // Reset clears the state and every panel's filter.
  container.querySelector('.cxd-filters-reset').dispatchEvent('click');
  assert.deepEqual(handle.getFilterState(), []);
  assert.deepEqual(expr.filters[expr.filters.length - 1], ['reset']);
  assert.equal(valueBox(container, 'placebo').checked, true, 'panel repainted');
  handle.destroy();
});

test('Filters panel in the Data Filter style: cards, live "visible / total" counts, Select All, value and field search', async function () {
  var live = [];
  var container = document.createElement('div');
  document.body.appendChild(container);
  var handle = await renderDashboard(filtersSpec(), container, { CanvasXpress: markingCX(live) });
  await handle.ready;
  var cards = container.querySelectorAll('.cxd-filters-field');
  assert.equal(cards.length, 2);
  assert.ok(cards.every(function (c) { return c.classList.contains('cX-DataFilter-Container-Hoverable'); }), 'the Data Filter card class');
  var counts = function () {
    var out = {};
    container.querySelectorAll('.cxd-filters-check').forEach(function (row) {
      var badge = row.querySelector('.cX-DataFilter-Count');
      if (badge) out[row.querySelector('label').textContent] = badge.textContent;
    });
    return out;
  };
  assert.deepEqual(counts(), { drug: '2 / 2', placebo: '2 / 2' });

  // A range on Age (>= 65 keeps c3, a drug patient) updates the Arm badges live.
  var min = container.querySelector('.cxd-filters-min');
  min.value = '65';
  min.dispatchEvent('change');
  assert.deepEqual(counts(), { drug: '1 / 2', placebo: '0 / 2' });
  container.querySelector('.cxd-filters-reset').dispatchEvent('click');

  // (Select All): off filters every row out, on clears the filter; mixed when partial.
  var all = container.querySelector('.cxd-filters-all').querySelector('input');
  assert.equal(all.checked, true);
  all.checked = false;
  all.dispatchEvent('change');
  assert.deepEqual(handle.getFilterState(), [{ dataRef: 'clin', field: 'Arm', values: [] }]);
  assert.equal(valueBox(container, 'drug').checked, false);
  all = container.querySelector('.cxd-filters-all').querySelector('input');
  all.checked = true;
  all.dispatchEvent('change');
  assert.deepEqual(handle.getFilterState(), []);
  var placebo = valueBox(container, 'placebo');
  placebo.checked = false;
  placebo.dispatchEvent('change');
  all = container.querySelector('.cxd-filters-all').querySelector('input');
  assert.equal(all.checked, false);
  assert.equal(all.indeterminate, true, 'mixed while only some values are picked');

  // "Search values…" hides non-matching rows; "Search filters…" hides non-matching cards.
  var valSearch = container.querySelector('.cxd-filters-valsearch');
  valSearch.value = 'pla';
  valSearch.dispatchEvent('input');
  var shown = container.querySelectorAll('.cxd-filters-check').filter(function (r) {
    return r.style.display !== 'none' && !r.classList.contains('cxd-filters-all');
  }).map(function (r) { return r.querySelector('label').textContent; });
  assert.deepEqual(shown, ['placebo']);
  var find = container.querySelector('.cxd-filters-find');
  find.value = 'ag';
  find.dispatchEvent('input');
  assert.deepEqual(container.querySelectorAll('.cxd-filters-field').map(function (c) { return c.style.display; }), ['none', '']);
  handle.destroy();
});

test('filter schemes: pick a declared scheme, save the current state as a new one', async function () {
  var live = [];
  var CX = markingCX(live);
  var saved = null;
  var container = document.createElement('div');
  document.body.appendChild(container);
  var handle = await renderDashboard(filtersSpec(), container, {
    CanvasXpress: CX, onFilterSchemesChange: function (s) { saved = s; }
  });
  await handle.ready;

  var scheme = container.querySelector('.cxd-filters-scheme');
  scheme.value = 'Drug arm';
  scheme.dispatchEvent('change');
  assert.deepEqual(handle.getFilterState(), [{ dataRef: 'clin', field: 'Arm', values: ['drug'] }]);
  assert.equal(valueBox(container, 'placebo').checked, false, 'scheme shown in the panel');

  container.querySelector('.cxd-filters-scheme-name').value = 'Old drug';
  var min = container.querySelector('.cxd-filters-min');
  min.value = '65';
  min.dispatchEvent('change');
  container.querySelector('.cxd-filters-save').dispatchEvent('click');
  assert.deepEqual(saved['Old drug'], [
    { dataRef: 'clin', field: 'Arm', values: ['drug'] },
    { dataRef: 'clin', field: 'Age', min: 65 }
  ]);
  assert.deepEqual(Object.keys(handle.getFilterSchemes()), ['Drug arm', 'Old drug']);
  assert.equal(container.querySelector('.cxd-filters-scheme').value, 'Old drug');

  // setFilterState restores a view programmatically and repaints the panel.
  handle.setFilterState([{ dataRef: 'clin', field: 'Arm', values: ['placebo'] }]);
  assert.equal(valueBox(container, 'drug').checked, false);
  // No Age bound: the min box shows the slider's lower end (pretty(48..70) = 45..70).
  assert.equal(container.querySelector('.cxd-filters-min').value, '45');
  handle.destroy();
});

test('filters range slider: drag a thumb to filter, back to its end to clear', async function () {
  var live = [];
  var CX = markingCX(live);
  var container = document.createElement('div');
  document.body.appendChild(container);
  var handle = await renderDashboard(filtersSpec(), container, { CanvasXpress: CX });
  await handle.ready;
  var ranges = container.querySelectorAll('.cxd-range-input');
  assert.equal(ranges.length, 2, 'two thumbs');
  assert.deepEqual([ranges[0].min, ranges[0].max], ['45', '70'], 'pretty extent of Age 48..70');
  var ticks = container.querySelectorAll('.cxd-range-tick-label').map(function (t) { return t.textContent; });
  assert.deepEqual(ticks, ['45', '50', '55', '60', '65', '70']);

  // Dragging updates the value live; releasing filters.
  ranges[0].value = '60';
  ranges[0].dispatchEvent('input');
  assert.equal(container.querySelector('.cxd-filters-min').value, '60');
  assert.deepEqual(handle.getFilterState(), [], 'no filter until release');
  ranges[0].dispatchEvent('change');
  assert.deepEqual(handle.getFilterState(), [{ dataRef: 'clin', field: 'Age', min: 60 }]);

  // The max thumb cannot pass the min thumb.
  ranges[1].value = '50';
  ranges[1].dispatchEvent('input');
  assert.equal(container.querySelector('.cxd-filters-max').value, '60');

  // Back to the ends = unbounded = no filter.
  ranges = container.querySelectorAll('.cxd-range-input');
  ranges[1].value = '70';
  ranges[1].dispatchEvent('input');
  ranges[0].value = '45';
  ranges[0].dispatchEvent('input');
  ranges[0].dispatchEvent('change');
  assert.deepEqual(handle.getFilterState(), []);
  handle.destroy();
});

test('filters range slider: large values get short tick labels and a fitted number box', async function () {
  var live = [];
  var CX = markingCX(live);
  var spec = filtersSpec();
  spec.data.clin.value.y.data = [[61e6, 55e6, 70e6, 48e6]];
  var container = document.createElement('div');
  document.body.appendChild(container);
  var handle = await renderDashboard(spec, container, { CanvasXpress: CX });
  await handle.ready;
  var ticks = container.querySelectorAll('.cxd-range-tick-label').map(function (t) { return t.textContent; });
  assert.deepEqual(ticks, ['45M', '50M', '55M', '60M', '65M', '70M']);
  var min = container.querySelector('.cxd-filters-min');
  assert.equal(min.value, '45000000', 'the editable box keeps the exact number');
  assert.equal(min.style.fontSize, '13px', 'an 8-character value shrinks to fit the box');
  var shown = container.querySelectorAll('.cxd-range-shown').map(function (n) { return n.textContent; });
  assert.deepEqual(shown, ['45M', '70M'], 'a short label is shown over the boxes while they are not edited');
  handle.destroy();
});

// --- kind:"function" sources ---

test('a function panel re-runs when its $param arg or an input changes', async function () {
  var live = [];
  var runs = [];
  function fetchStub(url, init) {
    var text;
    if (/functions\/run/.test(url)) {
      var body = JSON.parse(init.body);
      runs.push(body);
      text = JSON.stringify({ data: { y: { vars: ['k'], smps: [String(body.params.k)], data: [[body.inputs.sales.data.y.data[0][0]]] } } });
    } else {
      var m = /region=([^&]+)/.exec(url);
      text = JSON.stringify({ y: { vars: ['R'], smps: ['s'], data: [[m ? m[1].length : 0]] } });
    }
    return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve(text); } });
  }
  var spec = {
    id: 'fn',
    params: { k: { value: 1 }, region: { value: null } },
    layout: { cols: 12, items: [{ panel: 'out', x: 0, y: 0, w: 6, h: 3 }] },
    data: {
      sales: { kind: 'connector', url: '/api/data?source=sales', query: { region: '$region' } },
      scored: { kind: 'function', language: 'python', code: 'result = sales', inputs: ['sales'], args: { k: '$k' } }
    },
    panels: { out: { dataRef: 'scored', config: { graphType: 'Bar' } } }
  };
  var container = document.createElement('div');
  var handle = await renderDashboard(spec, container, { CanvasXpress: recordingCX(live), fetch: fetchStub, cache: new Map() });
  await handle.ready;
  assert.equal(runs.length, 1);
  assert.deepEqual(live[0].data.y.smps, ['1']);

  await handle.setParam('k', 5);            // an arg of the function
  assert.equal(runs.length, 2);
  assert.deepEqual(live[0].updates[0].y.smps, ['5']);

  await handle.setParam('region', 'EMEA');  // re-queries its input, then re-runs it
  assert.equal(runs.length, 3);
  assert.deepEqual(live[0].updates[1].y.data, [[4]]);
  handle.destroy();
});

test('a chart fed by a data function has a Code button showing the function and the config', async function () {
  var live = [];
  function fetchStub() {
    var text = JSON.stringify({ data: { y: { vars: ['rho'], smps: ['A', 'B'], data: [[0.1, -0.2]] } } });
    return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve(text); } });
  }
  var spec = {
    id: 'fncode',
    layout: { cols: 12, items: [
      { panel: 'out', x: 0, y: 0, w: 6, h: 3 },
      { panel: 'raw', x: 6, y: 0, w: 6, h: 3 },
      { panel: 'quiet', x: 0, y: 3, w: 6, h: 3 }
    ] },
    data: {
      a: { kind: 'inline', value: { y: { vars: ['v'], smps: ['s1'], data: [[1]] } } },
      b: { kind: 'inline', value: { y: { vars: ['w'], smps: ['s1'], data: [[2]] } } },
      ab: { kind: 'join', left: 'a', right: 'b', on: { left: 'smps', right: 'smps' } },
      scored: { kind: 'function', language: 'r', code: 'result <- ab', inputs: ['ab'] }
    },
    panels: {
      out: { title: 'Scored', dataRef: 'scored', config: { graphType: 'Bar' } },
      raw: { title: 'Raw', dataRef: 'a', config: { graphType: 'Bar' } },
      quiet: { title: 'Quiet', dataRef: 'scored', showCode: false, config: { graphType: 'Bar' } }
    }
  };
  var container = document.createElement('div');
  var handle = await renderDashboard(spec, container, { CanvasXpress: recordingCX(live), fetch: fetchStub, cache: new Map() });
  await handle.ready;
  var buttons = container.querySelectorAll('.cxd-code-btn');
  assert.equal(buttons.length, 1, 'only the function-fed panel without showCode:false');
  assert.equal(container.querySelectorAll('.cxd-panel-title-text')[0].textContent, 'Scored');

  buttons[0].dispatchEvent('click');
  var dialog = container.querySelector('.cxd-code-dialog');
  assert.ok(dialog, 'dialog opened');
  var steps = container.querySelectorAll('.cxd-code-step-title').map(function (s) { return s.textContent; });
  assert.equal(steps.length, 5, 'a, b, the join, the function, the chart');
  assert.ok(/join of a and b/.test(steps[2]));
  assert.ok(/R data function/.test(steps[3]));
  var blocks = container.querySelectorAll('.cxd-code-block').map(function (b) {
    return (b.childNodes || b.children)[1].textContent;   // [Copy button, pre]
  });
  assert.deepEqual(blocks, ['result <- ab', JSON.stringify({ graphType: 'Bar' }, null, 2)]);

  container.querySelector('.cxd-code-close').dispatchEvent('click');
  assert.equal(container.querySelector('.cxd-code-dialog'), null, 'closed');
  handle.destroy();
});

// --- transpose: one point per table row for scatter / KaplanMeier ---

import { shouldTranspose } from '../src/renderDashboard.js';

var TABLE = { y: { vars: ['time', 'event', 'biomarker'], smps: ['p1', 'p2', 'p3'], data: [[5, 9, 3], [1, 0, 1], [2.4, 3.1, 1.8]] }, x: { arm: ['a', 'b', 'a'] } };

test('shouldTranspose: automatic for scatter-type axes naming only variables; explicit wins', function () {
  var scatter = { config: { graphType: 'Scatter2D', xAxis: ['time'], yAxis: ['biomarker'] } };
  assert.equal(shouldTranspose(scatter, TABLE), true);
  assert.equal(shouldTranspose({ config: { graphType: 'KaplanMeier', xAxis: ['time'], yAxis: ['event'] } }, TABLE), true);
  assert.equal(shouldTranspose({ config: { graphType: 'Scatter2D', xAxis: ['p1'], yAxis: ['p2'] } }, TABLE), false, 'CX-native: axes are samples');
  assert.equal(shouldTranspose({ config: { graphType: 'Bar', xAxis: ['time'] } }, TABLE), false, 'not a scatter type');
  assert.equal(shouldTranspose({ config: { graphType: 'Scatter2D' } }, TABLE), false, 'no axes named');
  assert.equal(shouldTranspose(Object.assign({ transpose: false }, scatter), TABLE), false);
  assert.equal(shouldTranspose({ transpose: true, config: { graphType: 'Bar' } }, TABLE), true);
  assert.equal(shouldTranspose({ config: { graphType: 'Pie', xAxis: ['biomarker'] } }, TABLE), true, 'a pie of one column: one slice per row');
  assert.equal(shouldTranspose({ config: { graphType: 'Pie' } }, TABLE), false, 'a multi-column pie with no axis keeps its native form');
  var oneColumn = { y: { vars: ['Revenue'], smps: ['North', 'South'], data: [[820, 640]] } };
  assert.equal(shouldTranspose({ config: { graphType: 'Pie' } }, oneColumn), true, 'one column, several rows: slices per row');
  assert.equal(shouldTranspose({ config: { graphType: 'Pie' } }, { y: { vars: ['R'], smps: ['a'], data: [[1]] } }), false);
});

test('a transposed panel gets transposed data at render and on live updates, and marks along the flipped axis', async function () {
  var live = [];
  var CX = markingCX(live);
  var spec = {
    id: 'tr',
    params: { k: { value: 1 } },
    layout: { cols: 12, items: [{ panel: 'sc', x: 0, y: 0, w: 6, h: 3 }, { panel: 'bar', x: 6, y: 0, w: 6, h: 3 }] },
    relationships: [{ left: 'labs', right: 'trial', on: { left: 'patient', right: 'smps' } }],
    data: {
      trial: { kind: 'inline', value: TABLE },
      labs: { kind: 'inline', value: { y: { vars: ['ALT'], smps: ['L1', 'L2'], data: [[30, 40]] }, x: { patient: ['p2', 'p3'] } } }
    },
    panels: {
      sc: { dataRef: 'trial', config: { graphType: 'Scatter2D', xAxis: ['time'], yAxis: ['biomarker'] } },
      bar: { dataRef: 'labs', config: { graphType: 'Bar' } }
    }
  };
  var container = document.createElement('div');
  document.body.appendChild(container);
  var handle = await renderDashboard(spec, container, { CanvasXpress: CX });
  await handle.ready;
  var sc = panelInst(live, 'sc');
  var bar = panelInst(live, 'bar');
  assert.deepEqual(sc.data.y.vars, ['p1', 'p2', 'p3'], 'patients became the points');
  assert.deepEqual(sc.data.y.smps, ['time', 'event', 'biomarker']);
  assert.deepEqual(sc.data.z, { arm: ['a', 'b', 'a'] });

  // Marking from the labs bar marks the trial patients as VARIABLES of the transposed scatter.
  CX.selector = { smps: { L1: true }, vars: { ALT: true } };
  bar.events.select.call(bar, {});
  await delay(0);
  assert.deepEqual(sc.highlightVar, ['p2']);
  assert.deepEqual(sc.highlightSmp, []);

  // Selecting points in the transposed scatter (names in selector.vars) marks the related lab rows.
  CX.selector = { smps: {}, vars: { p3: true } };
  sc.events.select.call(sc, {});
  await delay(0);
  assert.deepEqual(bar.highlightSmp, ['L2']);
  handle.destroy();
});

// --- pushdown: aggregation and Filters-panel picks run in the database ---

var ORDERS = [
  { region: 'EMEA', status: 'won', amount: 100 }, { region: 'EMEA', status: 'open', amount: 50 },
  { region: 'APAC', status: 'won', amount: 70 }, { region: 'AMER', status: 'won', amount: 200 }
];

/**
 * A fake connector that answers pushdown queries (`_q`) the way the database
 * would: filter, group by region, sum amount. Records every query it gets.
 * @returns {function} fetch stub with `.queries`.
 */
function pushdownFetch() {
  var fn = function (url) {
    var q = JSON.parse(decodeURIComponent(url.split('_q=')[1].split('&')[0]));
    fn.queries.push(q);
    var rows = ORDERS.filter(function (o) {
      return (q.where || []).every(function (w) {
        if (w.op === 'in') return w.value.indexOf(o[w.column]) !== -1;
        if (w.op === '>=') return o[w.column] >= w.value;
        return o[w.column] === w.value;
      });
    });
    var sums = {};
    rows.forEach(function (o) { sums[o.region] = (sums[o.region] || 0) + o.amount; });
    var regions = Object.keys(sums).sort();
    var body = { y: { vars: ['sum_amount'], smps: regions, data: [regions.map(function (r) { return sums[r]; })] },
      x: { region: regions } };
    return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve(JSON.stringify(body)); } });
  };
  fn.queries = [];
  return fn;
}

var PUSHDOWN_SPEC = {
  id: 'pd',
  params: { status: { value: null } },
  layout: { cols: 12, items: [{ panel: 'bar', x: 0, y: 0, w: 8, h: 4 }, { panel: 'f', x: 8, y: 0, w: 4, h: 4 }] },
  data: { orders: { kind: 'connector', url: '/connectors/api/data?source=orders',
    pushdown: { groupBy: ['region'], measures: [{ fn: 'sum', column: 'amount' }],
      where: [{ column: 'status', op: 'in', value: '$status' }] } } },
  panels: {
    bar: { dataRef: 'orders', config: { graphType: 'Bar' } },
    f: { type: 'filters', dataRef: 'orders', fields: ['region'] }
  }
};

test('pushdown: Filters-panel picks and params re-query the database; the panel keeps every value', async function () {
  var live = [];
  var fetchStub = pushdownFetch();
  var container = document.createElement('div');
  document.body.appendChild(container);
  var handle = await renderDashboard(PUSHDOWN_SPEC, container, {
    CanvasXpress: recordingCX(live), fetch: fetchStub, cache: new Map()
  });
  await handle.ready;
  assert.deepEqual(fetchStub.queries, [{ groupBy: ['region'], measures: [{ fn: 'sum', column: 'amount' }] }],
    'one query; the unset $status param drops its filter');
  var bar = live.filter(function (i) { return i.config.graphType === 'Bar'; })[0];
  assert.deepEqual(bar.data.y.smps, ['AMER', 'APAC', 'EMEA']);

  // Unticking AMER sends the pick to the database instead of filtering rows here.
  var amer = valueBox(container, 'AMER');
  amer.checked = false;
  amer.dispatchEvent('change');
  await delay(0);
  await delay(0);
  assert.deepEqual(fetchStub.queries[1].where, [{ column: 'region', op: 'in', value: ['APAC', 'EMEA'] }]);
  var latest = bar.updates[bar.updates.length - 1];
  assert.deepEqual(latest.y.smps, ['APAC', 'EMEA']);
  assert.ok(valueBox(container, 'AMER'), 'the value list still offers AMER');

  // A param in the pushdown filter re-queries too, combined with the pick.
  await handle.setParam('status', 'won');
  var last = fetchStub.queries[fetchStub.queries.length - 1];
  assert.deepEqual(last.where, [{ column: 'status', op: 'in', value: ['won'] },
    { column: 'region', op: 'in', value: ['APAC', 'EMEA'] }]);
  assert.deepEqual(bar.updates[bar.updates.length - 1].y.data, [[70, 100]]);
  handle.destroy();
});

// --- click payload rows (the drill-through / clickParam value) ---

test('extractClickValue: the clicked row follows the panel\'s row axis, not a fixed sample-first order', function () {
  // A scatter-type panel transposes its data: the patient is a VARIABLE and the plotted columns are
  // the samples (the payload CanvasXpress sends for a scatter point, captured from a real click).
  var scatterPoint = { y: { smps: ['age', 'os_months'], vars: ['S4'] }, z: { arm: ['Drug'], stage: ['II'] }, x: {} };
  assert.equal(extractClickValue(scatterPoint, null, 'vars'), 'S4');
  // Per-point annotations of a transposed panel arrive under `z`.
  assert.equal(extractClickValue(scatterPoint, 'arm', 'vars'), 'Drug');
  // A bar: the sample is the row.
  var bar = { y: { smps: ['S4'], vars: ['total_reads'] }, x: { lane: ['L2'] }, z: {} };
  assert.equal(extractClickValue(bar, null, 'smps'), 'S4');
  assert.equal(extractClickValue(bar, 'lane', 'smps'), 'L2');
  // Without an axis the historical order stands (samples first) — which, for the scatter payload,
  // is a column name: exactly what the axis is there to avoid.
  assert.equal(extractClickValue(scatterPoint, null), 'age');
  assert.equal(extractClickValue({ smps: ['A'], vars: ['B'] }, null), 'A');
  assert.equal(extractClickValue({ smps: ['A'], vars: ['B'] }, null, 'vars'), 'B');
  assert.equal(extractClickValue({}, null, 'smps'), null);
  assert.equal(extractClickValue(null, null, 'smps'), null);
});

test('a click action on a transposing panel sets the param to the clicked ROW, not a plotted column', async function () {
  var made = [];
  function Stub(id, data, config, events) {
    var inst = { id: id, data: data, config: config, events: events, updateData: function () {} };
    made.push(inst);
    return inst;
  }
  var changes = [];
  var spec = {
    id: 'drill',
    params: { 'case': { value: '' } },
    layout: { cols: 12, items: [
      { panel: 'dots', x: 0, y: 0, w: 6, h: 3 },
      { panel: 'bars', x: 6, y: 0, w: 6, h: 3 }
    ] },
    data: { t: { kind: 'inline', value: { y: { vars: ['age', 'os_months'], smps: ['P1', 'P2', 'P3'], data: [[40, 50, 60], [5, 9, 3]] } } } },
    panels: {
      dots: { dataRef: 't', actions: [{ on: 'click', setParam: { name: 'case' } }],
        config: { graphType: 'Scatter2D', xAxis: ['age'], yAxis: ['os_months'] } },
      bars: { dataRef: 't', actions: [{ on: 'click', setParam: { name: 'case' } }],
        config: { graphType: 'Bar', xAxis: ['age'] } }
    }
  };
  var container = document.createElement('div');
  document.body.appendChild(container);
  var handle = await renderDashboard(spec, container, {
    CanvasXpress: Stub,
    onParamChange: function (name, value) { changes.push([name, value]); }
  });
  await handle.ready;
  var dots = made.find(function (m) { return m.config.graphType === 'Scatter2D'; });
  var bars = made.find(function (m) { return m.config.graphType === 'Bar'; });
  // The renderer transposed the scatter's data: its variables are now the patients.
  assert.deepEqual(dots.data.y.vars, ['P1', 'P2', 'P3']);
  assert.deepEqual(bars.data.y.smps, ['P1', 'P2', 'P3']);

  // As the engine calls it: `this` is the instance. The scatter payload names the patient in vars.
  dots.events.click.call(dots, { y: { smps: ['age', 'os_months'], vars: ['P2'] } }, {}, null);
  bars.events.click.call(bars, { y: { smps: ['P3'], vars: ['age'] } }, {}, null);
  assert.deepEqual(changes, [['case', 'P2'], ['case', 'P3']]);
});

test('a case card (pushdown on a param) follows the param and rebuilds its table grid', async function () {
  var made = [];
  function Stub(id, data, config, events) {
    var inst = { id: id, data: data, config: config, events: events, view: config.view, updates: [], grid: 0, masked: false };
    inst.updateData = function (d) { inst.updates.push(d); };
    // The engine's table view takes the data on updateData but only repaints its grid when asked —
    // and the rebuild leaves its loader mask on until hideMask().
    inst.resetDataTableRowsCols = function () { inst.grid++; inst.masked = true; };
    inst.hideMask = function () { inst.masked = false; };
    made.push(inst);
    return inst;
  }
  var table = { y: { vars: ['age', 'os_months'], smps: ['P1', 'P2', 'P3'], data: [[40, 50, 60], [5, 9, 3]] }, x: { arm: ['A', 'B', 'A'] } };
  var spec = {
    id: 'card',
    params: { 'case': { value: 'P1' } },
    layout: { cols: 12, items: [
      { panel: 'chart', x: 0, y: 0, w: 6, h: 3 },
      { panel: 'card', x: 6, y: 0, w: 6, h: 3 }
    ] },
    data: {
      all: { kind: 'inline', value: table },
      one: { kind: 'inline', value: table, pushdown: { where: [{ column: 'smps', op: '=', value: '$case' }] } }
    },
    panels: {
      chart: { dataRef: 'all', config: { graphType: 'Bar', xAxis: ['age'] } },
      card: { dataRef: 'one', config: { graphType: 'Bar', view: 'table' } }
    }
  };
  var container = document.createElement('div');
  document.body.appendChild(container);
  var handle = await renderDashboard(spec, container, { CanvasXpress: Stub });
  await handle.ready;
  var card = made.find(function (m) { return m.view === 'table'; });
  var chart = made.find(function (m) { return m.view !== 'table'; });
  assert.deepEqual(card.data.y.smps, ['P1'], 'starts on the param default');
  assert.deepEqual(card.data.x.arm, ['A']);

  await handle.setParam('case', 'P2');
  assert.equal(card.updates.length, 1);
  assert.deepEqual(card.updates[0].y.smps, ['P2']);
  assert.deepEqual(card.updates[0].y.data, [[50], [9]]);
  assert.deepEqual(card.updates[0].x.arm, ['B']);
  assert.equal(card.grid, 1, 'the table grid was rebuilt for the new row');
  assert.equal(card.masked, false, 'the loader mask the rebuild switched on is switched off again');
  // The chart on the full source is left alone, and is never asked to rebuild a grid.
  assert.equal(chart.updates.length, 0);
  assert.equal(chart.grid, 0);

  await handle.setParam('case', 'P3');
  assert.deepEqual(card.updates[1].y.smps, ['P3']);
  assert.equal(card.grid, 2);
});

// --- param pickers show the current value; text panels; crowded labels ---

test('shouldTranspose ignores a transpose:true that would undo data already laid out as points', function () {
  var points = { y: { vars: ['R1', 'R2'], smps: ['Year', 'A', 'B'], data: [[2022, 1, 2], [2023, 3, 4]] } };
  var panel = { transpose: true, config: { graphType: 'Scatter2D', xAxis: ['A'], yAxis: ['B'] } };
  assert.equal(shouldTranspose(panel, points), false);
  assert.equal(shouldTranspose(panel, { y: { vars: ['A', 'B'], smps: ['R1', 'R2'], data: [[1, 3], [2, 4]] } }), true);
  assert.equal(shouldTranspose({ transpose: true, config: { graphType: 'Scatter2D' } }, points), true);
});

test('a param picker starts on its parameter\'s value and follows it', async function () {
  for (var style of ['dropdown', 'radio', 'buttons']) {
    installDom();
    var container = document.createElement('div');
    var spec = {
      id: 'p-' + style, title: 'P', params: { year: { value: 2022, type: 'number' } },
      layout: { cols: 12, items: [{ panel: 'pick', x: 0, y: 0, w: 3, h: 1 }] }, data: { d: { kind: 'inline', value: { y: { vars: ['n'], smps: ['a'], data: [[1]] } } } },
      panels: { pick: { type: 'control', mode: 'param', param: 'year', style: style, options: ['2021', 2022, 2023] } }
    };
    var handle = await renderDashboard(spec, container, { CanvasXpress: function () {} });
    await handle.ready;
    var shown = function () {
      if (style === 'dropdown') return container.querySelector('.cxd-annctl-select').value;
      if (style === 'radio') return container.querySelectorAll('input').map(function (r) { return r.checked ? 1 : 0; }).join('');
      return container.querySelectorAll('.cxd-annctl-segbtn').map(function (b) { return b.classList.contains('cxd-annctl-on') ? 1 : 0; }).join('');
    };
    var expected = style === 'dropdown' ? ['2', '1', '0', ''] : ['0010', '0100', '1000', '0000'];
    assert.equal(shown(), expected[0], style + ' starts on 2022, not All');
    await handle.setParam('year', 2021);
    assert.equal(shown(), expected[1], style + ' follows a change made elsewhere');
    await handle.setParam('year', null);
    assert.equal(shown(), expected[2], style + ' shows All when cleared');
    await handle.setParam('year', 1999);
    assert.equal(shown(), expected[3], style + ' selects nothing for a value it does not offer');
  }
});

test('a text panel renders Markdown and leaves plain text as written', async function () {
  installDom();
  var container = document.createElement('div');
  var spec = {
    id: 't', title: 'T', data: { d: { kind: 'inline', value: {} } },
    layout: { cols: 12, items: [{ panel: 'a', x: 0, y: 0, w: 6, h: 1 }, { panel: 'b', x: 6, y: 0, w: 6, h: 1 }] },
    panels: { a: { type: 'text', text: '## Title' }, b: { type: 'text', text: 'Plain <b>' } }
  };
  await (await renderDashboard(spec, container, { CanvasXpress: function () {} })).ready;
  var texts = container.querySelectorAll('.cxd-text');
  assert.ok(texts[0].classList.contains('cxd-md'), 'rendered as Markdown');
  assert.ok(!texts[1].classList.contains('cxd-md'));
  assert.equal(texts[1].textContent, 'Plain <b>');
});

test('a chart with many samples thins its date labels unless the config already chose', async function () {
  installDom();
  var configs = [];
  function FakeCX(id, data, config) { configs.push(config); }
  var smps = [];
  for (var y = 1800; y < 2024; y++) smps.push(String(y));
  var data = { y: { vars: ['n'], smps: smps, data: [smps.map(Number)] } };
  var few = { y: { vars: ['n'], smps: ['a', 'b'], data: [[1, 2]] } };
  var spec = {
    id: 'l', title: 'L', data: { d: { kind: 'inline', value: data }, f: { kind: 'inline', value: few } },
    layout: { cols: 12, items: ['a', 'b', 'c', 'e'].map(function (p, i) { return { panel: p, x: i * 3, y: 0, w: 3, h: 2 }; }) },
    panels: {
      a: { dataRef: 'd', config: { graphType: 'Area', title: 'a' } },
      b: { dataRef: 'd', config: { graphType: 'Line', title: 'b', smpLabelInterval: 25 } },
      c: { dataRef: 'f', config: { graphType: 'Line', title: 'c' } },
      e: { dataRef: 'd', config: { graphType: 'Heatmap', title: 'e' } }
    }
  };
  await (await renderDashboard(spec, document.createElement('div'), { CanvasXpress: FakeCX })).ready;
  var auto = {};
  configs.forEach(function (c) { auto[c.title] = c.smpLabelTimeAuto; });
  assert.deepEqual(auto, { a: true, b: undefined, c: undefined, e: undefined });
});
