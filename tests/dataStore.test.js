/**
 * Unit tests for the data store: connector fetch (cookie auth), shared-request
 * de-duplication, TTL caching, forced refetch, and the error/empty contract.
 *
 * Run with `node --test`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDataStore, DataError, isEmptyData, clearSharedCache, pushdownQuery } from '../src/dataStore.js';
import { sourceAxis } from '../src/join.js';

var CX_DATA = { y: { vars: ['R'], smps: ['A', 'B'], data: [[1, 2]] } };

/**
 * Build a fake fetch that records calls and returns a canned response.
 * @param {object} [opts] - { ok, status, body }.
 * @returns {function} A fetch stub with a `.calls` array.
 */
function fakeFetch(opts) {
  opts = opts || {};
  var ok = opts.ok !== false;
  var status = opts.status || 200;
  var body = opts.body != null ? opts.body : JSON.stringify(CX_DATA);
  var fn = function (url, init) {
    fn.calls.push({ url: url, init: init });
    return Promise.resolve({
      ok: ok,
      status: status,
      text: function () { return Promise.resolve(body); }
    });
  };
  fn.calls = [];
  return fn;
}

test('resolves inline sources without fetching', async function () {
  var fetchStub = fakeFetch();
  var store = createDataStore({ fetch: fetchStub, cache: new Map() });
  var data = await store.resolve('inline', { kind: 'inline', value: CX_DATA });
  assert.equal(data, CX_DATA);
  assert.equal(fetchStub.calls.length, 0);
});

test('fetches a connector source with cookie credentials', async function () {
  var fetchStub = fakeFetch();
  var store = createDataStore({ fetch: fetchStub, cache: new Map() });
  var data = await store.resolve('sales', { kind: 'connector', url: '/api/data?source=sales' });
  assert.deepEqual(data, CX_DATA);
  assert.equal(fetchStub.calls.length, 1);
  assert.equal(fetchStub.calls[0].init.credentials, 'include');
});

test('resolves a dataset source via the baseUrl datasets endpoint', async function () {
  var fetchStub = fakeFetch();
  var store = createDataStore({ fetch: fetchStub, cache: new Map(), baseUrl: 'http://x' });
  var data = await store.resolve('sales', { kind: 'dataset', id: 'sales 2026' });
  assert.deepEqual(data, CX_DATA);
  assert.equal(fetchStub.calls[0].url, 'http://x/api/datasets/sales%202026');
  assert.equal(fetchStub.calls[0].init.credentials, 'include');
});

test('a dataset source honors an explicit url (e.g. a signed url_for)', async function () {
  var fetchStub = fakeFetch();
  var store = createDataStore({ fetch: fetchStub, cache: new Map() });
  await store.resolve('sales', { kind: 'dataset', id: 'sales', url: 'https://cdn/signed' });
  assert.equal(fetchStub.calls[0].url, 'https://cdn/signed');
});

test('a dataset source appends its named store as a query param', async function () {
  var fetchStub = fakeFetch();
  var store = createDataStore({ fetch: fetchStub, cache: new Map(), baseUrl: 'http://x' });
  await store.resolve('sales', { kind: 'dataset', id: 'sales', store: 's3-prod' });
  assert.equal(fetchStub.calls[0].url, 'http://x/api/datasets/sales?store=s3-prod');
});

test('de-duplicates concurrent requests for the same source (single request)', async function () {
  var fetchStub = fakeFetch();
  var store = createDataStore({ fetch: fetchStub, cache: new Map() });
  var src = { kind: 'connector', url: '/api/data?source=sales' };
  var results = await Promise.all([
    store.resolve('a', src),
    store.resolve('b', src)  // different ref, same url -> shared fetch
  ]);
  assert.equal(fetchStub.calls.length, 1);
  assert.deepEqual(results[0], results[1]);
});

test('a cache hit within ttl avoids re-querying the backend', async function () {
  var clock = { t: 1000 };
  var fetchStub = fakeFetch();
  var store = createDataStore({
    fetch: fetchStub, cache: new Map(), ttl: 5000, now: function () { return clock.t; }
  });
  var src = { kind: 'connector', url: '/api/data?source=sales' };

  await store.resolve('sales', src);
  assert.equal(fetchStub.calls.length, 1);

  clock.t = 3000; // still within ttl
  await store.resolve('sales', src);
  assert.equal(fetchStub.calls.length, 1, 'served from cache');

  clock.t = 7000; // ttl expired
  await store.resolve('sales', src);
  assert.equal(fetchStub.calls.length, 2, 'refetched after expiry');
});

