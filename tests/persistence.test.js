/**
 * Unit tests for the persistence client + import/export helpers.
 * Run with `node --test`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAndValidate, createDashboardClient } from '../src/persistence.js';
import { DASHBOARD_SCHEMA_VERSION } from '../src/spec.js';

var SPEC = {
  id: 'd1',
  layout: { items: [{ panel: 'p', x: 0, y: 0, w: 6, h: 3 }] },
  data: { s: { kind: 'inline', value: { y: {} } } },
  panels: { p: { dataRef: 's', config: { graphType: 'Bar' } } }
};

test('parseAndValidate accepts a valid spec and rejects bad JSON / bad spec', function () {
  // An imported spec comes back upgraded to (and stamped with) the current format.
  assert.deepEqual(parseAndValidate(JSON.stringify(SPEC)), Object.assign({}, SPEC, { schemaVersion: DASHBOARD_SCHEMA_VERSION }));
  assert.throws(function () { return parseAndValidate(JSON.stringify(Object.assign({}, SPEC, { schemaVersion: '2.0' }))); },
    /needs a newer canvasxpress-dashboards/);
  assert.throws(function () { return parseAndValidate('{not json'); }, /Not valid JSON/);
  assert.throws(function () { return parseAndValidate('{"id":"x"}'); }, /Invalid dashboard spec/);
});

/**
 * Build a fake fetch driven by a route table, recording requests.
 * @param {object} routes - `"METHOD /path"` -> `{ status, body }`.
 * @returns {function} fetch stub with a `.calls` array.
 */
function routedFetch(routes) {
  var fn = function (url, init) {
    var path = url.replace(/^https?:\/\/[^/]+/, '');
    var key = (init && init.method ? init.method : 'GET') + ' ' + path;
    fn.calls.push({ key: key, init: init });
    var route = routes[key] || { status: 404, body: { detail: 'not found' } };
    return Promise.resolve({
      ok: route.status >= 200 && route.status < 300,
      status: route.status,
      text: function () { return Promise.resolve(JSON.stringify(route.body)); }
    });
  };
  fn.calls = [];
  return fn;
}

test('client.save posts the spec with credentials and returns the summary', async function () {
  var fetchStub = routedFetch({ 'POST /api/dashboards': { status: 200, body: { dashboard: { id: 'd1', visibility: 'private' } } } });
  var client = createDashboardClient({ fetch: fetchStub, baseUrl: 'http://x' });
  var summary = await client.save(SPEC);
  assert.equal(summary.id, 'd1');
  var call = fetchStub.calls[0];
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.credentials, 'include');
  assert.deepEqual(JSON.parse(call.init.body), SPEC);
});

test('client.load / list / share / loadShared unwrap the payloads', async function () {
  var fetchStub = routedFetch({
    'GET /api/dashboards': { status: 200, body: { dashboards: [{ id: 'd1' }] } },
    'GET /api/dashboards/d1': { status: 200, body: SPEC },
    'POST /api/dashboards/d1/share': { status: 200, body: { dashboard: { id: 'd1', share_token: 'tok', share_url: 'http://x/shared.html?token=tok' } } },
    'GET /api/shared/tok': { status: 200, body: { spec: SPEC, readOnly: true, owner: 'alice' } }
  });
  var client = createDashboardClient({ fetch: fetchStub, baseUrl: 'http://x' });

  assert.deepEqual(await client.list(), [{ id: 'd1' }]);
  assert.deepEqual(await client.load('d1'), SPEC);
  var shared = await client.share('d1', 'public');
  assert.equal(shared.share_token, 'tok');
  var viewer = await client.loadShared('tok');
  assert.equal(viewer.readOnly, true);
  assert.equal(viewer.owner, 'alice');
});

test('client.loadShared({panel}) and embedCodes hit the publish & embed routes', async function () {
  var embed = { url: 'http://x/embed.html?token=tok&panel=p', iframe: '<iframe>', script: '<cxd-embed>', image: 'http://x/i.png' };
  var fetchStub = routedFetch({
    'GET /api/shared/tok?panel=p': { status: 200, body: { spec: SPEC, readOnly: true, owner: 'alice' } },
    'GET /api/shared/tok/embed?panel=p&height=300': { status: 200, body: { embed: embed } },
    'GET /api/shared/tok/embed': { status: 200, body: { embed: embed } }
  });
  var client = createDashboardClient({ fetch: fetchStub, baseUrl: 'http://x' });
  assert.equal((await client.loadShared('tok', { panel: 'p' })).owner, 'alice');
  assert.deepEqual(await client.embedCodes('tok', { panel: 'p', height: 300 }), embed);
  assert.deepEqual(await client.embedCodes('tok'), embed);       // whole dashboard: no query
  assert.deepEqual(fetchStub.calls.map(function (c) { return c.key; }), [
    'GET /api/shared/tok?panel=p',
    'GET /api/shared/tok/embed?panel=p&height=300',
    'GET /api/shared/tok/embed'
  ]);
});

