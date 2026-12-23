/**
 * Unit tests for the spec validator. Run with `node --test`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateSpec } from '../src/validateSpec.js';

var VALID = {
  id: 'sales-overview',
  layout: { cols: 12, items: [{ panel: 'bar', x: 0, y: 0, w: 6, h: 3 }] },
  data: { sales: { kind: 'inline', value: { y: {} } } },
  panels: { bar: { dataRef: 'sales', config: { graphType: 'Bar' } } },
  controls: [{ kind: 'table', dataRef: 'sales' }]
};

test('accepts a well-formed spec', function () {
  var result = validateSpec(VALID);
  assert.equal(result.valid, true);
  assert.deepEqual(result.errors, []);
});

test('rejects a non-object spec', function () {
  assert.equal(validateSpec(null).valid, false);
  assert.equal(validateSpec('nope').valid, false);
  assert.equal(validateSpec([]).valid, false);
});

test('requires id, layout, and panels', function () {
  var result = validateSpec({});
  assert.equal(result.valid, false);
  assert.ok(result.errors.some(function (e) { return e.includes('spec.id'); }));
  assert.ok(result.errors.some(function (e) { return e.includes('spec.layout'); }));
  assert.ok(result.errors.some(function (e) { return e.includes('spec.panels'); }));
});

test('flags a layout item referencing an unknown panel', function () {
  var spec = clone(VALID);
  spec.layout.items[0].panel = 'ghost';
  var result = validateSpec(spec);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some(function (e) { return e.includes('no matching entry in spec.panels'); }));
});

test('flags a panel dataRef with no matching data source', function () {
  var spec = clone(VALID);
  spec.panels.bar.dataRef = 'missing';
  var result = validateSpec(spec);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some(function (e) { return e.includes('dataRef "missing"'); }));
});

test('requires integer x/y/w/h on layout items', function () {
  var spec = clone(VALID);
  spec.layout.items[0].w = 'six';
  var result = validateSpec(spec);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some(function (e) { return e.includes('.w is required'); }));
});

test('requires inline sources to carry a value and connectors a url', function () {
  var spec = clone(VALID);
  spec.data.sales = { kind: 'inline' };
  assert.equal(validateSpec(spec).valid, false);

  spec.data.sales = { kind: 'connector' };
  assert.equal(validateSpec(spec).valid, false);

  spec.data.sales = { kind: 'connector', url: '/api/data?source=sales' };
  // panel still points at sales; connector url present -> valid
  assert.equal(validateSpec(spec).valid, true);
});

test('requires dataset sources to carry an id', function () {
  var spec = clone(VALID);
  spec.data.sales = { kind: 'dataset' };
  assert.equal(validateSpec(spec).valid, false);

  spec.data.sales = { kind: 'dataset', id: 'sales-2026' };
  assert.equal(validateSpec(spec).valid, true);
});

test('flags an unknown control kind', function () {
  var spec = clone(VALID);
  spec.controls = [{ kind: 'widget' }];
  var result = validateSpec(spec);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some(function (e) { return e.includes('.kind must be "filter" or "table"'); }));
});

/**
 * Deep-clone a JSON-safe fixture.
 * @param {object} obj - Source.
 * @returns {object} A structural copy.
 */
function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

test('a text panel needs no dataRef or inline data', function () {
  var spec = {
    id: 'd1', title: 'D',
    layout: { cols: 12, items: [{ panel: 't1', x: 0, y: 0, w: 4, h: 2 }] },
    panels: { t1: { type: 'text', text: 'Hi' } },
    data: {}
  };
  var res = validateSpec(spec);
  assert.equal(res.valid, true, JSON.stringify(res.errors));
});

test('an image panel needs no data; empty src is valid; fit is validated', function () {
  var ok = {
    id: 'd1', title: 'D',
    layout: { cols: 12, items: [
      { panel: 'logo', x: 0, y: 0, w: 4, h: 4 },
      { panel: 'blank', x: 4, y: 0, w: 4, h: 4 }
    ] },
    panels: {
      logo: { type: 'image', src: 'https://example.com/a.png', fit: 'cover', alt: 'Logo' },
      blank: { type: 'image', src: '' }   // empty src → placeholder, still valid
    },
    data: {}
  };
  var r1 = validateSpec(ok);
  assert.equal(r1.valid, true, JSON.stringify(r1.errors));

  var bad = {
    id: 'd1',
    layout: { cols: 12, items: [{ panel: 'im', x: 0, y: 0, w: 4, h: 4 }] },
    panels: { im: { type: 'image', src: 42, fit: 'squish' } },
    data: {}
  };
  var r2 = validateSpec(bad);
  assert.equal(r2.valid, false);
  assert.ok(r2.errors.some(function (e) { return e.includes('.src must be a string'); }));
  assert.ok(r2.errors.some(function (e) { return e.includes('.fit must be'); }));
});