test('force bypasses a fresh cache entry', async function () {
  var fetchStub = fakeFetch();
  var store = createDataStore({ fetch: fetchStub, cache: new Map(), ttl: 100000, now: function () { return 0; } });
  var src = { kind: 'connector', url: '/api/data?source=sales' };
  await store.resolve('sales', src);
  await store.resolve('sales', src, { force: true });
  assert.equal(fetchStub.calls.length, 2);
});

test('surfaces the connector error detail and status', async function () {
  var fetchStub = fakeFetch({ ok: false, status: 422, body: JSON.stringify({ detail: 'Query returned no rows' }) });
  var store = createDataStore({ fetch: fetchStub, cache: new Map() });
  await assert.rejects(
    store.resolve('sales', { kind: 'connector', url: '/api/data?source=sales' }),
    function (err) {
      assert.ok(err instanceof DataError);
      assert.equal(err.status, 422);
      assert.match(err.message, /no rows/);
      return true;
    }
  );
});

test('a per-source ttl overrides the store default', async function () {
  var clock = { t: 0 };
  var fetchStub = fakeFetch();
  var store = createDataStore({ fetch: fetchStub, cache: new Map(), ttl: 0, now: function () { return clock.t; } });
  var src = { kind: 'connector', url: '/api/data?source=sales', ttl: 10000 };
  await store.resolve('sales', src);
  clock.t = 5000;
  await store.resolve('sales', src);
  assert.equal(fetchStub.calls.length, 1, 'per-source ttl kept it cached');
});

test('isEmptyData detects rows vs. no rows', function () {
  assert.equal(isEmptyData(null), true);
  assert.equal(isEmptyData({ y: { vars: [], smps: [], data: [] } }), true);
  assert.equal(isEmptyData({ y: { vars: ['R'], smps: ['A'], data: [[1]] } }), false);
});

test('clearSharedCache empties the process-wide cache', function () {
  clearSharedCache(); // smoke: should not throw
  assert.ok(true);
});

test('substitutes $param tokens into a connector query', async function () {
  var fetchStub = fakeFetch();
  var store = createDataStore({ fetch: fetchStub, cache: new Map() });
  var src = { kind: 'connector', url: '/api/data?source=sales', query: { region: '$region', fixed: 'x' } };
  await store.resolve('sales', src, { params: { region: 'EMEA' } });
  assert.equal(fetchStub.calls.length, 1);
  assert.match(fetchStub.calls[0].url, /region=EMEA/);
  assert.match(fetchStub.calls[0].url, /fixed=x/);
});

test('drops query entries whose param is null (an "All" selection widens)', async function () {
  var fetchStub = fakeFetch();
  var store = createDataStore({ fetch: fetchStub, cache: new Map() });
  var src = { kind: 'connector', url: '/api/data?source=sales', query: { region: '$region' } };
  await store.resolve('sales', src, { params: { region: null } });
  assert.equal(fetchStub.calls[0].url, '/api/data?source=sales', 'no region param appended');
});

test('different param values are distinct cache entries (no stale collision)', async function () {
  var fetchStub = fakeFetch();
  var store = createDataStore({ fetch: fetchStub, cache: new Map(), ttl: 10000, now: function () { return 0; } });
  var src = { kind: 'connector', url: '/api/data?source=sales', query: { region: '$region' } };
  await store.resolve('sales', src, { params: { region: 'EMEA' } });
  await store.resolve('sales', src, { params: { region: 'APAC' } });
  await store.resolve('sales', src, { params: { region: 'EMEA' } }); // cached
  assert.equal(fetchStub.calls.length, 2, 'EMEA and APAC fetched once each; second EMEA served from cache');
});

test('cache key is order-independent for the same param values', async function () {
  var fetchStub = fakeFetch();
  var store = createDataStore({ fetch: fetchStub, cache: new Map(), ttl: 10000, now: function () { return 0; } });
  var src = { kind: 'connector', url: '/api/data', query: { a: '$a', b: '$b' } };
  await store.resolve('s', src, { params: { a: '1', b: '2' } });
  await store.resolve('s', src, { params: { b: '2', a: '1' } });
  assert.equal(fetchStub.calls.length, 1, 'same values in any order share one cache entry');
});

// --- kind:"join" sources ---

var LEFT = { y: { vars: ['V'], smps: ['a', 'b'], data: [[1, 2]] } };
var RIGHT = { y: { vars: ['W'], smps: ['b', 'c'], data: [[20, 30]] } };

