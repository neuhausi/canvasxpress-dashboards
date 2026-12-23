/**
 * The browser pushdown executor: the same `pushdown` grammar a connector source
 * runs in its database, run here for sources with no database. The parity
 * fixture holds the REAL canvasxpress-connectors output (SQLite) for each query
 * (regenerate with tests/fixtures/pushdown-parity.py), so these tests check the
 * browser gives the same answer as the database. Run with `node --test`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { runPushdown, pivotPushdown, rowsToCx } from '../src/pushdown.js';

var PARITY = JSON.parse(fs.readFileSync(new URL('./fixtures/pushdown-parity.json', import.meta.url), 'utf8'));

/**
 * JSON round-trip (the fixture came through JSON: 3.0 reads as 3).
 * @param {*} v - Value.
 * @returns {*} Normalized copy.
 */
function norm(v) { return JSON.parse(JSON.stringify(v)); }

Object.keys(PARITY.results).forEach(function (name) {
  test('same answer as the connector database: ' + name, function () {
    var entry = PARITY.results[name];
    var query = norm(entry.query);
    // The row id is always kept in the browser (named after the axis).
    if (query.columns) query.columns = query.columns.filter(function (c) { return c !== 'id'; });
    assert.deepEqual(norm(runPushdown(PARITY.base, query, 'smps')), norm(entry.db));
  });
});

test('the input data is not modified', function () {
  var before = JSON.stringify(PARITY.base);
  runPushdown(PARITY.base, { groupBy: ['region'], measures: [{ fn: 'sum', column: 'amount' }] });
  runPushdown(PARITY.base, { columns: ['amount'], orderBy: [{ column: 'amount', desc: true }], limit: 2 });
  assert.equal(JSON.stringify(PARITY.base), before);
});

