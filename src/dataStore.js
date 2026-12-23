/**
 * Data resolution for dashboards: inline values and authenticated
 * `canvasxpress-connectors` endpoints, with per-source caching, in-flight
 * request de-duplication, and TTL.
 *
 * Phase 2 goals this module delivers:
 *  - `kind: "connector"` sources fetch from a connectors endpoint (cookie-auth;
 *    no credentials in the browser — the session cookie carries identity).
 *  - Panels that share a `dataRef` (or any two sources with the same cache key)
 *    issue a single request; a cache hit avoids re-querying the backend.
 *  - A refresh/TTL story so a dashboard can serve panels from cache and refetch
 *    on an interval.
 *
 * The connectors contract (`GET /api/data?source=<name>`) returns a CanvasXpress
 * data object `{ y: { vars, smps, data }, x? }`, and non-2xx responses carry a
 * JSON `{ detail }` message. See canvasxpress-connectors `web/byo_app.py`.
 *
 * A `kind:"join"` source blends two other sources on a key (see `join.js`);
 * it is computed from its inputs on every resolve and never cached itself.
 *
 * @module dataStore
 */

import { joinData, derivedCycle, sourceAxis } from './join.js';
import { runPushdown, pivotPushdown } from './pushdown.js';

/**
 * A process-wide default cache shared across `renderDashboard` calls, so two
 * dashboards (or a re-render) hitting the same connector source reuse one fetch.
 * @type {Map<string, {expires: number, data: object}>}
 */
var sharedCache = new Map();

/**
 * Create a data store.
 *
 * @param {object} [options] - Store options.
 * @param {function} [options.fetch] - fetch implementation; defaults to global.
 * @param {Map} [options.cache] - Cache map to use; defaults to a shared module
 *   cache. Pass a fresh `new Map()` to isolate a dashboard.
 * @param {number} [options.ttl=0] - Default cache lifetime in ms for connector
 *   sources without their own `ttl`. `0` disables cross-call caching (each new
 *   render refetches) while still de-duplicating concurrent in-flight requests.
 * @param {function} [options.now] - Clock returning ms; defaults to Date.now
 *   (injectable for tests).
 * @param {string} [options.baseUrl=''] - Base URL of the cxd_server, used to
 *   resolve `kind:"dataset"` sources via `GET /api/datasets/{id}`, and prefixed
 *   to root-relative connector URLs ("/api/x") that aren't already under it.
 * @param {function} [options.prepareConnectors] - Called once (may return a
 *   Promise) before the first fetch of a `/connectors/api/` URL, e.g. to open
 *   the bridged connectors session.
 * @param {number} [options.busyRetryMs=250] - First wait before retrying a data
 *   function the runtime refused as busy (429); doubles per retry, capped at 2s.
 * @param {string} [options.functionsRuntime] - Optional default runtime URL for
 *   `kind:"function"` sources that carry no `runtime` of their own. The cxd_server
 *   app no longer injects this: the browser posts function sources to the main
 *   app (`<baseUrl>/api/functions/run`), which authorizes them and forwards to the
 *   server-wide runtime itself. A source's own `runtime` still wins and is called
 *   directly (bypassing that authorization). Left here for non-cxd_server hosts.
 * @param {function} [options.EventSource] - EventSource constructor for
 *   `kind:"live"` subscriptions; defaults to the global (injectable for tests).
 *   When neither exists (e.g. server-side), `subscribe` is a no-op.
 * @returns {DataStore} The store.
 */