test('resolves a join source by blending its two inputs', async function () {
  var store = createDataStore({ fetch: fakeFetch(), cache: new Map() });
  var sources = {
    l: { kind: 'inline', value: LEFT },
    r: { kind: 'inline', value: RIGHT },
    j: { kind: 'join', left: 'l', right: 'r', how: 'left' }
  };
  var data = await store.resolve('j', sources.j, { sources: sources });
  assert.deepEqual(data.y.smps, ['a', 'b']);
  assert.deepEqual(data.y.vars, ['V', 'W']);
  assert.deepEqual(data.y.data, [[1, 2], [null, 20]]);
});

test('a join fetches remote inputs with the current params and nests joins', async function () {
  var urls = [];
  var fetchStub = function (url) {
    urls.push(url);
    var body = JSON.stringify(/source=r/.test(url) ? RIGHT : LEFT);
    return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve(body); } });
  };
  var store = createDataStore({ fetch: fetchStub, cache: new Map() });
  var sources = {
    l: { kind: 'connector', url: '/api/data?source=l', query: { region: '$region' } },
    r: { kind: 'connector', url: '/api/data?source=r' },
    j: { kind: 'join', left: 'l', right: 'r', how: 'outer' },
    jj: { kind: 'join', left: 'j', right: 'r', suffix: '_again' }
  };
  var data = await store.resolve('jj', sources.jj, { sources: sources, params: { region: 'EMEA' } });
  assert.ok(urls.indexOf('/api/data?source=l&region=EMEA') !== -1, 'left input got the param');
  assert.deepEqual(data.y.vars, ['V', 'W', 'W_again']);
  assert.deepEqual(data.y.smps, ['b', 'c']);
});

test('a join resolves its inputs through opts.resolveInput when given', async function () {
  var store = createDataStore({ fetch: fakeFetch(), cache: new Map() });
  var asked = [];
  var sources = {
    l: { kind: 'connector', url: '/never' },
    r: { kind: 'connector', url: '/never' },
    j: { kind: 'join', left: 'l', right: 'r' }
  };
  var data = await store.resolve('j', sources.j, {
    sources: sources,
    resolveInput: function (ref) { asked.push(ref); return Promise.resolve(ref === 'l' ? LEFT : RIGHT); }
  });
  assert.deepEqual(asked, ['l', 'r']);
  assert.deepEqual(data.y.smps, ['b']);
});

test('a join of grouped sources reads their rows as samples even with a shared axis "vars"', async function () {
  var table = [['Country', 'Year', 'V'], ['FI', 2023, 7], ['DE', 2023, 6], ['FI', 2022, 1]];
  var grouped = function (as) {
    return { kind: 'inline', value: table, pushdown: { where: [{ column: 'Year', op: '=', value: 2023 }], groupBy: ['Country'], measures: [{ fn: 'avg', column: 'V', as: as }] } };
  };
  var sources = {
    l: grouped('sat'), r: grouped('ren'),
    j: { kind: 'join', left: 'l', right: 'r', on: 'smps', how: 'inner', axis: 'vars' },
    g: { kind: 'join', left: 'l', right: 'r', on: 'smps', axis: 'vars', pushdown: { measures: [{ fn: 'sum', column: 'sat', as: 'total' }] } }
  };
  var store = createDataStore({});
  assert.deepEqual((await store.resolve('j', sources.j, { sources: sources })).y, { vars: ['sat', 'ren'], smps: ['FI', 'DE'], data: [[7, 6], [7, 6]] });
  assert.deepEqual((await store.resolve('g', sources.g, { sources: sources })).y, { vars: ['total'], smps: ['all'], data: [[13]] });
  assert.equal(sourceAxis('j', sources), 'smps');
  // Sources that are not grouped still follow the shared axis, and a side's own axis always wins.
  assert.equal(sourceAxis('k', { a: { kind: 'inline', value: {} }, k: { kind: 'join', left: 'a', right: 'a', axis: 'vars' } }), 'vars');
  assert.equal(sourceAxis('k', { l: sources.l, k: { kind: 'join', left: 'l', right: 'l', leftAxis: 'vars' } }), 'vars');
});

test('a join rejects a missing input and a cycle without fetching', async function () {
  var fetchStub = fakeFetch();
  var store = createDataStore({ fetch: fetchStub, cache: new Map() });
  var sources = {
    l: { kind: 'connector', url: '/x' },
    j: { kind: 'join', left: 'l', right: 'ghost' },
    c1: { kind: 'join', left: 'l', right: 'c2' },
    c2: { kind: 'join', left: 'c1', right: 'l' }
  };
  await assert.rejects(store.resolve('j', sources.j, { sources: sources }), /input "ghost" not found/);
  await assert.rejects(store.resolve('c1', sources.c1, { sources: sources }), /depends on itself \(c1 -> c2 -> c1\)/);
  assert.equal(fetchStub.calls.length, 0);
});