test('client.listDatasets / deleteDataset unwrap the payloads', async function () {
  var fetchStub = routedFetch({
    'GET /api/datasets': { status: 200, body: { datasets: [{ id: 'sales-abc', rows: 2, cols: 1 }] } },
    'DELETE /api/datasets/sales-abc': { status: 200, body: { datasets: [] } }
  });
  var client = createDashboardClient({ fetch: fetchStub, baseUrl: 'http://x' });
  assert.deepEqual(await client.listDatasets(), [{ id: 'sales-abc', rows: 2, cols: 1 }]);
  assert.deepEqual(await client.deleteDataset('sales-abc'), []);
});

test('client.uploadDataset infers csv format from a File and posts text', async function () {
  var fetchStub = routedFetch({ 'POST /api/datasets': { status: 200, body: { dataset: { id: 'sales-abc', rows: 2, cols: 1, url: null } } } });
  var client = createDashboardClient({ fetch: fetchStub, baseUrl: 'http://x' });
  var file = { name: 'sales.csv', type: 'text/csv', text: function () { return Promise.resolve('id,sales\nA,10\nB,20\n'); } };
  var summary = await client.uploadDataset(file, { title: 'Sales' });
  assert.equal(summary.id, 'sales-abc');
  var body = JSON.parse(fetchStub.calls[0].init.body);
  assert.equal(body.format, 'csv');
  assert.equal(body.title, 'Sales');
  assert.match(body.data, /id,sales/);
});

test('client.listStores lists named stores (optionally by capability)', async function () {
  var fetchStub = routedFetch({
    'GET /api/stores?capability=dataset': { status: 200, body: { stores: [{ name: 'local', capability: 'dataset', default: true }] } }
  });
  var client = createDashboardClient({ fetch: fetchStub, baseUrl: 'http://x' });
  var stores = await client.listStores('dataset');
  assert.equal(stores[0].name, 'local');
  assert.equal(fetchStub.calls[0].key, 'GET /api/stores?capability=dataset');
});

test('client.getDataset fetches the CX data object, optionally by store', async function () {
  var CX = { y: { vars: ['R'], smps: ['A'], data: [[1]] } };
  var fetchStub = routedFetch({
    'GET /api/datasets/sales': { status: 200, body: CX },
    'GET /api/datasets/sales?store=s3-prod': { status: 200, body: CX }
  });
  var client = createDashboardClient({ fetch: fetchStub, baseUrl: 'http://x' });
  assert.deepEqual(await client.getDataset('sales'), CX);
  assert.deepEqual(await client.getDataset('sales', { store: 's3-prod' }), CX);
  assert.equal(fetchStub.calls[1].key, 'GET /api/datasets/sales?store=s3-prod');
});

test('client.uploadDataset forwards a target store; deleteDataset scopes by store', async function () {
  var fetchStub = routedFetch({
    'POST /api/datasets': { status: 200, body: { dataset: { id: 'd', store: 's3-prod' } } },
    'DELETE /api/datasets/d?store=s3-prod': { status: 200, body: { datasets: [] } }
  });
  var client = createDashboardClient({ fetch: fetchStub, baseUrl: 'http://x' });
  await client.uploadDataset('id,v\nA,1\n', { format: 'csv', store: 's3-prod' });
  assert.equal(JSON.parse(fetchStub.calls[0].init.body).store, 's3-prod');
  assert.deepEqual(await client.deleteDataset('d', { store: 's3-prod' }), []);
});

test('client.uploadDataset sends a plain object as cx data', async function () {
  var fetchStub = routedFetch({ 'POST /api/datasets': { status: 200, body: { dataset: { id: 'd', rows: 1, cols: 1 } } } });
  var client = createDashboardClient({ fetch: fetchStub, baseUrl: 'http://x' });
  var cx = { y: { vars: ['v'], smps: ['s'], data: [[1]] } };
  await client.uploadDataset(cx);
  var body = JSON.parse(fetchStub.calls[0].init.body);
  assert.equal(body.format, 'cx');
  assert.deepEqual(body.data, cx);
});

test('client surfaces the server error detail + status on failure', async function () {
  var fetchStub = routedFetch({ 'GET /api/dashboards/ghost': { status: 404, body: { detail: 'No such dashboard' } } });
  var client = createDashboardClient({ fetch: fetchStub, baseUrl: 'http://x' });
  await assert.rejects(client.load('ghost'), function (err) {
    assert.equal(err.status, 404);
    assert.match(err.message, /No such dashboard/);
    return true;
  });
});

test('client audit methods: filtered page, export URL, verify', async function () {
  var fetchStub = routedFetch({
    'GET /api/admin/audit?action=dashboard.&before=40&outcome=denied': { status: 200, body: { events: [{ seq: 39 }], next: null, enabled: true } },
    'GET /api/admin/audit/verify': { status: 200, body: { ok: true, checked: 3 } }
  });
  var client = createDashboardClient({ fetch: fetchStub, baseUrl: 'http://x' });
  var page = await client.auditLog({ action: 'dashboard.', actor: '', before: 40, outcome: 'denied' });
  assert.equal(page.events[0].seq, 39);
  assert.equal(fetchStub.calls[0].init.credentials, 'include');
  assert.equal(client.auditExportUrl({ actor: 'alice', before: 40, limit: 5 }, 'jsonl'),
    'http://x/api/admin/audit/export?actor=alice&format=jsonl');
  assert.equal((await client.auditVerify()).ok, true);
});