export function createDataStore(options) {
  options = options || {};
  var fetchImpl = options.fetch || (typeof globalThis !== 'undefined' ? globalThis.fetch : undefined);
  var cache = options.cache || sharedCache;
  var defaultTtl = options.ttl != null ? options.ttl : 0;
  var now = options.now || function () { return Date.now(); };
  var baseUrl = options.baseUrl || '';
  var busyRetryMs = options.busyRetryMs != null ? options.busyRetryMs : 250;
  var functionsRuntime = options.functionsRuntime || '';
  var EventSourceImpl = options.EventSource ||
    (typeof globalThis !== 'undefined' ? globalThis.EventSource : undefined);
  // The CanvasXpress library, for a source's calculatedFields (its static
  // applyCalculatedFields evaluates the engine's formula language, no chart).
  var CX = options.CanvasXpress ||
    (typeof globalThis !== 'undefined' ? globalThis.CanvasXpress : undefined);
  var warned = {};   // ref -> true once its calculated-field problem was logged
  var inflight = {}; // cacheKey -> Promise<data>
  var prepareConnectors = options.prepareConnectors;
  var connectorsReady = null;

  /**
   * Resolve a root-relative URL ("/api/x", "/connectors/api/data?...") against
   * a same-origin SUBPATH `baseUrl` ("/dashboards"), so a stored spec works at
   * the app root ("") and behind a subpath, from pages at any depth (Builder
   * at the root, view.html in /examples/). Only a path base is applied: an
   * absolute-origin base ("https://host", a cross-origin embed) leaves
   * connector URLs on the page's own origin, as before. Absolute,
   * protocol-relative and page-relative URLs, and ones already under the base,
   * are returned unchanged.
   * @param {string} url - The URL as written in the spec.
   * @returns {string} The URL to fetch.
   * @private
   */
  function appUrl(url) {
    if (!baseUrl || baseUrl.charAt(0) !== '/' || typeof url !== 'string' ||
        url.charAt(0) !== '/' || url.charAt(1) === '/') return url;
    if (url.indexOf(baseUrl + '/') === 0) return url;
    return baseUrl + url;
  }

  /**
   * Run the host's `prepareConnectors` hook once (e.g. open the connectors
   * session); later calls share its promise. A failure is retried next time.
   * @returns {(Promise|null)} The pending preparation, or null with no hook.
   * @private
   */
  function prepareConnectorsOnce() {
    if (typeof prepareConnectors !== 'function') return null;
    if (!connectorsReady) {
      connectorsReady = Promise.resolve().then(prepareConnectors);
      connectorsReady.then(null, function () { connectorsReady = null; });
    }
    return connectorsReady;
  }

  /**
   * Build the cache key for a source. Connector sources key on their URL so
   * different refs pointing at the same endpoint still share one fetch.
   * @param {string} ref - The source's ref name (fallback key for inline).
   * @param {object} sourceSpec - The data source spec.
   * @returns {string} A cache key.
   */
  function keyFor(ref, sourceSpec, params, where) {
    if (sourceSpec && sourceSpec.kind === 'connector') {
      return 'connector:' + appendQuery(sourceSpec.url, resolvedQuery(sourceSpec, params, where));
    }
    if (sourceSpec && sourceSpec.kind === 'dataset') return 'dataset:' + datasetUrl(sourceSpec, params);
    return 'ref:' + ref;
  }

  /**
   * Resolve a source's `query` template against the current parameter values:
   * each `"$name"` token becomes `params[name]`, and any entry whose resolved
   * value is `null`/`undefined` is dropped (an unset param does not narrow the
   * query — this is how an "All" sentinel widens back to everything). A literal
   * (non-`$`) query value passes through unchanged.
   * @param {object} sourceSpec - The data source spec (may carry `query`).
   * @param {object} [params] - Current param values (name -> value).
   * @returns {object} Concrete query params, ready to encode.
   * @private
   */
  function resolvedQuery(sourceSpec, params, where) {
    var template = sourceSpec && sourceSpec.query;
    var out = {};
    // A pushdown query rides along as `_q` (JSON): the connector aggregates,
    // filters and limits in the database.
    if (sourceSpec && sourceSpec.kind === 'connector' && sourceSpec.pushdown) {
      out._q = pushdownQuery(sourceSpec.pushdown, params, where);
    }
    if (!template) return out;
    params = params || {};
    for (var name in template) {
      if (!Object.prototype.hasOwnProperty.call(template, name)) continue;
      var token = template[name];
      var value = token;
      if (typeof token === 'string' && token.charAt(0) === '$') {
        value = params[token.slice(1)];
      }
      if (value != null) out[name] = value;
    }
    return out;
  }

  /**
   * Append a query object to a URL as a sorted, encoded query string (sorted so
   * the same params always produce the same cache key regardless of key order).
   * @param {string} url - The base URL (may already carry a query string).
   * @param {object} query - Concrete query params from {@link resolvedQuery}.
   * @returns {string} The URL with the query appended (unchanged if empty).
   * @private
   */
  function appendQuery(url, query) {
    var names = Object.keys(query || {}).sort();
    if (!names.length) return url;
    var pairs = [];
    for (var i = 0; i < names.length; i++) {
      pairs.push(encodeURIComponent(names[i]) + '=' + encodeURIComponent(query[names[i]]));
    }
    return url + (url.indexOf('?') === -1 ? '?' : '&') + pairs.join('&');
  }

  /**
   * Build the fetch URL for a stored dataset source. A source may carry an
   * explicit `url` (e.g. a signed `url_for` the server handed back); otherwise
   * it resolves to the owner-scoped `GET /api/datasets/{id}` endpoint (with
   * `?owner=` when the source is pinned to another owner).
   * @param {object} sourceSpec - Dataset source spec (has `id`, optional `url`,
   *   `store`, `owner`).
   * @returns {string} The URL to fetch the CanvasXpress data object from.
   */
  function datasetUrl(sourceSpec, params) {
    var url;
    if (sourceSpec.url) {
      url = sourceSpec.url;
    } else {
      url = baseUrl + '/api/datasets/' + encodeURIComponent(sourceSpec.id);
      var query = [];
      if (sourceSpec.store) query.push('store=' + encodeURIComponent(sourceSpec.store));
      // A dashboard opened from another owner pins its datasets to that owner.
      if (sourceSpec.owner) query.push('owner=' + encodeURIComponent(sourceSpec.owner));
      if (query.length) url += '?' + query.join('&');
    }
    return appendQuery(url, resolvedQuery(sourceSpec, params));
  }

  /**
   * Fetch a cookie-authenticated URL (connector or dataset), parsing the
   * shared error/empty contract (non-2xx carries a JSON `detail`).
   * @param {string} url - The endpoint URL.
   * @param {object} [headers] - Optional extra request headers.
   * @returns {Promise<object>} The CanvasXpress data object.
   */
  function fetchUrl(url, headers) {
    if (typeof fetchImpl !== 'function') {
      return Promise.reject(new Error('no fetch available for remote data source'));
    }
    url = appUrl(url);
    var init = { credentials: 'include' };
    if (headers) init.headers = headers;
    // A database source (the bridged connectors app) needs its session first:
    // opened once, before the first such fetch, so a render never races it.
    var ready = /\/connectors\/api\//.test(url) ? prepareConnectorsOnce() : null;
    var go = function () { return fetchImpl(url, init); };
    return (ready ? ready.then(go, go) : go()).then(function (res) {
      return res.text().then(function (text) {
        var payload = parseJson(text);
        if (!res.ok) {
          var detail = payload && payload.detail ? payload.detail : ('HTTP ' + res.status);
          throw new DataError(detail, res.status);
        }
        return payload;
      });
    });
  }

  /**
   * The connector URL that joins a `kind:"join"` source in the database, or
   * null when it must be joined in the browser. It applies when the join has
   * `pushdown` (true, or a pushdown query run over the joined rows), both
   * inputs are plain connector sources on one connectors server
   * (`<base>/api/data?source=<name>`, no pushdown of their own), both are
   * row-oriented, and no custom `suffix` is set. The inputs' `query` params
   * ride along (they fill the SQL's bind parameters).
   * @param {object} join - The join source spec.
   * @param {object} sources - The spec's data map.
   * @param {object} [params] - Current param values.
   * @returns {(string|null)} The URL.
   * @private
   */
  function sqlJoinUrl(join, sources, params) {
    if (!join.pushdown || join.suffix != null) return null;
    if ((join.axis && join.axis !== 'smps') || (join.leftAxis && join.leftAxis !== 'smps') ||
        (join.rightAxis && join.rightAxis !== 'smps')) return null;
    var parts = [];
    var sides = [join.left, join.right];
    for (var i = 0; i < 2; i++) {
      var src = sources[sides[i]];
      if (!src || src.kind !== 'connector' || src.pushdown || typeof src.url !== 'string') return null;
      if (src.axis && src.axis !== 'smps') return null;
      var m = /^(.*)\/api\/data\?source=([^&]+)(?:&.*)?$/.exec(src.url);
      if (!m) return null;
      parts.push({ base: m[1], name: decodeURIComponent(m[2]), query: resolvedQuery(src, params) });
    }
    if (parts[0].base !== parts[1].base) return null;
    var query = {};
    [parts[0].query, parts[1].query].forEach(function (q) {
      for (var k in q) if (Object.prototype.hasOwnProperty.call(q, k)) query[k] = q[k];
    });
    query.left = parts[0].name;
    query.right = parts[1].name;
    query.on = JSON.stringify(join.on == null ? 'smps' : join.on);
    query.how = join.how || 'inner';
    query.right_name = join.right;
    if (typeof join.pushdown === 'object') query._q = pushdownQuery(join.pushdown, params);
    return appendQuery(parts[0].base + '/api/join', query);
  }

  /**
   * Add a source's calculated fields to its resolved data, through the
   * engine's static `CanvasXpress.applyCalculatedFields` (the same safe
   * formula language and binning as a chart's calculatedFields). Computed once
   * per resolve, so every panel, Filters panel, join and link on the source sees
   * the same columns. Without that API (an older CanvasXpress) or when a field
   * fails, the data passes through without it and the problem is logged once.
   * @param {string} ref - The source ref name (for messages).
   * @param {Array} defs - The source's `calculatedFields`.
   * @param {object} data - The resolved CanvasXpress data object (not modified).
   * @returns {object} The data with the fields added.
   */
  function withCalculatedFields(ref, defs, data) {
    if (!CX || typeof CX.applyCalculatedFields !== 'function') {
      warnOnce(ref, 'calculated fields need a CanvasXpress version with CanvasXpress.applyCalculatedFields; showing the data without them');
      return data;
    }
    var result = CX.applyCalculatedFields(data, defs);
    if (result.errors && result.errors.length) {
      warnOnce(ref, 'calculated field problem(s): ' + result.errors.map(function (e) {
        return (e.name || '?') + ': ' + e.message;
      }).join('; '));
    }
    return result.data;
  }

  /**
   * The step that runs a source's `pushdown` query in the browser, for a source
   * with no database to run it: inline, dataset and function sources, and a
   * join made in the browser. `$param` tokens and the Filters-panel filters
   * (`opts.where`) resolve exactly as for a connector (see pushdownQuery).
   * @param {string} ref - The source ref name.
   * @param {object} sourceSpec - The data source spec.
   * @param {object} opts - Resolution options (params, where, sources).
   * @returns {function(object): object} Data -> shaped data (identity without a query).
   */
  function inBrowser(ref, sourceSpec, opts) {
    return function (data) {
      var where = typeof opts.where === 'function' ? opts.where(ref) : null;
      var query = JSON.parse(pushdownQuery(sourceSpec.pushdown, opts.params, where));
      var axis = sourceSpec.kind === 'join' ? sourceAxis(ref, opts.sources || {}) : (sourceSpec.axis || 'smps');
      return pivoted(sourceSpec)(runPushdown(data, query, axis));
    };
  }

  /**
   * The step that pivots an aggregate, for a source whose `pushdown` has a
   * `pivot`. It runs after the aggregate wherever that was computed (the
   * database for a connector or a database join, the browser otherwise), so
   * every kind of source pivots the same way.
   * @param {object} sourceSpec - The data source spec.
   * @returns {function(object): object} Aggregate -> pivoted data (identity without a pivot).
   */
  function pivoted(sourceSpec) {
    var p = sourceSpec && sourceSpec.pushdown;
    if (!p || typeof p !== 'object' || !p.pivot) return function (data) { return data; };
    return function (data) { return pivotPushdown(data, p); };
  }

  /**
   * Chain the pivot step onto a resolve, only when the source has a pivot (a
   * source without one resolves exactly as before, no extra tick).
   * @param {Promise<object>} promise - The resolve (an aggregate).
   * @param {object} sourceSpec - The data source spec.
   * @returns {Promise<object>} The (pivoted) resolve.
   */
  function thenPivot(promise, sourceSpec) {
    var p = sourceSpec && sourceSpec.pushdown;
    return p && typeof p === 'object' && p.pivot ? promise.then(pivoted(sourceSpec)) : promise;
  }

  /**
   * Chain the browser pushdown step onto a resolve, only when the source has
   * a query (a source without one resolves exactly as before, no extra tick).
   * @param {Promise<object>} promise - The resolve.
   * @param {string} ref - The source ref name.
   * @param {object} sourceSpec - The data source spec.
   * @param {object} opts - Resolution options.
   * @returns {Promise<object>} The (shaped) resolve.
   */
  function shapeInBrowser(promise, ref, sourceSpec, opts) {
    var p = sourceSpec.pushdown;
    if (!p || typeof p !== 'object' || Array.isArray(p)) return promise;
    return promise.then(inBrowser(ref, sourceSpec, opts));
  }

  /**
   * Log a data-source problem once per source (a resolve runs per render).
   * @param {string} ref - The source ref name.
   * @param {string} message - What went wrong.
   * @returns {void}
   */
  function warnOnce(ref, message) {
    if (warned[ref] || typeof console === 'undefined') return;
    warned[ref] = true;
    console.warn('canvasxpress-dashboards: data source "' + ref + '": ' + message);
  }

  return {
    cache: cache,

    /**
     * Resolve a data source to a CanvasXpress data object, with its
     * `calculatedFields` added (see {@link withCalculatedFields}). Same options
     * as {@link resolveSource}.
     * @param {string} ref - The source ref name.
     * @param {object} sourceSpec - The data source spec.
     * @param {object} [opts] - Resolution options (see resolveSource).
     * @returns {Promise<object>} The resolved data.
     */
    resolve: function (ref, sourceSpec, opts) {
      var resolved = this.resolveSource(ref, sourceSpec, opts);
      var defs = sourceSpec && sourceSpec.calculatedFields;
      if (!Array.isArray(defs) || !defs.length) return resolved;
      return resolved.then(function (data) { return withCalculatedFields(ref, defs, data); });
    },

    /**
     * Resolve a data source to a CanvasXpress data object, as fetched (without
     * its calculated fields).
     * @param {string} ref - The source ref name (for cache keying/errors).
     * @param {object} sourceSpec - The data source spec (inline | connector |
     *   dataset | join).
     * @param {object} [opts] - Resolution options.
     * @param {boolean} [opts.force=false] - Bypass a fresh cache entry and refetch.
     * @param {object} [opts.params] - Current dashboard parameter values, used to
     *   resolve the source's `query` template (`$name` tokens) and to key the
     *   cache so different parameter values are distinct fetches.
     * @param {object} [opts.sources] - The spec's `data` map; a `kind:"join"`
     *   source looks its `left`/`right` refs up here.
     * @param {function} [opts.where] - `function(ref)` returning extra pushdown
     *   filters (`[{column, op, value}]`) for a connector source with `pushdown`.
     * @param {function} [opts.resolveInput] - `function(ref)` returning a
     *   Promise of a join input's data. The renderer passes its per-render memo
     *   so a join shares the fetch of an input panels already use. Defaults to
     *   resolving `opts.sources[ref]` through this store with the same options.
     * @returns {Promise<object>} The resolved data.
     */
    resolveSource: function (ref, sourceSpec, opts) {
      opts = opts || {};
      if (!sourceSpec) return Promise.reject(new Error('data source "' + ref + '" not found'));

      if (sourceSpec.kind === 'inline') {
        return shapeInBrowser(Promise.resolve(sourceSpec.value), ref, sourceSpec, opts);
      }
      if (sourceSpec.kind === 'live') {
        // A live source has no snapshot to fetch: its data arrives as ticks over
        // `subscribe`. Resolve to its `initial` seed, or an empty-but-valid object
        // so the panel can instantiate and the first tick fills it in.
        return Promise.resolve(sourceSpec.initial || emptyLiveData(sourceSpec.variables));
      }
      if (sourceSpec.kind === 'join') {
        var self = this;
        var sqlJoin = sqlJoinUrl(sourceSpec, opts.sources || {}, opts.params);
        if (sqlJoin) {
          // Both inputs are tables of one connector database: join (and
          // aggregate) there. Anything it refuses is joined here instead, and
          // then its pushdown query runs here too (it used to be dropped).
          return fetchUrl(sqlJoin).then(pivoted(sourceSpec), function () {
            return shapeInBrowser(resolveJoin(self, ref, sourceSpec, opts), ref, sourceSpec, opts);
          });
        }
        return shapeInBrowser(resolveJoin(this, ref, sourceSpec, opts), ref, sourceSpec, opts);
      }
      if (sourceSpec.kind === 'function') {
        return shapeInBrowser(resolveFunction(this, ref, sourceSpec, opts, {
          fetch: fetchImpl, baseUrl: baseUrl, params: opts.params, busyRetryMs: busyRetryMs,
          functionsRuntime: functionsRuntime
        }), ref, sourceSpec, opts);
      }
      if (sourceSpec.kind !== 'connector' && sourceSpec.kind !== 'dataset') {
        return Promise.reject(new Error('unknown data source kind "' + sourceSpec.kind + '"'));
      }

      // Extra pushdown filters for this source (the renderer's Filters panel).
      var where = typeof opts.where === 'function' ? opts.where(ref) : null;
      var key = keyFor(ref, sourceSpec, opts.params, where);
      var ttl = sourceSpec.ttl != null ? sourceSpec.ttl : defaultTtl;
      var url = sourceSpec.kind === 'dataset'
        ? datasetUrl(sourceSpec, opts.params)
        : appendQuery(sourceSpec.url, resolvedQuery(sourceSpec, opts.params, where));

      // A dataset has no database: its pushdown query runs here, over the
      // cached rows (the cache keeps the rows as fetched). A connector's ran
      // in its database, as the `_q` of the URL.
      var isDataset = sourceSpec.kind === 'dataset';
      // A connector's aggregate comes back from its database; a `pivot` then
      // reshapes it here (the cache keeps the aggregate as fetched).

      if (!opts.force) {
        var hit = cache.get(key);
        if (hit && hit.expires > now()) {
          return isDataset ? shapeInBrowser(Promise.resolve(hit.data), ref, sourceSpec, opts) : thenPivot(Promise.resolve(hit.data), sourceSpec);
        }
        if (inflight[key]) return isDataset ? shapeInBrowser(inflight[key], ref, sourceSpec, opts) : thenPivot(inflight[key], sourceSpec);
      }

      var promise = fetchUrl(url, sourceSpec.headers).then(function (data) {
        if (ttl > 0) cache.set(key, { expires: now() + ttl, data: data });
        delete inflight[key];
        return data;
      }, function (err) {
        delete inflight[key];
        throw err;
      });

      inflight[key] = promise;
      return isDataset ? shapeInBrowser(promise, ref, sourceSpec, opts) : thenPivot(promise, sourceSpec);
    },

    /**
     * Invalidate a cached source (used before a scheduled refresh).
     * @param {string} ref - The source ref name.
     * @param {object} sourceSpec - The data source spec.
     * @param {object} [params] - Current param values (to key the entry).
     * @returns {void}
     */
    invalidate: function (ref, sourceSpec, params) {
      cache.delete(keyFor(ref, sourceSpec, params));
    },

    /**
     * Subscribe to a `kind:"live"` source: open a Server-Sent-Events stream on
     * its `url` (a canvasxpress-connectors SSE endpoint, cookie-authenticated —
     * no credential in the browser) and hand each `tick` event's parsed payload
     * to `handlers.onTick`. Reconnection is native to EventSource (the server
     * sends a `retry` hint); `onError` reports a dropped connection without
     * tearing it down, so a panel keeps its last good data while it reconnects.
     * @param {string} ref - The source ref name (passed back to the handlers).
     * @param {object} sourceSpec - The live source spec `{kind:"live", url}`.
     * @param {object} handlers - `{onTick(tick, ref), onError?(err, ref, closed),
     *   onOpen?(ref)}`; `closed` is true when the browser gave up for good.
     * @returns {{close: function}} Handle whose `close()` ends the stream; a
     *   no-op handle when the spec has no url or no EventSource is available.
     */
    subscribe: function (ref, sourceSpec, handlers) {
      var noop = { close: function () {} };
      if (!sourceSpec || sourceSpec.kind !== 'live' || typeof sourceSpec.url !== 'string') return noop;
      if (typeof EventSourceImpl !== 'function') return noop;
      handlers = handlers || {};
      var url = /^https?:/i.test(sourceSpec.url) ? sourceSpec.url : baseUrl + sourceSpec.url;
      var es = new EventSourceImpl(url, { withCredentials: true });
      var closed = false;
      function onTick(ev) {
        if (closed) return;
        var tick = parseJson(ev && ev.data);
        if (tick && typeof handlers.onTick === 'function') handlers.onTick(tick, ref);
      }
      if (typeof es.addEventListener === 'function') es.addEventListener('tick', onTick);
      es.onopen = function () {
        if (!closed && typeof handlers.onOpen === 'function') handlers.onOpen(ref);
      };
      es.onerror = function (err) {
        // readyState 2 (CLOSED): the browser gave up (e.g. the stream answered
        // 404/401) and will not reconnect; otherwise it is retrying on its own.
        if (!closed && typeof handlers.onError === 'function') handlers.onError(err, ref, es.readyState === 2);
      };
      return {
        close: function () {
          closed = true;
          try { es.close(); } catch (e) { /* already closed */ }
        }
      };
    }
  };
}