// --- kind:"function" sources (data functions) ---

/**
 * A fetch stub for a data-function runtime: records the POSTed contract and
 * answers with a canned result (or an error).
 * @param {object} [opts] - `{ status, body }`.
 * @returns {function} fetch stub with `.calls`.
 */
function runtimeFetch(opts) {
  opts = opts || {};
  var fn = function (url, init) {
    fn.calls.push({ url: url, init: init, body: init && init.body ? JSON.parse(init.body) : null });
    var status = opts.status || 200;
    var text = JSON.stringify(opts.body || { data: { y: { vars: ['n'], smps: ['drug'], data: [[2]] } } });
    return Promise.resolve({ ok: status < 300, status: status, text: function () { return Promise.resolve(text); } });
  };
  fn.calls = [];
  return fn;
}

test('a function source POSTs its inputs, code and resolved args to the runtime', async function () {
  var fetchStub = runtimeFetch();
  var store = createDataStore({ fetch: fetchStub, cache: new Map(), baseUrl: 'http://srv' });
  var sources = {
    clin: { kind: 'inline', value: LEFT },
    genes: { kind: 'inline', axis: 'vars', value: RIGHT },
    f: { kind: 'function', language: 'r', code: 'result <- d', inputs: { d: 'clin', g: 'genes' },
      args: { k: '$k', n: 3, missing: '$unset' }, axis: 'vars' }
  };
  var data = await store.resolve('f', sources.f, { sources: sources, params: { k: 2 } });
  assert.deepEqual(data, { y: { vars: ['n'], smps: ['drug'], data: [[2]] } });
  var call = fetchStub.calls[0];
  assert.equal(call.url, 'http://srv/api/functions/run');
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.credentials, 'include');
  assert.deepEqual(call.body, {
    language: 'r', code: 'result <- d', axis: 'vars',
    inputs: { d: { data: LEFT, axis: 'smps' }, g: { data: RIGHT, axis: 'vars' } },
    params: { k: 2, n: 3, missing: null }
  });
});

test('a function source takes inputs as an array and a custom runtime URL', async function () {
  var fetchStub = runtimeFetch();
  var store = createDataStore({ fetch: fetchStub, cache: new Map() });
  var sources = { clin: { kind: 'inline', value: LEFT }, f: { kind: 'function', language: 'python', code: 'result = clin', inputs: ['clin'], runtime: 'https://rt.example/run' } };
  await store.resolve('f', sources.f, { sources: sources });
  assert.equal(fetchStub.calls[0].url, 'https://rt.example/run');
  assert.deepEqual(Object.keys(fetchStub.calls[0].body.inputs), ['clin']);
});

test('a configured default runtime is used, and a source\'s own runtime still wins', async function () {
  var sources = {
    clin: { kind: 'inline', value: LEFT },
    f: { kind: 'function', language: 'python', code: 'result = clin', inputs: ['clin'] },
    own: { kind: 'function', language: 'python', code: 'result = clin', inputs: ['clin'], runtime: 'https://spec.example/run' }
  };
  // No per-source runtime -> the server-wide default (functionsRuntime) is used.
  var a = runtimeFetch();
  var withDefault = createDataStore({ fetch: a, cache: new Map(), baseUrl: 'http://srv',
    functionsRuntime: 'https://default.example/run' });
  await withDefault.resolve('f', sources.f, { sources: sources });
  assert.equal(a.calls[0].url, 'https://default.example/run');

  // A source's own runtime overrides the configured default.
  var b = runtimeFetch();
  var override = createDataStore({ fetch: b, cache: new Map(), baseUrl: 'http://srv',
    functionsRuntime: 'https://default.example/run' });
  await override.resolve('own', sources.own, { sources: sources });
  assert.equal(b.calls[0].url, 'https://spec.example/run');

  // No default and no own runtime -> the local cxd_server endpoint.
  var c = runtimeFetch();
  var local = createDataStore({ fetch: c, cache: new Map(), baseUrl: 'http://srv' });
  await local.resolve('f', sources.f, { sources: sources });
  assert.equal(c.calls[0].url, 'http://srv/api/functions/run');
});