test('client governance methods: owner-aware load/save, grants, policy, lineage, admin', async function () {
  var POLICY = { rows: [{ field: 'site', allow: { 'group:a': ['A'] } }] };
  var fetchStub = routedFetch({
    'GET /api/dashboards/d1?owner=bob': { status: 200, body: SPEC },
    'POST /api/dashboards?owner=bob': { status: 200, body: { dashboard: { id: 'd1' } } },
    'GET /api/directory': { status: 200, body: { users: ['bob'], groups: ['a'] } },
    'POST /api/dashboards/d1/grants': { status: 200, body: { grants: [{ principal: 'group:a', level: 'view' }] } },
    'GET /api/datasets/t/grants?store=s3&owner=bob': { status: 200, body: { grants: [] } },
    'PUT /api/datasets/t/policy?store=s3': { status: 200, body: { policy: POLICY } },
    'GET /api/datasets/t?owner=bob': { status: 200, body: [['a'], [1]] },
    'GET /api/datasets/t/profile?store=s3': { status: 200, body: { columns: [{ name: 'a', role: 'measure' }], roles: ['measure', 'key'] } },
    'PUT /api/datasets/t/roles?store=s3': { status: 200, body: { columns: [{ name: 'a', role: 'key', set: true }], roles: ['measure', 'key'] } },
    'GET /api/admin/lineage': { status: 200, body: { dashboards: [] } },
    'POST /api/admin/roles/assign': { status: 200, body: { assignments: { 'group:a': 'viewer' } } },
    'DELETE /api/admin/groups/a%20b': { status: 200, body: { groups: [] } }
  });
  var client = createDashboardClient({ fetch: fetchStub, baseUrl: 'http://x' });
  assert.deepEqual(await client.load('d1', { owner: 'bob' }), SPEC);
  assert.equal((await client.save(SPEC, { owner: 'bob' })).id, 'd1');
  assert.deepEqual((await client.directory()).groups, ['a']);
  var grants = await client.setGrant('dashboard', 'd1', 'group:a', 'view');
  assert.equal(grants[0].level, 'view');
  assert.deepEqual(JSON.parse(fetchStub.calls[3].init.body), { principal: 'group:a', level: 'view' });
  assert.deepEqual(await client.grants('dataset', 't', { store: 's3', owner: 'bob' }), []);
  assert.deepEqual(await client.setPolicy('t', POLICY, { store: 's3' }), POLICY);
  assert.deepEqual(await client.getDataset('t', { owner: 'bob' }), [['a'], [1]]);
  assert.deepEqual((await client.lineage({ all: true })).dashboards, []);
  assert.equal((await client.assignRole('group:a', 'viewer'))['group:a'], 'viewer');
  assert.deepEqual(await client.deleteGroup('a b'), []);
  assert.equal((await client.getDatasetProfile('t', { store: 's3' })).columns[0].role, 'measure');
  var updated = await client.setDatasetRoles('t', { a: 'key' }, { store: 's3' });
  assert.deepEqual(updated.columns[0], { name: 'a', role: 'key', set: true });
  assert.deepEqual(JSON.parse(fetchStub.calls[fetchStub.calls.length - 1].init.body), { roles: { a: 'key' } });
});

test('client scheduling methods', async function () {
  var fetchStub = routedFetch({
    'GET /api/schedules/status': { status: 200, body: { email: true } },
    'GET /api/schedules?all=1': { status: 200, body: { schedules: [{ id: 's1' }] } },
    'POST /api/schedules': { status: 200, body: { schedule: { id: 's2' } } },
    'POST /api/schedules/s2/run': { status: 200, body: { run: { status: 'ok' } } },
    'GET /api/schedules/s2/runs': { status: 200, body: { runs: [{ status: 'ok' }] } },
    'GET /api/cron/preview?cron=0%207%20*%20*%20*&tz=Europe%2FParis': { status: 200, body: { description: 'every day at 07:00' } },
    'PUT /api/me/profile': { status: 200, body: { email: 'a@b.c' } },
    'DELETE /api/schedules/s2': { status: 200, body: { schedules: [] } }
  });
  var client = createDashboardClient({ fetch: fetchStub, baseUrl: 'http://x' });
  assert.equal((await client.scheduleStatus()).email, true);
  assert.equal((await client.listSchedules({ all: true }))[0].id, 's1');
  assert.equal((await client.saveSchedule({ kind: 'alert' })).id, 's2');
  assert.equal((await client.runSchedule('s2')).run.status, 'ok');
  assert.equal((await client.scheduleRuns('s2'))[0].status, 'ok');
  assert.equal((await client.cronPreview('0 7 * * *', 'Europe/Paris')).description, 'every day at 07:00');
  assert.equal((await client.setProfile({ email: 'a@b.c' })).email, 'a@b.c');
  assert.deepEqual(await client.deleteSchedule('s2'), []);
});