test('errors match the connector: unknown column, function, operator, non-output orderBy, rows + aggregates', function () {
  var base = PARITY.base;
  assert.throws(function () { runPushdown(base, { where: [{ column: 'nope', op: '=', value: 1 }] }); }, /No column named "nope" in this source \(it has: smps, /);
  assert.throws(function () { runPushdown(base, { measures: [{ fn: 'median', column: 'amount' }] }); }, /fn must be one of: count, count_distinct, sum, avg, min, max/);
  assert.throws(function () { runPushdown(base, { measures: [{ fn: 'sum' }] }); }, /sum needs a column/);
  assert.throws(function () { runPushdown(base, { where: [{ column: 'amount', op: 'like', value: 'x' }] }); }, /Unknown filter operator "like"/);
  assert.throws(function () { runPushdown(base, { groupBy: ['region'], measures: [{ fn: 'count' }], orderBy: ['amount'] }); }, /orderBy "amount" is not an output column/);
  assert.throws(function () { runPushdown(base, { columns: ['amount'], groupBy: ['region'] }); }, /Use 'columns' for rows, or 'groupBy'\/'measures' for aggregates/);
  assert.throws(function () { runPushdown(base, { groupBy: ['region'], measures: [{ fn: 'count', as: 'region' }] }); }, /Two outputs are named "region"/);
});

test('rows mode keeps each column kind and narrows column annotations to the kept columns', function () {
  var data = {
    y: { vars: ['a', 'b', 'c'], smps: ['s1', 's2', 's3'], data: [[1, 2, 3], [10, 20, 30], [7, 8, 9]] },
    x: { grp: ['g1', 'g2', 'g1'] },
    z: { unit: ['kg', 'm', 's'] }
  };
  var out = runPushdown(data, { columns: ['c', 'grp', 'a'], where: [{ column: 'grp', op: '=', value: 'g1' }] });
  assert.deepEqual(out, {
    y: { vars: ['c', 'a'], smps: ['s1', 's3'], data: [[7, 9], [1, 3]] },
    x: { grp: ['g1', 'g1'] },
    z: { unit: ['s', 'kg'] }
  });
  // The row id is a column named after the axis.
  assert.deepEqual(runPushdown(data, { where: [{ column: 'smps', op: 'in', value: ['s2'] }] }).y.smps, ['s2']);
});

test('a vars-axis source: rows are variables, columns are samples', function () {
  var data = {
    y: { vars: ['g1', 'g2', 'g3'], smps: ['logFC', 'p'], data: [[2, 0.01], [-1, 0.5], [3, 0.001]] },
    z: { pathway: ['A', 'B', 'A'] },
    x: { kind: ['effect', 'stat'] }
  };
  var out = runPushdown(data, { columns: ['logFC', 'pathway'], where: [{ column: 'p', op: '<', value: 0.05 }], orderBy: [{ column: 'logFC', desc: true }] }, 'vars');
  assert.deepEqual(out, {
    y: { vars: ['g3', 'g1'], smps: ['logFC'], data: [[3], [2]] },
    z: { pathway: ['A', 'A'] },
    x: { kind: ['effect'] }
  });
  var grouped = runPushdown(data, { groupBy: ['pathway'], measures: [{ fn: 'avg', column: 'logFC', as: 'meanFC' }], orderBy: ['pathway'] }, 'vars');
  assert.deepEqual(grouped, { y: { vars: ['meanFC'], smps: ['A', 'B'], data: [[2.5, -1]] } });
});

test('rowsToCx follows the connector: first column = ids, all-number columns = variables', function () {
  assert.deepEqual(rowsToCx(['k', 'n', 'label', 'mixed'], [['a', 1, 'x', 1], ['b', 2, 'y', null]]), {
    y: { vars: ['n'], smps: ['a', 'b'], data: [[1, 2]] },
    x: { label: ['x', 'y'], mixed: [1, null] }
  });
  assert.deepEqual(rowsToCx(['k', 'n'], []), { y: { vars: [], smps: [], data: [] }, x: { n: [] } });
});

test('a measure missing for some groups stays a variable; one missing everywhere, or of text, does not', function () {
  var data = {
    y: { vars: ['pct', 'none'], smps: ['r1', 'r2', 'r3'], data: [[59, null, 32], [null, null, null]] },
    x: { country: ['BE', 'DE', 'AL'], region: ['West', null, 'South'], label: ['b', null, 'a'] }
  };
  var out = runPushdown(data, {
    groupBy: ['country', 'region'],
    measures: [{ fn: 'avg', column: 'pct', as: 'pct' }, { fn: 'sum', column: 'none', as: 'none' }, { fn: 'max', column: 'label', as: 'label' }],
    orderBy: [{ column: 'pct', desc: true }]
  });
  assert.deepEqual(out, {
    y: { vars: ['pct'], smps: ['BE', 'AL', 'DE'], data: [[59, 32, null]] },
    x: { region: ['West', 'South', null], none: [null, null, null], label: ['b', 'a', null] }
  });
  // A single measure leaves no empty annotation block behind.
  assert.deepEqual(runPushdown(data, { groupBy: ['country'], measures: [{ fn: 'avg', column: 'pct', as: 'pct' }] }), {
    y: { vars: ['pct'], smps: ['BE', 'DE', 'AL'], data: [[59, null, 32]] }
  });
});

// --- pivot: spread one groupBy column across the output ----------------------

var PIVOT_ORACLE = JSON.parse(fs.readFileSync(new URL('./fixtures/pushdown-pivot-oracle.json', import.meta.url), 'utf8'));

/**
 * A pushdown result back as a table (`[row id, ...columns]`), in a given
 * column order, so it can be compared with the R table cell by cell.
 * @param {object} cx - A CanvasXpress data object from runPushdown.
 * @param {string[]} header - The expected column names (first = the row key).
 * @returns {Array[]} The rows.
 */
function asTable(cx, header) {
  return cx.y.smps.map(function (id, r) {
    return [id].concat(header.slice(1).map(function (name) {
      var v = cx.y.vars.indexOf(name);
      if (v > -1) return cx.y.data[v][r];
      return cx.x && Object.prototype.hasOwnProperty.call(cx.x, name) ? cx.x[name][r] : undefined;
    }));
  });
}

Object.keys(PIVOT_ORACLE.cases).forEach(function (name) {
  test('pivot gives the same table as tidyr::pivot_wider(): ' + name, function () {
    var entry = PIVOT_ORACLE.cases[name];
    var out = runPushdown(PARITY.base, norm(entry.query), 'smps');
    var header = entry.expected.header;
    // Every output is there, in R's column order, and nothing else.
    var outputs = out.y.vars.concat(out.x ? Object.keys(out.x) : []);
    assert.deepEqual(outputs.slice().sort(), header.slice(1).sort());
    assert.deepEqual(out.y.vars, header.slice(1), 'pivoted columns are variables, in R\'s order');
    assert.deepEqual(norm(asTable(out, header)), norm(entry.expected.rows));
  });
});

test('pivot: values picks and orders the columns; a value with no group is all fill', function () {
  var out = runPushdown(PARITY.base, {
    groupBy: ['region', 'product'], measures: [{ fn: 'sum', column: 'amount' }],
    pivot: { column: 'product', values: ['C', 'A', 'Z'], fill: 0 }
  });
  assert.deepEqual(out.y.vars, ['C', 'A', 'Z']);
  assert.deepEqual(out.y.smps, ['EMEA', 'APAC', 'AMER', '']);
  assert.deepEqual(out.y.data, [[50, 5, 0, 20], [40, 40, 15, 0], [0, 0, 0, 0]]);
});

test('pivot: orderBy and limit apply to the pivoted rows, and may name a pivoted column', function () {
  var query = {
    groupBy: ['region', 'product'], measures: [{ fn: 'sum', column: 'amount' }],
    pivot: { column: 'product' }, orderBy: [{ column: 'B', desc: true }], limit: 2
  };
  var out = runPushdown(PARITY.base, query);
  assert.deepEqual(out.y.smps, ['AMER', 'APAC'], 'two ROWS, not two groups');
  assert.deepEqual(out.y.data[out.y.vars.indexOf('B')], [60, 35]);
  assert.throws(function () {
    runPushdown(PARITY.base, { groupBy: ['region', 'product'], measures: [{ fn: 'count' }], pivot: { column: 'product' }, orderBy: ['product'] });
  }, /orderBy "product" is not an output column/);
});

test('pivot: with only the pivot column grouped there is one row, all', function () {
  var out = runPushdown(PARITY.base, { groupBy: ['product'], measures: [{ fn: 'count' }], pivot: { column: 'product' } });
  assert.deepEqual(out, { y: { vars: ['A', 'B', 'C'], smps: ['all'], data: [[4], [3], [3]] } });
});

test('pivot: more row keys stay annotations; a sparse column stays a variable', function () {
  var out = runPushdown(PARITY.base, {
    groupBy: ['region', 'product', 'qty'], measures: [{ fn: 'sum', column: 'amount', as: 's' }], pivot: { column: 'qty' },
    where: [{ column: 'region', op: 'in', value: ['EMEA'] }]
  });
  assert.deepEqual(out.y.smps, ['EMEA', 'EMEA', 'EMEA']);
  assert.deepEqual(out.x, { product: ['A', 'B', 'C'] });
  assert.deepEqual(out.y.vars, ['1', '2', '3']);
  assert.deepEqual(out.y.data, [[40, null, null], [null, 25, null], [null, null, 50]]);
});

test('pivot reads a tabular array (a stored CSV dataset) too', function () {
  var rows = [['week', 'arm', 'ctdna'], [0, 'Low', 10], [0, 'High', 12], [4, 'Low', 8], [4, 'High', 4], [4, 'High', 6]];
  var out = runPushdown(rows, { groupBy: ['week', 'arm'], measures: [{ fn: 'avg', column: 'ctdna' }], pivot: { column: 'arm', values: ['Low', 'High'] } });
  assert.deepEqual(out, { y: { vars: ['Low', 'High'], smps: ['0', '4'], data: [[10, 8], [12, 5]] } });
});

test('pivot: errors', function () {
  var base = PARITY.base;
  assert.throws(function () { runPushdown(base, { groupBy: ['region'], measures: [{ fn: 'count' }], pivot: { column: 'product' } }); }, /pivot\.column must be one of the groupBy columns/);
  assert.throws(function () { runPushdown(base, { groupBy: ['region', 'product'], pivot: { column: 'product' } }); }, /pivot needs at least one measure/);
  assert.throws(function () { runPushdown(base, { columns: ['amount'], pivot: { column: 'product' } }); }, /pivot needs groupBy and measures/);
  // A pivot value that collides with a row key column.
  var clash = { y: { vars: ['v'], smps: ['a', 'b'], data: [[1, 2]] }, x: { g: ['x', 'y'], k: ['g', 'h'] } };
  assert.throws(function () { runPushdown(clash, { groupBy: ['g', 'k'], measures: [{ fn: 'sum', column: 'v' }], pivot: { column: 'k' } }); }, /Two outputs are named "g"/);
});

test('pivotPushdown reshapes an aggregate that came from a database, and passes through without a pivot', function () {
  // What a connector returns for groupBy [region, product] + sum(amount): rows named by the first key.
  var query = { groupBy: ['region', 'product'], measures: [{ fn: 'sum', column: 'amount', as: 's' }] };
  var fromDb = runPushdown(PARITY.base, query);
  assert.equal(pivotPushdown(fromDb, query), fromDb, 'no pivot: untouched');
  var pivoted = pivotPushdown(fromDb, { groupBy: query.groupBy, measures: query.measures, pivot: { column: 'product' }, orderBy: ['region'] });
  assert.deepEqual(pivoted, { y: { vars: ['A', 'B', 'C'], smps: ['', 'AMER', 'APAC', 'EMEA'], data: [[null, 15, 40, 40], [null, 60, 35, 25], [20, null, 5, 50]] } });
});