test('a runtime error surfaces as a DataError with its detail', async function () {
  var store = createDataStore({ fetch: runtimeFetch({ status: 400, body: { detail: 'NameError: nope' } }), cache: new Map() });
  var sources = { clin: { kind: 'inline', value: LEFT }, f: { kind: 'function', language: 'python', code: 'x', inputs: ['clin'] } };
  await assert.rejects(store.resolve('f', sources.f, { sources: sources }), function (err) {
    return err instanceof DataError && err.status === 400 && /NameError: nope/.test(err.message);
  });
  await assert.rejects(store.resolve('g', { kind: 'function', language: 'python', code: 'x', inputs: ['ghost'] }, { sources: sources }), /input "ghost" not found/);
});

test('a busy runtime (429) is retried, then gives up with its detail', async function () {
  var sources = { clin: { kind: 'inline', value: LEFT }, f: { kind: 'function', language: 'r', code: 'x', inputs: ['clin'] } };
  function reply(status, body) {
    return Promise.resolve({ ok: status < 300, status: status, text: function () { return Promise.resolve(JSON.stringify(body)); } });
  }
  var calls = 0;
  var busyTwice = function () {
    calls++;
    return calls <= 2 ? reply(429, { detail: 'Data-function runtime is busy; try again shortly' })
      : reply(200, { data: { y: { vars: ['v'], smps: ['s'], data: [[1]] } } });
  };
  var store = createDataStore({ fetch: busyTwice, cache: new Map(), busyRetryMs: 0 });
  var data = await store.resolve('f', sources.f, { sources: sources });
  assert.equal(calls, 3, 'two retries, then success');
  assert.deepEqual(data.y.vars, ['v']);

  var always = 0;
  var alwaysBusy = function () { always++; return reply(429, { detail: 'Data-function runtime is busy; try again shortly' }); };
  var stuck = createDataStore({ fetch: alwaysBusy, cache: new Map(), busyRetryMs: 0 });
  await assert.rejects(stuck.resolve('f', sources.f, { sources: sources }), /runtime is busy/);
  assert.equal(always, 7, 'first try + 6 retries');
});

test('a function source calls fetch unbound (native fetch rejects a foreign `this`)', async function () {
  var sawThis = 'unset';
  var fetchStub = function (url, init) {
    sawThis = this;
    return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve('{"data":{"y":{"vars":[],"smps":[],"data":[]}}}'); } });
  };
  var store = createDataStore({ fetch: fetchStub, cache: new Map() });
  var sources = { clin: { kind: 'inline', value: LEFT }, f: { kind: 'function', language: 'python', code: 'result = clin', inputs: ['clin'] } };
  await store.resolve('f', sources.f, { sources: sources });
  assert.equal(sawThis, undefined);
});

test('a missing default function runtime explains itself; a custom runtime keeps its status', async function () {
  var sources = { clin: { kind: 'inline', value: LEFT }, f: { kind: 'function', language: 'r', code: 'x', inputs: ['clin'] } };
  var store404 = createDataStore({ fetch: runtimeFetch({ status: 404, body: {} }), cache: new Map() });
  await assert.rejects(store404.resolve('f', sources.f, { sources: sources }), /Data functions are not available here/);
  var store401 = createDataStore({ fetch: runtimeFetch({ status: 401, body: { detail: 'Not logged in' } }), cache: new Map() });
  await assert.rejects(store401.resolve('f', sources.f, { sources: sources }), /Sign in to run data functions/);
  var custom = Object.assign({}, sources.f, { runtime: 'https://rt.example/run' });
  await assert.rejects(store404.resolve('f', custom, { sources: sources }), /HTTP 404/);
});

test('a dataset source pinned to another owner fetches with ?owner=', async function () {
  var fetchStub = fakeFetch();
  var store = createDataStore({ fetch: fetchStub, cache: new Map(), baseUrl: 'http://x' });
  await store.resolve('sales', { kind: 'dataset', id: 'sales', store: 's3', owner: 'bob' });
  assert.equal(fetchStub.calls[0].url, 'http://x/api/datasets/sales?store=s3&owner=bob');
});

test('pushdownQuery resolves $params, drops unset ones, adds extra filters, canonical JSON', function () {
  var pd = { limit: 10, where: [{ column: 'region', op: 'in', value: '$r' }, { column: 'y', op: 'is_null' },
    { column: 'amount', op: '>=', value: '$min' }], measures: [{ fn: 'count' }], groupBy: ['region'] };
  assert.equal(pushdownQuery(pd, { r: 'EMEA' }, [{ column: 's', op: '=', value: 'won' }]),
    '{"groupBy":["region"],"measures":[{"fn":"count"}],"where":[{"column":"region","op":"in","value":["EMEA"]},' +
    '{"column":"y","op":"is_null"},{"column":"s","op":"=","value":"won"}],"limit":10}');
  assert.equal(pushdownQuery({ columns: ['a'] }, {}), '{"columns":["a"]}');
});