test('a valid control panel passes', function () {
  var spec = {
    id: 'd1',
    layout: { cols: 12, items: [{ panel: 'c1', x: 0, y: 0, w: 4, h: 2 }] },
    data: { sales: { kind: 'inline', value: { y: {} } } },
    panels: { c1: { type: 'control', dataRef: 'sales', compartment: 'x', annotation: 'Region', style: 'auto' } }
  };
  var res = validateSpec(spec);
  assert.equal(res.valid, true, JSON.stringify(res.errors));
});

test('flags a bad control compartment and style', function () {
  var spec = {
    id: 'd1',
    layout: { cols: 12, items: [{ panel: 'c1', x: 0, y: 0, w: 4, h: 2 }] },
    data: { sales: { kind: 'inline', value: { y: {} } } },
    panels: { c1: { type: 'control', dataRef: 'sales', compartment: 'y', style: 'sliders' } }
  };
  var res = validateSpec(spec);
  assert.equal(res.valid, false);
  assert.ok(res.errors.some(function (e) { return e.includes('.compartment must be'); }));
  assert.ok(res.errors.some(function (e) { return e.includes('.style must be'); }));
});

test('flags bad align/valign values', function () {
  var spec = {
    id: 'd1',
    layout: { cols: 12, items: [{ panel: 't1', x: 0, y: 0, w: 4, h: 2 }] },
    panels: { t1: { type: 'text', text: 'Hi', align: 'justify', valign: 'baseline' } },
    data: {}
  };
  var res = validateSpec(spec);
  assert.equal(res.valid, false);
  assert.ok(res.errors.some(function (e) { return e.includes('.align must be'); }));
  assert.ok(res.errors.some(function (e) { return e.includes('.valign must be'); }));
});

test('accepts a param control + parameterized source', function () {
  var spec = {
    id: 'live',
    params: { region: { value: 'All', type: 'string' } },
    layout: { cols: 12, items: [
      { panel: 'pick', x: 0, y: 0, w: 3, h: 1 },
      { panel: 'bar', x: 0, y: 1, w: 6, h: 3 }
    ] },
    data: { sales: { kind: 'connector', url: '/api/data', query: { region: '$region' } } },
    panels: {
      pick: { type: 'control', mode: 'param', param: 'region', options: ['All', 'EMEA', 'APAC'] },
      bar: { dataRef: 'sales', config: { graphType: 'Bar' } }
    }
  };
  var res = validateSpec(spec);
  assert.equal(res.valid, true, JSON.stringify(res.errors));
});

test('flags a param control referencing an undeclared param', function () {
  var spec = {
    id: 'live',
    params: { region: { value: 'All' } },
    layout: { cols: 12, items: [{ panel: 'pick', x: 0, y: 0, w: 3, h: 1 }] },
    panels: { pick: { type: 'control', mode: 'param', param: 'zone', options: ['a'] } }
  };
  var res = validateSpec(spec);
  assert.equal(res.valid, false);
  assert.ok(res.errors.some(function (e) { return e.includes('.param "zone"'); }));
});

test('flags a query token referencing an undeclared param', function () {
  var spec = {
    id: 'live',
    layout: { cols: 12, items: [{ panel: 'bar', x: 0, y: 0, w: 6, h: 3 }] },
    data: { sales: { kind: 'connector', url: '/api/data', query: { region: '$region' } } },
    panels: { bar: { dataRef: 'sales' } }
  };
  var res = validateSpec(spec);
  assert.equal(res.valid, false);
  assert.ok(res.errors.some(function (e) { return e.includes('undeclared param "region"'); }));
});

test('flags a bad control mode', function () {
  var spec = {
    id: 'live',
    layout: { cols: 12, items: [{ panel: 'pick', x: 0, y: 0, w: 3, h: 1 }] },
    data: { s: { kind: 'inline', value: { y: {} } } },
    panels: { pick: { type: 'control', mode: 'nope', dataRef: 's' } }
  };
  var res = validateSpec(spec);
  assert.equal(res.valid, false);
  assert.ok(res.errors.some(function (e) { return e.includes('.mode must be'); }));
});