/**
 * The empty-but-valid CanvasXpress data object a live source starts from
 * (before its first tick): the declared variables with no samples yet.
 * @param {string[]} [variables] - Series names the stream will emit.
 * @returns {object} `{ y: { vars, smps: [], data: [[], ...] } }`.
 * @private
 */
function emptyLiveData(variables) {
  var vars = Array.isArray(variables) ? variables.slice() : [];
  return { y: { vars: vars, smps: [], data: vars.map(function () { return []; }) } };
}

/**
 * Resolve a `kind:"join"` source: resolve its `left` and `right` refs (which may
 * themselves be joins), then blend them with {@link joinData}. A join is never
 * cached itself — its inputs are — so it always reflects their current data.
 * @param {DataStore} store - The store resolving the inputs.
 * @param {string} ref - The join's ref name.
 * @param {object} sourceSpec - The join spec `{left, right, on?, how?, axis?,
 *   leftAxis?, rightAxis?, suffix?}`.
 * @param {object} opts - The options passed to `resolve` (see there).
 * @returns {Promise<object>} The joined CanvasXpress data object.
 * @private
 */
function resolveJoin(store, ref, sourceSpec, opts) {
  var sources = opts.sources || {};
  var cycle = derivedCycle(ref, sources);
  if (cycle) return Promise.reject(new Error('join "' + ref + '" depends on itself (' + cycle.join(' -> ') + ')'));
  var resolveInput = opts.resolveInput || function (inputRef) {
    return store.resolve(inputRef, sources[inputRef], opts);
  };

  // Check both refs before resolving either, so a bad spec fetches nothing.
  var sides = [sourceSpec.left, sourceSpec.right];
  for (var i = 0; i < sides.length; i++) {
    if (typeof sides[i] !== 'string' || !Object.prototype.hasOwnProperty.call(sources, sides[i])) {
      return Promise.reject(new Error('join "' + ref + '" input "' + sides[i] + '" not found in spec.data'));
    }
  }

  return Promise.all([resolveInput(sourceSpec.left), resolveInput(sourceSpec.right)]).then(function (inputs) {
    return joinData(inputs[0], inputs[1], {
      on: sourceSpec.on,
      how: sourceSpec.how,
      // Each side defaults to its input source's own row axis.
      leftAxis: sourceSpec.leftAxis || sourceSpec.axis || sourceAxis(sourceSpec.left, sources),
      rightAxis: sourceSpec.rightAxis || sourceSpec.axis || sourceAxis(sourceSpec.right, sources),
      suffix: sourceSpec.suffix,
      leftName: sourceSpec.left,
      rightName: sourceSpec.right
    });
  });
}

