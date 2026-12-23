/**
 * Unit tests for the portable, versioned spec: format version & compatibility,
 * migration, canonical serialization, and the dashboard-aware diff.
 *
 * Run with `node --test`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  migrateSpec, specCompatibility, parseSchemaVersion, serializeSpec, canonicalSpec,
  dashboardDiff, dashboardsEqual, DASHBOARD_SCHEMA_VERSION, sourceUsesParam
} from '../src/spec.js';

var SPEC = {
  id: 'sales',
  title: 'Sales',
  layout: { cols: 12, items: [
    { panel: 'bar', x: 0, y: 0, w: 6, h: 3 },
    { panel: 'pie', x: 6, y: 0, w: 6, h: 3 }
  ] },
  data: { s: { kind: 'inline', value: { y: { vars: ['R'], smps: ['A'], data: [[1]] } } } },
  panels: {
    bar: { dataRef: 's', config: { graphType: 'Bar' } },
    pie: { dataRef: 's', config: { graphType: 'Pie' } }
  }
};

/**
 * Deep copy.
 * @param {*} v - Value.
 * @returns {*} Copy.
 */
function clone(v) { return JSON.parse(JSON.stringify(v)); }

test('versions parse as MAJOR.MINOR; an unstamped spec is the legacy 1.0', function () {
  assert.deepEqual(parseSchemaVersion(undefined), { major: 1, minor: 0 });
  assert.deepEqual(parseSchemaVersion('2.13'), { major: 2, minor: 13 });
  assert.equal(parseSchemaVersion('1'), null);
  assert.equal(parseSchemaVersion(1.1), null);
  assert.equal(parseSchemaVersion('1.1\n'), null);
});

test('compatibility: older / current / newer-minor / newer-major / invalid', function () {
  assert.equal(specCompatibility({}).status, 'older');
  assert.equal(specCompatibility({ schemaVersion: DASHBOARD_SCHEMA_VERSION }).status, 'current');
  assert.equal(specCompatibility({ schemaVersion: '1.9' }).status, 'newer-minor');
  assert.equal(specCompatibility({ schemaVersion: '2.0' }).status, 'newer-major');
  assert.equal(specCompatibility({ schemaVersion: 'x' }).status, 'invalid');
});

test('migrateSpec stamps the current version without touching the input', function () {
  var input = clone(SPEC);
  var out = migrateSpec(input);
  assert.equal(out.from, '1.0');
  assert.equal(out.to, DASHBOARD_SCHEMA_VERSION);
  assert.deepEqual(out.applied, ['1.0 -> 1.1', '1.1 -> 1.2', '1.2 -> 1.3', '1.3 -> 1.4', '1.4 -> 1.5', '1.5 -> 1.6']);
  assert.equal(out.spec.schemaVersion, DASHBOARD_SCHEMA_VERSION);
  assert.equal('schemaVersion' in input, false, 'input not modified');
  assert.deepEqual(migrateSpec(out.spec).applied, [], 'idempotent on a current spec');
});

test('migrateSpec keeps author-supplied functions (shallow copy)', function () {
  var click = function () {};
  var input = clone(SPEC);
  input.panels.bar.events = { click: click };
  assert.equal(migrateSpec(input).spec.panels.bar.events.click, click);
});

test('migrateSpec refuses a newer MAJOR and a malformed stamp; warns on a newer MINOR', function () {
  assert.throws(function () { migrateSpec(Object.assign(clone(SPEC), { schemaVersion: '2.0' })); }, /needs a newer canvasxpress-dashboards/);
  assert.throws(function () { migrateSpec(Object.assign(clone(SPEC), { schemaVersion: 'v1' })); }, /must be "MAJOR.MINOR"/);
  var newer = migrateSpec(Object.assign(clone(SPEC), { schemaVersion: '1.9' }));
  assert.equal(newer.spec.schemaVersion, '1.9', 'a newer minor keeps its own stamp');
  assert.equal(newer.warnings.length, 1);
});

test('serializeSpec: canonical top-level order, stable text, trailing newline', function () {
  var shuffled = { panels: SPEC.panels, data: SPEC.data, id: 'sales', layout: SPEC.layout, custom: 1, title: 'Sales', schemaVersion: '1.1' };
  var text = serializeSpec(shuffled);
  assert.deepEqual(Object.keys(JSON.parse(text)), ['schemaVersion', 'id', 'title', 'layout', 'data', 'panels', 'custom']);
  assert.equal(text, serializeSpec(canonicalSpec(shuffled)), 'stable');
  assert.equal(text.slice(-1), '\n');
  assert.deepEqual(JSON.parse(text), JSON.parse(JSON.stringify(shuffled)), 'content unchanged');
});