test('accepts a config control (slider) driving a target panel — no data needed', function () {
  var spec = {
    id: 'wall',
    layout: { cols: 12, items: [
      { panel: 'exp', x: 0, y: 0, w: 8, h: 1 },
      { panel: 'g', x: 0, y: 1, w: 12, h: 8 }
    ] },
    data: { prices: { kind: 'inline', value: { y: {} } } },
    panels: {
      exp: { type: 'control', mode: 'config', target: 'g', style: 'slider', value: 'a',
        options: [
          { label: 'A', value: 'a', config: { optionsWallExpiry: 'a' } },
          { label: 'B', value: 'b', config: { optionsWallExpiry: 'b' } }
        ] },
      g: { dataRef: 'prices', config: { graphType: 'OptionsWall' } }
    }
  };
  var res = validateSpec(spec);
  assert.equal(res.valid, true, JSON.stringify(res.errors));
});

test('flags a config control with an unknown target and a bad option', function () {
  var spec = {
    id: 'wall',
    layout: { cols: 12, items: [{ panel: 'm', x: 0, y: 0, w: 4, h: 1 }] },
    data: {},
    panels: {
      m: { type: 'control', mode: 'config', target: 'ghost', style: 'buttons',
        options: [{ label: 'IV', value: 'iv' }] }   // missing config fragment
    }
  };
  var res = validateSpec(spec);
  assert.equal(res.valid, false);
  assert.ok(res.errors.some(function (e) { return e.includes('.target "ghost"'); }));
  assert.ok(res.errors.some(function (e) { return e.includes('must be an object with a config fragment'); }));
});

test('flags a config control missing target and options', function () {
  var spec = {
    id: 'wall',
    layout: { cols: 12, items: [{ panel: 'm', x: 0, y: 0, w: 4, h: 1 }] },
    data: {},
    panels: { m: { type: 'control', mode: 'config' } }
  };
  var res = validateSpec(spec);
  assert.equal(res.valid, false);
  assert.ok(res.errors.some(function (e) { return e.includes('requires a target panel id'); }));
  assert.ok(res.errors.some(function (e) { return e.includes('requires a non-empty options array'); }));
});

test('accepts a join source over two declared sources', function () {
  var spec = clone(VALID);
  spec.data.clin = { kind: 'inline', value: { y: {} } };
  spec.data.blend = { kind: 'join', left: 'sales', right: 'clin', on: [{ left: 'pid', right: 'smps' }, 'visit'], how: 'outer' };
  spec.panels.bar.dataRef = 'blend';
  var result = validateSpec(spec);
  assert.deepEqual(result.errors, []);
});

test('flags join sources with missing refs, bad options, and cycles', function () {
  var spec = clone(VALID);
  spec.data.bad = { kind: 'join', left: 'sales', right: 'ghost', how: 'cross', on: [], suffix: 1 };
  spec.data.c1 = { kind: 'join', left: 'sales', right: 'c2' };
  spec.data.c2 = { kind: 'join', left: 'c1', right: 'sales' };
  var errors = validateSpec(spec).errors;
  assert.ok(errors.some(function (e) { return e.includes('.right "ghost" has no matching entry'); }));
  assert.ok(errors.some(function (e) { return e.includes('.how must be one of'); }));
  assert.ok(errors.some(function (e) { return e.includes('.on must be'); }));
  assert.ok(errors.some(function (e) { return e.includes('.suffix must be a string'); }));
  assert.ok(errors.some(function (e) { return e.includes('depends on itself (c1 -> c2 -> c1)'); }));
});

test('accepts relationships, a source axis, and markingMode', function () {
  var spec = clone(VALID);
  spec.data.genes = { kind: 'inline', axis: 'vars', value: { y: {} } };
  spec.relationships = [{ left: 'sales', right: 'genes', on: { left: 'Top', right: 'vars' } }];
  spec.markingMode = 'ghost';
  assert.deepEqual(validateSpec(spec).errors, []);
});