/**
 * Resolve a `kind:"function"` source: resolve its inputs, then POST them with
 * the code to a data-function runtime (`runtime`, default the cxd_server
 * `<baseUrl>/api/functions/run`) and return the CanvasXpress data object it
 * sends back. Like a join, the result is recomputed on every resolve (its
 * inputs are cached, not it).
 *
 * Runtime contract: `POST {language, code, inputs: {name: {data, axis}},
 * params, axis}` -> `{data}` (non-2xx carries `{detail}`).
 * @param {DataStore} store - The store resolving the inputs.
 * @param {string} ref - The function's ref name.
 * @param {object} sourceSpec - `{language, code, inputs, args?, runtime?, axis?}`.
 * @param {object} opts - The options passed to `resolve`.
 * @param {object} env - `{fetch, baseUrl, params, busyRetryMs}` from the store.
 * @returns {Promise<object>} The function's result data.
 * @private
 */
function resolveFunction(store, ref, sourceSpec, opts, env) {
  var sources = opts.sources || {};
  var cycle = derivedCycle(ref, sources);
  if (cycle) return Promise.reject(new Error('function "' + ref + '" depends on itself (' + cycle.join(' -> ') + ')'));
  var inputs = sourceSpec.inputs;
  var names = [];
  var refs = [];
  if (Array.isArray(inputs)) {
    inputs.forEach(function (r) { names.push(r); refs.push(r); });
  } else if (inputs && typeof inputs === 'object') {
    Object.keys(inputs).forEach(function (name) { names.push(name); refs.push(inputs[name]); });
  }
  for (var i = 0; i < refs.length; i++) {
    if (typeof refs[i] !== 'string' || !Object.prototype.hasOwnProperty.call(sources, refs[i])) {
      return Promise.reject(new Error('function "' + ref + '" input "' + refs[i] + '" not found in spec.data'));
    }
  }
  if (typeof env.fetch !== 'function') {
    return Promise.reject(new Error('no fetch available for data function "' + ref + '"'));
  }
  var resolveInput = opts.resolveInput || function (inputRef) {
    return store.resolve(inputRef, sources[inputRef], opts);
  };
  return Promise.all(refs.map(function (r) { return resolveInput(r); })).then(function (datas) {
    var payload = { language: sourceSpec.language, code: sourceSpec.code, inputs: {}, params: {}, axis: sourceSpec.axis || 'smps' };
    names.forEach(function (name, k) {
      payload.inputs[name] = { data: datas[k], axis: sourceAxis(refs[k], sources) };
    });
    payload.params = resolveTemplate(sourceSpec.args, env.params);
    // A source's own `runtime` wins (called directly); otherwise the main app
    // endpoint, which authorizes and forwards to the server-wide runtime. The
    // env.functionsRuntime fallback is kept for non-cxd_server hosts; cxd_server
    // no longer sets it (it forwards server-side instead).
    var runtimeUrl = sourceSpec.runtime || env.functionsRuntime || '';
    var url = runtimeUrl || (env.baseUrl + '/api/functions/run');
    // Call fetch unbound: the native window.fetch throws "Illegal invocation"
    // when invoked as a method of another object.
    var doFetch = env.fetch;
    var body = JSON.stringify(payload);
    // The runtime caps concurrent runs and answers 429 when full (a dashboard
    // with more functions than slots): wait and retry rather than fail.
    function attempt(retry) {
      return doFetch(url, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: body
      }).then(function (res) {
        if (res.status === 429 && retry < FUNCTION_BUSY_RETRIES) {
          var wait = Math.min(2000, (env.busyRetryMs || 0) * Math.pow(2, retry));
          return new Promise(function (done) { setTimeout(done, wait); }).then(function () {
            return attempt(retry + 1);
          });
        }
        return res.text().then(function (text) {
          var parsed = parseJson(text);
          if (!res.ok) {
            throw new DataError(functionErrorMessage(res.status, parsed, !!runtimeUrl), res.status);
          }
          if (!parsed || !parsed.data) throw new DataError('data function "' + ref + '" returned no data', res.status);
          return parsed.data;
        });
      });
    }
    return attempt(0);
  });
}