test('a connector source with pushdown sends it as _q (and keys the cache on it)', async function () {
  var fetchStub = fakeFetch();
  var store = createDataStore({ fetch: fetchStub, cache: new Map(), baseUrl: 'http://x' });
  var src = { kind: 'connector', url: '/c/api/data?source=o', pushdown: { groupBy: ['r'], measures: [{ fn: 'count' }] } };
  await store.resolve('o', src, { where: function () { return [{ column: 'r', op: 'in', value: ['A'] }]; } });
  var url = decodeURIComponent(fetchStub.calls[0].url);
  assert.ok(url.indexOf('/c/api/data?source=o&_q={"groupBy":["r"],"measures":[{"fn":"count"}],"where":[{"column":"r","op":"in","value":["A"]}]}') === 0, url);
});

test('a pivot is reshaped here: the database gets the aggregate without pivot, orderBy or limit', async function () {
  // What the connector returns for groupBy [month, region] + sum(amount).
  var aggregate = { y: { vars: ['sum_amount'], smps: ['Jan', 'Jan', 'Feb'], data: [[10, 20, 30]] }, x: { region: ['EMEA', 'APAC', 'EMEA'] } };
  var fetchStub = fakeFetch({ body: JSON.stringify(aggregate) });
  var store = createDataStore({ fetch: fetchStub, cache: new Map(), baseUrl: 'http://x' });
  var src = { kind: 'connector', url: '/c/api/data?source=o', ttl: 60000, pushdown: {
    groupBy: ['month', 'region'], measures: [{ fn: 'sum', column: 'amount' }],
    pivot: { column: 'region' }, orderBy: [{ column: 'EMEA', desc: true }], limit: 5 } };
  var data = await store.resolve('o', src);
  var url = decodeURIComponent(fetchStub.calls[0].url);
  assert.ok(url.indexOf('/c/api/data?source=o&_q={"groupBy":["month","region"],"measures":[{"fn":"sum","column":"amount"}]}') === 0, url);
  assert.deepEqual(data, { y: { vars: ['APAC', 'EMEA'], smps: ['Feb', 'Jan'], data: [[null, 20], [30, 10]] } });
  // Served from the cache, it is pivoted again (the cache keeps the aggregate as fetched).
  assert.deepEqual(await store.resolve('o', src), data);
  assert.equal(fetchStub.calls.length, 1);
  assert.equal(pushdownQuery(src.pushdown, {}), '{"groupBy":["month","region"],"measures":[{"fn":"sum","column":"amount"}]}');
});

test('an inline source pivots in the browser, with the same answer', async function () {
  var rows = { y: { vars: ['amount'], smps: ['r1', 'r2', 'r3', 'r4'], data: [[10, 20, 25, 5]] },
    x: { month: ['Jan', 'Jan', 'Feb', 'Feb'], region: ['EMEA', 'APAC', 'EMEA', 'EMEA'] } };
  var store = createDataStore({ fetch: fakeFetch(), cache: new Map() });
  var data = await store.resolve('s', { kind: 'inline', value: rows, pushdown: {
    groupBy: ['month', 'region'], measures: [{ fn: 'sum', column: 'amount' }],
    pivot: { column: 'region' }, orderBy: [{ column: 'EMEA', desc: true }], limit: 5 } });
  assert.deepEqual(data, { y: { vars: ['APAC', 'EMEA'], smps: ['Feb', 'Jan'], data: [[null, 20], [30, 10]] } });
});

test('a root-relative connector URL resolves against a subpath baseUrl only', async function () {
  async function fetched(baseUrl, url) {
    var fetchStub = fakeFetch();
    var store = createDataStore({ fetch: fetchStub, cache: new Map(), baseUrl: baseUrl });
    await store.resolve('s', { kind: 'connector', url: url });
    return fetchStub.calls[0].url;
  }
  assert.equal(await fetched('/dashboards', '/api/gtex?list=genes'), '/dashboards/api/gtex?list=genes');
  assert.equal(await fetched('/dashboards', '/dashboards/connectors/api/data?source=a'), '/dashboards/connectors/api/data?source=a', 'already under the base');
  assert.equal(await fetched('', '/api/gtex'), '/api/gtex', 'app root');
  assert.equal(await fetched('http://x', '/api/gtex'), '/api/gtex', 'cross-origin base leaves it on the page origin');
  assert.equal(await fetched('/dashboards', 'api/gtex'), 'api/gtex', 'page-relative unchanged');
  assert.equal(await fetched('/dashboards', '//cdn/x'), '//cdn/x', 'protocol-relative unchanged');
});