test('flags bad relationships, axes, and markingMode', function () {
  var spec = clone(VALID);
  spec.data.sales.axis = 'rows';
  spec.relationships = [{ left: 'sales', right: 'ghost', on: [] }, { right: 'sales' }, 'nope'];
  spec.markingMode = 'blink';
  var errors = validateSpec(spec).errors;
  assert.ok(errors.includes('spec.data["sales"].axis must be "smps" or "vars"'));
  assert.ok(errors.includes('spec.relationships[0].right "ghost" has no matching entry in spec.data'));
  assert.ok(errors.includes('spec.relationships[1] relationship requires a left ref string'));
  assert.ok(errors.includes('spec.relationships[2] must be an object'));
  assert.ok(errors.some(function (e) { return e.indexOf('spec.markingMode must be one of') === 0; }));
});

test('source calculatedFields: formula and bin shapes are checked', function () {
  var base = function (fields, kind) {
    var src = kind === 'live' ? { kind: 'live', url: '/s' } : { kind: 'inline', value: { y: { vars: ['V'], smps: ['a'], data: [[1]] } } };
    src.calculatedFields = fields;
    return { id: 'd', layout: { cols: 12, items: [] }, data: { s: src }, panels: {} };
  };
  assert.deepEqual(validateSpec(base([
    { name: 'Double', formula: 'V * 2' },
    { name: 'Tier', target: 'sampleAnnotation', bin: { field: 'V', method: 'quantile', bins: 4 } },
    { name: 'Cut', target: 'sampleAnnotation', bin: { field: 'V', method: 'custom', breaks: [1, 2.5] } }
  ])).errors, []);
  var errors = validateSpec(base([
    { formula: 'x' },
    { name: 'A', formula: 'x', bin: { field: 'y' } },
    { name: 'A', formula: ' ' },
    { name: 'B', target: 'column', formula: 'x' },
    { name: 'C', bin: { method: 'log', bins: 0, breaks: ['1'] } }
  ])).errors;
  ['requires a name string', 'needs exactly one of a formula string or a bin', 'repeats the name "A"',
    '.target must be', '.bin requires a field string', '.bin.method must be', '.bin.bins must be a whole number',
    '.bin.breaks must be a list of numbers'].forEach(function (fragment) {
    assert.ok(errors.some(function (e) { return e.indexOf(fragment) > -1; }), fragment + ' in ' + JSON.stringify(errors));
  });
  assert.ok(validateSpec(base({ name: 'x' })).errors.some(function (e) { return /calculatedFields must be an array/.test(e); }));
  assert.ok(validateSpec(base([{ name: 'X', formula: '1' }], 'live')).errors.some(function (e) { return /not supported on a live source/.test(e); }));
});

test('drill-through actions: setParam/setFilter/focusPanel references are checked', function () {
  var base = function (actions) {
    return {
      id: 'd', layout: { cols: 12, items: [] },
      data: { sales: { kind: 'inline', value: { y: {} } } },
      params: { region: 'West' },
      panels: {
        bar: { dataRef: 'sales', config: { graphType: 'Bar' }, actions: actions },
        detail: { dataRef: 'sales', config: { graphType: 'Bar' } }
      }
    };
  };
  // Valid: a param that exists, a data source that exists, a panel that exists.
  assert.deepEqual(validateSpec(base([
    { on: 'click', setParam: { name: 'region', field: 'Region' } },
    { on: 'click', setFilter: { dataRef: 'sales', field: 'Region' } },
    { on: 'click', focusPanel: 'detail' }
  ])).errors, []);
  // Invalid references.
  var errors = validateSpec(base([
    { on: 'click', setParam: { name: 'ghostParam' } },
    { on: 'click', setFilter: { dataRef: 'ghostData', field: 'Region' } },
    { on: 'click', focusPanel: 'ghostPanel' }
  ])).errors;
  ['.setParam.name "ghostParam" has no matching entry in spec.params',
    '.setFilter.dataRef "ghostData" has no matching entry in spec.data',
    '.focusPanel "ghostPanel" has no matching entry in spec.panels'].forEach(function (fragment) {
    assert.ok(errors.some(function (e) { return e.indexOf(fragment) > -1; }), fragment + ' in ' + JSON.stringify(errors));
  });
  assert.ok(validateSpec(base({ on: 'click' })).errors.some(function (e) { return /actions must be an array/.test(e); }));
});