/** Retries of a data function the runtime refused as busy (429) before failing. */
var FUNCTION_BUSY_RETRIES = 6;

/**
 * A readable message for a failed data-function call. The default runtime
 * missing (a static host: 404 / 405 / 501) or an anonymous viewer (401) get an
 * explanation instead of a bare HTTP status; otherwise the runtime's `detail`.
 * @param {number} status - HTTP status.
 * @param {(object|null)} body - Parsed response body.
 * @param {boolean} customRuntime - Whether the source names its own runtime URL.
 * @returns {string} The message.
 * @private
 */
function functionErrorMessage(status, body, customRuntime) {
  if (!customRuntime && (status === 404 || status === 405 || status === 501)) {
    return 'Data functions are not available here: serve this dashboard from a ' +
      'canvasxpress-dashboards server with data functions enabled (CXD_FUNCTIONS)';
  }
  if (status === 401) return 'Sign in to run data functions';
  return body && body.detail ? body.detail : ('HTTP ' + status);
}

/**
 * Resolve a `{name: literal | "$param"}` template against parameter values
 * (an unset `$param` resolves to null — a data function sees it as missing).
 * @param {object} [template] - The template.
 * @param {object} [params] - Current parameter values.
 * @returns {object} Concrete values.
 * @private
 */