test('a /connectors/api/ fetch waits once for prepareConnectors', async function () {
  var order = [];
  var fetchStub = fakeFetch();
  var wrapped = function (u, i) { order.push('fetch'); return fetchStub(u, i); };
  var store = createDataStore({ fetch: wrapped, cache: new Map(),
    prepareConnectors: function () { order.push('prepare'); return Promise.resolve(); } });
  await store.resolve('a', { kind: 'connector', url: '/connectors/api/data?source=a' });
  await store.resolve('b', { kind: 'connector', url: '/connectors/api/data?source=b' });
  await store.resolve('c', { kind: 'connector', url: '/api/other' });
  assert.deepEqual(order, ['prepare', 'fetch', 'fetch', 'fetch']);
});

test('a join with pushdown asks the connector to join in the database, else joins here', async function () {
  var sources = {
    o: { kind: 'connector', url: '/c/api/data?source=orders', query: { region: '$r' } },
    k: { kind: 'connector', url: '/c/api/data?source=customers' },
    j: { kind: 'join', left: 'o', right: 'k', on: 'cust', how: 'left',
      pushdown: { groupBy: ['segment'], measures: [{ fn: 'count' }] } }
  };
  var ORD = { y: { vars: ['amount'], smps: ['o1'], data: [[10]] }, x: { cust: ['c1'] } };
  var CUS = { y: { vars: ['size'], smps: ['c1'], data: [[3]] }, x: { cust: ['c1'], segment: ['retail'] } };
  function stub(refuse) {
    var fn = function (url) {
      fn.urls.push(decodeURIComponent(url));
      var status = 200, body;
      if (url.indexOf('/api/join') !== -1) {
        if (refuse) { status = 400; body = { detail: 'different databases' }; }
        else body = { y: { vars: ['count'], smps: ['retail'], data: [[1]] } };
      } else body = url.indexOf('orders') !== -1 ? ORD : CUS;
      return Promise.resolve({ ok: status === 200, status: status,
        text: function () { return Promise.resolve(JSON.stringify(body)); } });
    };
    fn.urls = [];
    return fn;
  }
  var inDb = stub(false);
  var store = createDataStore({ fetch: inDb, cache: new Map() });
  var data = await store.resolve('j', sources.j, { sources: sources, params: { r: 'EMEA' } });
  assert.deepEqual(data.y.smps, ['retail']);
  assert.deepEqual(inDb.urls, ['/c/api/join?_q={"groupBy":["segment"],"measures":[{"fn":"count"}]}' +
    '&how=left&left=orders&on="cust"&region=EMEA&right=customers&right_name=k']);

  var refused = stub(true);
  var store2 = createDataStore({ fetch: refused, cache: new Map() });
  var joined = await store2.resolve('j', sources.j, { sources: sources, params: { r: 'EMEA' } });
  assert.equal(refused.urls.length, 3, 'the join request, then both inputs');
  // Joined in the browser, and its query then runs in the browser too (it used
  // to be dropped): the same answer the database gave above.
  assert.deepEqual(joined.y.smps, ['retail']);
  assert.deepEqual(joined.y.vars, ['count']);
  assert.deepEqual(joined.y.data, [[1]]);
});

// --- calculatedFields: computed once on the source, through the engine's static API ---

var CALC_DATA = { y: { vars: ['Revenue', 'Units'], smps: ['s1', 's2'], data: [[100, 250], [4, 5]] } };

/**
 * A CanvasXpress stand-in whose static applyCalculatedFields records its calls
 * and appends a column per definition (the real engine computes the formula).
 * @param {Array} calls - Collects each (data, defs) call.
 * @returns {function} The stub.
 */
function calcCX(calls) {
  function CX() {}
  CX.applyCalculatedFields = function (data, defs) {
    calls.push({ data: data, defs: defs });
    var out = { y: { vars: data.y.vars.concat(defs.map(function (d) { return d.name; })), smps: data.y.smps,
      data: data.y.data.concat(defs.map(function () { return [0, 0]; })) } };
    return { data: out, errors: defs.filter(function (d) { return d.formula === 'bad'; })
      .map(function (d) { return { name: d.name, message: 'Unknown field: nope' }; }) };
  };
  return CX;
}

/**
 * Run fn with console.warn captured.
 * @param {function} fn - Async body.
 * @returns {Promise<string[]>} The warnings logged.
 */
async function captureWarnings(fn) {
  var logged = [];
  var original = console.warn;
  console.warn = function (msg) { logged.push(String(msg)); };
  try { await fn(); } finally { console.warn = original; }
  return logged;
}