test('pushdown: allowed on any source except live (it runs in the browser when there is no database)', function () {
  var spec = function (src) { return { id: 'd', layout: { cols: 12, items: [] }, data: { s: src }, panels: {} }; };
  var q = { groupBy: ['region'], measures: [{ fn: 'count' }] };
  var value = { y: { vars: ['v'], smps: ['a'], data: [[1]] } };
  assert.deepEqual(validateSpec(spec({ kind: 'inline', value: value, pushdown: q })).errors, []);
  assert.deepEqual(validateSpec(spec({ kind: 'dataset', id: 'x', pushdown: q })).errors, []);
  assert.deepEqual(validateSpec(spec({ kind: 'connector', url: '/api/data', pushdown: q })).errors, []);
  assert.ok(validateSpec(spec({ kind: 'live', url: '/s', pushdown: q })).errors.some(function (e) { return /pushdown is not supported on a live source/.test(e); }));
  assert.ok(validateSpec(spec({ kind: 'inline', value: value, pushdown: true })).errors.some(function (e) { return /pushdown must be an object/.test(e); }));
});

test('pushdown.pivot: needs its column among groupBy and a measure', function () {
  var spec = function (pushdown) {
    return { id: 'd', layout: { cols: 12, items: [] }, panels: {},
      data: { s: { kind: 'inline', value: { y: { vars: ['v'], smps: ['a'], data: [[1]] } }, pushdown: pushdown } } };
  };
  var q = function (pivot, more) {
    var out = { groupBy: ['week', 'arm'], measures: [{ fn: 'avg', column: 'v' }], pivot: pivot };
    Object.keys(more || {}).forEach(function (k) { out[k] = more[k]; });
    return out;
  };
  var has = function (pushdown, pattern) { return validateSpec(spec(pushdown)).errors.some(function (e) { return pattern.test(e); }); };
  assert.deepEqual(validateSpec(spec(q({ column: 'arm' }))).errors, []);
  assert.deepEqual(validateSpec(spec(q({ column: 'arm', values: ['Low', 'High', 3], fill: 0 }, { orderBy: ['Low'], limit: 10 }))).errors, []);
  assert.ok(has(q('arm'), /pushdown\.pivot must be an object/));
  assert.ok(has(q({}), /pivot\.column must name a groupBy column/));
  assert.ok(has(q({ column: 'dose' }), /pivot\.column "dose" must be one of groupBy/));
  assert.ok(has(q({ column: 'arm', into: 'x' }), /pivot has an unknown key "into"/));
  assert.ok(has(q({ column: 'arm', values: [] }), /pivot\.values must be a non-empty list of values/));
  assert.ok(has(q({ column: 'arm', values: [{ a: 1 }] }), /pivot\.values must be a non-empty list of values/));
  assert.ok(has(q({ column: 'arm', fill: 'none' }), /pivot\.fill must be a number/));
  assert.ok(has({ groupBy: ['week', 'arm'], pivot: { column: 'arm' } }, /pivot needs at least one measure/));
  assert.ok(has({ columns: ['v'], pivot: { column: 'arm' } }, /pivot\.column "arm" must be one of groupBy/));
});

test('layout.stackBelow takes a px width or false', function () {
  function withStack(v) {
    return Object.assign({}, VALID, { layout: Object.assign({}, VALID.layout, { stackBelow: v }) });
  }
  assert.equal(validateSpec(withStack(640)).valid, true);
  assert.equal(validateSpec(withStack(0)).valid, true);
  assert.equal(validateSpec(withStack(false)).valid, true);
  assert.equal(validateSpec(withStack('640px')).valid, false);
  assert.equal(validateSpec(withStack(true)).valid, false);
  assert.equal(validateSpec(withStack(-1)).valid, false);
});

test('validator accepts a self-contained cxcode panel (native CX spec, no dataRef)', function () {
  var spec = {
    id: 'cx', layout: { cols: 12, items: [{ panel: 'p', x: 0, y: 0, w: 6, h: 7 }] },
    data: {}, panels: { p: { type: 'cxcode', spec: {
      data: { y: { vars: ['A'], smps: ['s'], data: [[1]] } },
      config: { graphType: 'Bar' } } } }
  };
  assert.equal(validateSpec(spec).valid, true, validateSpec(spec).errors.join('; '));
});

test('validator rejects a cxcode panel without a spec config', function () {
  var spec = {
    id: 'cx', layout: { cols: 12, items: [{ panel: 'p', x: 0, y: 0, w: 6, h: 7 }] },
    data: {}, panels: { p: { type: 'cxcode', spec: { data: {} } } }
  };
  var result = validateSpec(spec);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some(function (e) { return e.includes('cxcode'); }));
});