function resolveTemplate(template, params) {
  var out = {};
  params = params || {};
  for (var name in (template || {})) {
    if (!Object.prototype.hasOwnProperty.call(template, name)) continue;
    var token = template[name];
    out[name] = typeof token === 'string' && token.charAt(0) === '$'
      ? (params[token.slice(1)] == null ? null : params[token.slice(1)])
      : token;
  }
  return out;
}

/**
 * An error carrying the connector HTTP status alongside the message.
 */
export class DataError extends Error {
  /**
   * @param {string} message - Human-readable message (connectors `detail`).
   * @param {number} [status] - HTTP status code.
   */
  constructor(message, status) {
    super(message);
    this.name = 'DataError';
    this.status = status;
  }
}

/**
 * Determine whether a resolved CanvasXpress data object has no rows.
 * @param {object} data - A CanvasXpress data object.
 * @returns {boolean} True when there is nothing to plot.
 */
export function isEmptyData(data) {
  if (!data || typeof data !== 'object') return true;
  // Tabular 2D array (header row + data rows): empty without at least one data row.
  if (Array.isArray(data)) return data.length < 2;
  var y = data.y;
  if (!y) {
    // Non-{y} shapes (e.g. network/genome) — treat as non-empty; let CX decide.
    return false;
  }
  var hasSamples = Array.isArray(y.smps) && y.smps.length > 0;
  var hasVars = Array.isArray(y.vars) && y.vars.length > 0;
  var hasData = Array.isArray(y.data) && y.data.length > 0;
  return !(hasSamples && hasVars && hasData);
}