test('calculatedFields are applied once on the resolved source data', async function () {
  var calls = [];
  var store = createDataStore({ CanvasXpress: calcCX(calls) });
  var source = { kind: 'inline', value: CALC_DATA, calculatedFields: [{ name: 'PerUnit', formula: 'Revenue / Units' }] };
  var data = await store.resolve('sales', source);
  assert.deepEqual(data.y.vars, ['Revenue', 'Units', 'PerUnit']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].data, CALC_DATA, 'the engine receives the source data as resolved');
  assert.deepEqual(calls[0].defs, source.calculatedFields);
  assert.deepEqual(CALC_DATA.y.vars, ['Revenue', 'Units'], 'the source value is not modified');
  // resolveSource is the same resolve without the fields.
  assert.deepEqual((await store.resolveSource('sales', source)).y.vars, ['Revenue', 'Units']);
  // No fields: no engine call.
  await store.resolve('plain', { kind: 'inline', value: CALC_DATA });
  assert.equal(calls.length, 1);
});

test('calculatedFields without the engine API pass the data through and warn once', async function () {
  var store = createDataStore({ CanvasXpress: function OldCX() {} });
  var source = { kind: 'inline', value: CALC_DATA, calculatedFields: [{ name: 'PerUnit', formula: 'Revenue / Units' }] };
  var results = [];
  var warnings = await captureWarnings(async function () {
    results.push(await store.resolve('sales', source));
    results.push(await store.resolve('sales', source));
  });
  assert.equal(results[0], CALC_DATA);
  assert.equal(warnings.length, 1, 'warned once per source');
  assert.match(warnings[0], /data source "sales".*applyCalculatedFields/);
});

test('a failing calculated field is logged and the others still apply', async function () {
  var store = createDataStore({ CanvasXpress: calcCX([]) });
  var source = { kind: 'inline', value: CALC_DATA, calculatedFields: [{ name: 'Oops', formula: 'bad' }] };
  var data;
  var warnings = await captureWarnings(async function () { data = await store.resolve('sales', source); });
  assert.ok(data.y.vars.indexOf('Oops') > -1, 'the engine result is used as returned');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Oops: Unknown field: nope/);
});

// --- pushdown in the browser: sources with no database run the same query here ---

test('an inline / dataset source runs its pushdown query in the browser, Filters picks before the group-by', async function () {
  var rows = { y: { vars: ['amount'], smps: ['r1', 'r2', 'r3', 'r4'], data: [[10, 20, 30, 40]] },
    x: { region: ['EMEA', 'APAC', 'EMEA', 'APAC'], product: ['A', 'A', 'B', 'B'] } };
  var query = { groupBy: ['region'], measures: [{ fn: 'sum', column: 'amount', as: 'total' }], orderBy: ['region'] };
  var store = createDataStore({ fetch: function () {
    return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve(JSON.stringify(rows)); } });
  }, cache: new Map() });

  var inline = await store.resolve('s', { kind: 'inline', value: rows, pushdown: query });
  assert.deepEqual(inline, { y: { vars: ['total'], smps: ['APAC', 'EMEA'], data: [[60, 40]] } });

  // A Filters pick on product (not an output) narrows the rows BEFORE grouping, as in a database.
  var where = function () { return [{ column: 'product', op: 'in', value: ['B'] }]; };
  var dataset = await store.resolve('d', { kind: 'dataset', id: 'sales', pushdown: query }, { where: where });
  assert.deepEqual(dataset, { y: { vars: ['total'], smps: ['APAC', 'EMEA'], data: [[40, 30]] } });

  // $param tokens resolve as for a connector; an unset param drops the filter.
  var withParam = Object.assign({}, query, { where: [{ column: 'region', op: '=', value: '$r' }] });
  assert.deepEqual((await store.resolve('p', { kind: 'inline', value: rows, pushdown: withParam }, { params: { r: 'EMEA' } })).y.smps, ['EMEA']);
  assert.deepEqual((await store.resolve('p', { kind: 'inline', value: rows, pushdown: withParam }, { params: {} })).y.smps, ['APAC', 'EMEA']);
  // resolveSource runs it too (it is part of fetching the source, not a calculated field).
  assert.deepEqual((await store.resolveSource('s', { kind: 'inline', value: rows, pushdown: query })).y.vars, ['total']);
});

test('a source without a pushdown query resolves exactly as before (same object, no extra step)', async function () {
  var value = { y: { vars: ['v'], smps: ['a'], data: [[1]] } };
  var store = createDataStore({ cache: new Map() });
  assert.equal(await store.resolve('s', { kind: 'inline', value: value }), value);
});