test('markingMode:"filter" (cross-filter) survives migrate + canonical serialize + parse', function () {
  var spec = {
    schemaVersion: '1.1', id: 'xf', title: 'xf', layout: SPEC.layout, data: SPEC.data, panels: SPEC.panels,
    relationships: [{ left: 'a', right: 'b', on: { left: 'smps', right: 'k' } }],
    markingMode: 'filter'
  };
  var migrated = migrateSpec(spec).spec;
  var roundtripped = JSON.parse(serializeSpec(migrated));
  assert.equal(roundtripped.markingMode, 'filter', 'the filter mode is preserved');
  assert.deepEqual(canonicalSpec(roundtripped), canonicalSpec(migrated), 'no key is added, dropped or reordered');
  assert.deepEqual(migrateSpec(migrated).applied, [], 'a filter spec needs no migration (no format-version bump)');
});

test('provenance (1.5): panel + source provenance survive migrate + canonical serialize + parse', function () {
  var spec = {
    schemaVersion: '1.4', id: 'prov', title: 'prov', layout: SPEC.layout,
    data: {
      s: {
        kind: 'inline',
        value: { y: { vars: ['R'], smps: ['A'], data: [[1]] } },
        provenance: { method: 'Sum of Revenue grouped by Region', dataVersion: 'q3-2026', asOf: '2026-10-16T00:00:00Z', params: { region: 'West' } }
      }
    },
    panels: {
      bar: { dataRef: 's', config: { graphType: 'Bar' }, provenance: { method: 'count by Region', auto: true, show: true, notes: 'excludes returns' } },
      pie: { dataRef: 's', config: { graphType: 'Pie' } }
    }
  };
  var migrated = migrateSpec(spec).spec;
  assert.equal(migrated.schemaVersion, DASHBOARD_SCHEMA_VERSION, 'stamped to current');
  var roundtripped = JSON.parse(serializeSpec(migrated));
  assert.deepEqual(roundtripped.panels.bar.provenance, spec.panels.bar.provenance, 'panel provenance preserved verbatim');
  assert.deepEqual(roundtripped.data.s.provenance, spec.data.s.provenance, 'source provenance preserved verbatim');
  assert.deepEqual(canonicalSpec(roundtripped), canonicalSpec(migrated), 'no key is added, dropped or reordered');
  assert.deepEqual(migrateSpec(migrated).applied, [], 'a current spec needs no further migration');
});

test('dashboardDiff: equal specs, and layout items matched by panel id', function () {
  assert.equal(dashboardsEqual(SPEC, clone(SPEC)), true);
  var reordered = clone(SPEC);
  reordered.layout.items.reverse();
  assert.equal(dashboardsEqual(SPEC, reordered), true, 'reordering layout items is not a change');
  var stamped = Object.assign(clone(SPEC), { schemaVersion: '1.1', $schema: 'https://x' });
  assert.equal(dashboardsEqual(SPEC, stamped), true, 'the format stamp is ignored by default');
});

test('dashboardDiff reports added / removed / changed paths with a summary', function () {
  var after = clone(SPEC);
  after.panels.bar.config.graphType = 'Line';
  after.layout.items[1].x = 3;
  delete after.panels.pie.dataRef;
  after.panels.bar.title = 'Revenue';
  var d = dashboardDiff(SPEC, after);
  assert.deepEqual(d.changed.sort(), ['layout.items.panel=pie.x', 'panels.bar.config.graphType']);
  assert.deepEqual(d.removed, ['panels.pie.dataRef']);
  assert.deepEqual(d.added, ['panels.bar.title']);
  assert.ok(d.summary.indexOf('changed panels.bar.config.graphType: "Bar" -> "Line"') !== -1);
  assert.ok(d.summary.indexOf('added panels.bar.title = "Revenue"') !== -1);
  assert.deepEqual(dashboardDiff(SPEC, Object.assign(clone(SPEC), { version: 2 }), { ignore: ['version'] }).changed, []);
});

test('sourceUsesParam: query template, pushdown where, function args, dependsOn', function () {
  assert.equal(sourceUsesParam({ kind: 'connector', url: '/a', query: { gene: '$gene' } }, 'gene'), true);
  assert.equal(sourceUsesParam({ kind: 'connector', url: '/a', query: { gene: 'gene' } }, 'gene'), false, 'literal, not a param');
  assert.equal(sourceUsesParam({ kind: 'connector', url: '/a', pushdown: { where: [{ column: 'r', op: '=', value: '$region' }] } }, 'region'), true);
  assert.equal(sourceUsesParam({ kind: 'function', args: { n: '$n' } }, 'n'), true);
  assert.equal(sourceUsesParam({ kind: 'inline', dependsOn: ['x'] }, 'x'), true);
  assert.equal(sourceUsesParam({ kind: 'inline' }, 'x'), false);
  assert.equal(sourceUsesParam(null, 'x'), false);
});