/**
 * Parse JSON, tolerating an empty/non-JSON body (returns null).
 * @param {string} text - Response body text.
 * @returns {(object|null)} Parsed value or null.
 * @private
 */
function parseJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (e) {
    return null;
  }
}

/**
 * Clear the process-wide shared cache (test/maintenance hook).
 * @returns {void}
 */
export function clearSharedCache() {
  sharedCache.clear();
}

/**
 * The pushdown query a connector source sends as `_q`: its `pushdown` block
 * with `$name` tokens in filter values replaced by the current params. A filter
 * whose param is unset is dropped (like an unset `query` param, it widens back
 * to everything); a scalar param on an `in`/`not_in` filter becomes a
 * one-value list. `extraWhere` filters (e.g. from a Filters panel) are
 * appended. Returns canonical JSON (fixed key order), so equal queries share a
 * cache entry.
 *
 * A `pivot` is never part of this query: it reshapes the aggregate afterwards
 * (`pivotPushdown`), the same way for a database and a browser source. With a
 * pivot, `orderBy` and `limit` are held back too, because they apply to the
 * pivoted rows, not to the groups.
 * @param {object} pushdown - `{columns?, groupBy?, measures?, where?, orderBy?, limit?, pivot?}`.
 * @param {object} [params] - Current param values.
 * @param {object[]} [extraWhere] - More `{column, op, value}` filters.
 * @returns {string} The JSON query.
 * @public
 */
export function pushdownQuery(pushdown, params, extraWhere) {
  params = params || {};
  var where = [];
  (pushdown.where || []).concat(extraWhere || []).forEach(function (clause) {
    if (!clause || typeof clause.column !== 'string') return;
    var op = clause.op || '=';
    var value = clause.value;
    if (typeof value === 'string' && value.charAt(0) === '$') {
      value = params[value.slice(1)];
      if (value == null) return;               // unset param: no filter
    }
    if ((op === 'in' || op === 'not_in') && !Array.isArray(value)) value = [value];
    var out = { column: clause.column, op: op };
    if (op !== 'is_null' && op !== 'not_null') out.value = value;
    where.push(out);
  });
  var q = {};
  ['columns', 'groupBy', 'measures'].forEach(function (k) {
    if (Array.isArray(pushdown[k]) && pushdown[k].length) q[k] = pushdown[k];
  });
  if (where.length) q.where = where;
  if (!pushdown.pivot) {
    if (Array.isArray(pushdown.orderBy) && pushdown.orderBy.length) q.orderBy = pushdown.orderBy;
    if (typeof pushdown.limit === 'number') q.limit = pushdown.limit;
  }
  return JSON.stringify(q);
}
