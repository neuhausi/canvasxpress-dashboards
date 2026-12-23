/**
 * No-code dashboard builder (Phase 4). The builder handles the things that are
 * the *dashboard's* concern — layout (drag to move, corner to resize), adding /
 * deleting panels, assigning a data source, and Save — and delegates all *graph*
 * editing to CanvasXpress's own **customizer**: each
 * panel renders live, and a ⚙ icon on its title bar opens the native customizer
 * (`instance.showCustomizer`). Edits are read back with `instance.getConfig()`
 * and persisted into `panel.config`, so the builder stays a pure spec editor.
 *
 * Vanilla + zero-dependency: no framework, no drag-grid library.
 *
 * @module builder
 */

import { injectStyles } from './styles.js';
import { renderDashboard, resizeInstance, sanitizeHtml, annotationNames, annotationValues, sourceLineage, showCodeDialog, makeDialogDraggable } from './renderDashboard.js';
import { sqlParamNames, WIZARD_CHART_TYPES, chartFieldsFor, chartColumns, buildChartConfig,
  WIZARD_SCIENCE_TYPES, scientificFieldsFor, buildScientificConfig, suggestPanelType } from './wizard.js';
import { sourceUsesParam } from './spec.js';
import { validateSpec } from './validateSpec.js';
import { migrateSpec, DASHBOARD_SCHEMA_VERSION } from './spec.js';
import { gridTemplate, cellArea } from './gridLayout.js';
import { addPanel, removePanel, movePanel, resizePanel, resolveCollisions, resolveDrop, updatePanel, setDataSource, setParam, setSourceQuery, blankSpec, DEFAULT_COLS,
  addRelationship, removeRelationship, setMarkingMode, buildJoinSource, describeLink, MARKING_MODES,
  setCalculatedField, removeCalculatedField, describeCalculatedField, setSourcePushdown, addQueryControl }
  from './builderModel.js';
import { createDataStore } from './dataStore.js';
import { buildTransformControl, buildFdrSliderControl } from './analysisControls.js';
import { buildPanelStatInference } from './statInference.js';
import { tableFields, tableColumn, sourceAxis, JOIN_TYPES } from './join.js';
import { runPushdown, PUSHDOWN_FUNCTIONS } from './pushdown.js';

// MS-Word-style colour-control icons (the coloured bar is rendered separately).
var FONT_COLOR_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">' +
  '<path fill="currentColor" d="M11 3L5.5 17h2.25l1.12-3h6.25l1.12 3h2.25L13 3h-2zm-1.38 9L12 5.67 14.38 12H9.62z"/></svg>';
var HIGHLIGHT_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">' +
  '<path fill="currentColor" d="M17.75 7L14 3.25l-10 10V17h3.75l10-10zm2.96-2.96c.39-.39.39-1.02 0-1.41L18.37.29a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>';
var CHEVRON_UP = '<svg viewBox="0 0 24 24" width="11" height="11" aria-hidden="true">' +
  '<path d="M6 15l6-6 6 6" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
var CHEVRON_DOWN = '<svg viewBox="0 0 24 24" width="11" height="11" aria-hidden="true">' +
  '<path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

/**
 * Parse CSV text into a CanvasXpress data object, mirroring the server reshape
 * (and `canvasxpress-connectors`): the first column becomes sample ids
 * (`y.smps`); a column whose non-blank cells are all numeric becomes a variable
 * (`y.vars` + `y.data`), with any missing cells emitted as `null` (CanvasXpress
 * renders those as gaps); every other column becomes a string annotation (`x`).
 *
 * @param {string} text - Raw CSV text (comma-separated; quotes supported).
 * @returns {object} A CanvasXpress data object `{ y: { vars, smps, data }, x? }`.
 * @throws {Error} If the CSV has no header or no data rows.
 */
export function csvToCx(text) {
  var rows = parseCsv(text);
  if (!rows.length) throw new Error('CSV is empty');
  var header = rows[0];
  var bodyRows = rows.slice(1).filter(function (r) { return r.some(function (c) { return c !== ''; }); });
  if (!bodyRows.length) throw new Error('CSV has no data rows');

  var ncols = header.length;
  // A column is a numeric measure when every non-blank cell is numeric and at
  // least one is; blanks are missing values (emitted as null below). A single
  // non-blank non-numeric value makes it a string annotation instead.
  var numeric = [];
  for (var c = 0; c < ncols; c++) {
    numeric[c] = isMeasureColumn(bodyRows, c);
  }

  var smps = bodyRows.map(function (r) { return String(r[0]); });
  var vars = [];
  var data = [];
  var x = {};
  for (var col = 1; col < ncols; col++) {
    if (numeric[col]) {
      vars.push(header[col]);
      data.push(bodyRows.map(function (r) {
        return isBlank(r[col]) ? null : parseFloat(r[col]);
      }));
    } else {
      x[header[col]] = bodyRows.map(function (r) { return r[col]; });
    }
  }
  var out = { y: { vars: vars, smps: smps, data: data } };
  if (Object.keys(x).length) out.x = x;
  return out;
}

/**
 * Whether a body column is a numeric measure: every non-blank cell numeric and
 * at least one numeric value present.
 * @param {Array<Array<string>>} bodyRows - Parsed CSV data rows.
 * @param {number} col - Column index.
 * @returns {boolean} True if the column should be a numeric variable.
 */
function isMeasureColumn(bodyRows, col) {
  var sawNumber = false;
  for (var i = 0; i < bodyRows.length; i++) {
    var cell = bodyRows[i][col];
    if (isBlank(cell)) continue;
    if (isNumericText(cell)) { sawNumber = true; } else { return false; }
  }
  return sawNumber;
}

/**
 * Build a dashboard data-source object from raw dialog input.
 * @param {('json'|'csv'|'connector')} kind - Input mode.
 * @param {string} text - JSON/CSV text, or a URL for connector.
 * @returns {object} A data source spec (`{kind:'inline', value}` or `{kind:'connector', url}`).
 * @throws {Error} If the input can't be parsed / is empty.
 */
export function buildDataSource(kind, text) {
  if (kind === 'connector') {
    var url = (text || '').trim();
    if (!url) throw new Error('Connector URL is required');
    return { kind: 'connector', url: url };
  }
  if (kind === 'csv') return { kind: 'inline', value: csvToCx(text) };
  var value;
  try { value = JSON.parse(text); } catch (e) { throw new Error('Invalid JSON: ' + e.message); }
  return { kind: 'inline', value: value };
}

/**
 * Minimal CSV parser supporting quoted fields and escaped quotes.
 * @param {string} text - CSV text.
 * @returns {string[][]} Rows of string cells.
 * @private
 */
function parseCsv(text) {
  var rows = [];
  var row = [];
  var field = '';
  var inQuotes = false;
  var src = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  for (var i = 0; i < src.length; i++) {
    var ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else { field += ch; }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field); field = '';
    } else if (ch === '\n') {
      row.push(field); rows.push(row); row = []; field = '';
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter(function (r) { return r.length > 1 || (r.length === 1 && r[0] !== ''); });
}

/**
 * Whether a CSV cell holds a finite number.
 * @param {string} value - Cell text.
 * @returns {boolean} True when numeric.
 * @private
 */
function isNumericText(value) {
  if (value == null) return false;
  var trimmed = String(value).trim();
  if (trimmed === '') return false;
  return !isNaN(Number(trimmed)) && isFinite(Number(trimmed));
}

/**
 * Whether a cell is a missing value (null/undefined or empty/whitespace text).
 * @param {*} value - Cell value.
 * @returns {boolean} True when the cell is blank.
 */
function isBlank(value) {
  return value == null || String(value).trim() === '';
}

/**
 * Convert a pointer position to a grid cell coordinate.
 * @param {number} clientX - Pointer X (viewport).
 * @param {number} clientY - Pointer Y (viewport).
 * @param {{left:number, top:number, width:number}} gridRect - Grid bounding box.
 * @param {number} cols - Column count.
 * @param {number} rowHeight - Row height in px.
 * @param {number} gap - Grid gap in px.
 * @returns {{x:number, y:number}} Zero-based column/row.
 */
export function pointerToCell(clientX, clientY, gridRect, cols, rowHeight, gap) {
  var colWidth = (gridRect.width + gap) / cols;
  var x = Math.floor((clientX - gridRect.left) / Math.max(1, colWidth));
  var y = Math.floor((clientY - gridRect.top) / Math.max(1, rowHeight + gap));
  return { x: clampCol(x, cols), y: Math.max(0, y) };
}

/**
 * Create a builder bound to a container.
 * @param {(HTMLElement|string)} target - Container element or id.
 * @param {object} [options] - Builder options.
 * @param {object} [options.spec] - Initial spec (a blank one is created if omitted).
 * @param {object} [options.client] - A dashboards persistence client (for Save/Share).
 * @param {string} [options.owner] - Save to this owner's dashboard (one shared
 *   with the user for editing) instead of the user's own; the id is kept.
 * @param {string} [options.baseUrl] - cxd_server origin used to resolve
 *   `kind:"dataset"` panel sources (defaults to same-origin `/api/datasets`).
 * @param {*} [options.CanvasXpress] - CanvasXpress constructor; defaults to global.
 * @param {function} [options.onChange] - Called with the new spec after every edit.
 * @returns {BuilderHandle} A handle to drive/read the builder.
 */
export function createBuilder(target, options) {
  options = options || {};
  var container = typeof target === 'string' ? document.getElementById(target) : target;
  if (!container) throw new Error('Builder target element not found.');
  injectStyles(container.ownerDocument || document);

  // Specs enter in the current format (older ones are migrated; a newer
  // MAJOR throws) and leave stamped with it (see getSpec).
  var spec = options.spec ? migrateSpec(options.spec).spec : blankSpec('dashboard-1', 'New Dashboard');
  // options.owner applies to the dashboard that was opened, not to one that
  // replaces it (chat, import) — those save as the user's own.
  var ownerSpecId = spec.id;
  var client = options.client || null;
  // Whether the toolbar shows the "+ Data" (add data source) button. Apps that
  // manage datasets elsewhere (e.g. a dedicated Data page) can hide it and bind
  // panels via the per-panel Data dropdown instead.
  var showAddData = options.showAddData !== false;
  // When true, the per-panel Data dropdown offers only datasets the spec
  // already declares as sources (spec.data), instead of every stored dataset —
  // lets a host UI (e.g. a dataset checklist) own which datasets are in play.
  var limitDatasetsToSpec = !!options.limitDatasetsToSpec;
  var addPanelBtn = null;   // disabled while no data source is declared (see updateAddPanelState)
  var addControlBtn = null; // disabled until the dashboard has data AND a graph panel
  var addFunctionBtn = null; // shown when the server runs data functions; needs a source to read
  var functionStatusPromise = null;   // memoized GET /api/functions/status (see functionStatus)
  var canAuthorFunctions = false;     // may this user write / edit data functions?
  var addFiltersBtn = null; // same rule as addControlBtn
  var linksBtn = null;      // disabled until there are two data sources to link
  var storyboardBtn = null; // the guided tour editor (spec.storyboard)
  var insightsBtn = null;   // the findings-above-the-dashboard editor (spec.insights)
  var fieldsBtn = null;     // disabled until there is a (non-live) data source
  var shapeBtn = null;      // same rule as fieldsBtn
  var addTransformBtn = null;     // disabled until a graph panel (one bound to data) exists to transform
  var addSignificanceBtn = null;  // disabled until a Boxplot / Violin / Bar panel exists to bracket
  var addFdrBtn = null;           // same rule as addSignificanceBtn (it re-filters bracketed panels)
  var addCodeBtn = null;          // disabled when this server cannot convert pasted code
  var codeAvailable = null;       // null = not known yet (item stays enabled), then true / false
  var undoBtn = null;       // disabled while the undo stack is empty
  var redoBtn = null;       // disabled while the redo stack is empty
  // Undo/redo state (see pushHistory/undo/redo below). Declared before
  // buildToolbar() runs, which reads the stacks for the button states.
  var undoStack = [];
  var redoStack = [];
  var HISTORY_LIMIT = 100;
  var HISTORY_COALESCE_MS = 1000;
  var lastHistoryAt = 0;
  var restoringHistory = false;
  var baseUrl = options.baseUrl || '';   // cxd_server origin for kind:"dataset" sources
  var CX = options.CanvasXpress || (typeof globalThis !== 'undefined' ? globalThis.CanvasXpress : undefined);
  var selectedId = null;
  var liveHandle = null;    // the current renderDashboard handle (live instances)
  var lastRender = Promise.resolve();
  var gridEl = null;        // the live grid element (stable during a drag)
  var cellEls = {};         // panelId -> panel cell element
  var instByPanel = {};     // panelId -> CanvasXpress instance
  var baselineConfigs = {}; // panelId -> {configKey: JSON} snapshot at render (diff-based save capture)
  var pendingBaselines = []; // baseline snapshots waiting for getConfig() to attach
  var availableDatasets = []; // stored datasets (client.listDatasets) for quick-bind
  var chromeObservers = [];   // ResizeObservers that keep each panel's edit-chrome centred on its title bar
  // Drag payloads a host's data list sets to let a stored dataset or a database
  // (connector) source be dropped on the canvas to spawn a panel (see
  // setupDatasetDrop / createPanelFromDataset / createPanelFromConnector).
  var DATASET_DND_MIME = 'application/x-cxd-dataset';
  var CONNECTOR_DND_MIME = 'application/x-cxd-connector';
  var availableConnectors = []; // connector sources ({name, url}) from options.listConnectorSources
  var ownStore = null;          // the dialogs' data store before the first render (pickStore)
  var stageFitTimer = null;     // debounces onStageResize

  /**
   * Whether two connector URLs name the same source. The host lists sources
   * under its API base ("/dashboards/connectors/..."), while a stored spec may
   * keep the root-relative form ("/connectors/...") the renderer resolves
   * against that same base — so compare both with the base applied.
   * @param {string} a - One URL.
   * @param {string} b - The other.
   * @returns {boolean} True when both resolve to the same URL.
   * @private
   */
  function sameConnectorUrl(a, b) {
    function resolve(u) {
      if (!baseUrl || baseUrl.charAt(0) !== '/' || typeof u !== 'string' || u.charAt(0) !== '/' || u.charAt(1) === '/') return u;
      return u.indexOf(baseUrl + '/') === 0 ? u : baseUrl + u;
    }
    return resolve(a) === resolve(b);
  }
  var availableLiveSources = []; // live streams ({name, title, url, variables}) from options.listLiveSources
  var liveRefs = {};        // data-source names the current liveHandle was built with
  var savedTextRange = null; // last selection inside a text editor (for format buttons)

  /** The CanvasXpress web-safe font families (default: Arial). */
  var CX_FONTS = ['American Typewriter', 'Andale Mono', 'Arial', 'Bradley Hand',
    'Comic Sans MS', 'Courier', 'Monaco', 'Optima', 'Times New Roman', 'Trebuchet MS'];

  container.innerHTML = '';
  var root = el('div', 'cxb');
  container.appendChild(root);

  // The toolbar host is either an app-shell element passed in (so a view's
  // actions land in the app's toolbar) or one we create above the stage.
  var externalToolbar = options.toolbar
    ? (typeof options.toolbar === 'string' ? document.getElementById(options.toolbar) : options.toolbar)
    : null;
  var toolbarHost = externalToolbar || el('div');
  if (!externalToolbar) root.appendChild(toolbarHost);

  var titleInput = el('input');
  titleInput.type = 'text';
  titleInput.className = 'cxb-title-input';
  titleInput.value = spec.title || spec.id;
  titleInput.setAttribute('aria-label', 'Dashboard title');
  on(titleInput, 'input', function () { commit(updateTitle(spec, titleInput.value), false); });

  // The selected-panel properties render into this toolbar group (they used to
  // live in a left panel; per the app-shell model, a view's actions sit in the
  // toolbar). Graph styling stays in the per-panel ⚙ customizer.
  var propsGroup = el('div', 'cxb-tgroup cxb-props');

  /**
   * Fill the toolbar host with the builder's action groups. The builder owns the
   * *authoring* actions (add panel/data, panel properties, save); dashboard-level
   * actions (share/export/import) are left to the host app.
   * @returns {void}
   */
  function buildToolbar() {
    toolbarHost.innerHTML = '';
    toolbarHost.classList.add('cxb-topbar');
    // Row 1: "create" actions (dashboard title + add panel/text/control/data)
    // and Save, always on one line.
    var row1 = el('div', 'cxb-trow');
    // Toolbar buttons fall into three kinds, each flagged with a left-edge accent
    // colour (see .cxb-bt-add / -interact / -data in styles.js): "add content"
    // (green), "add interaction" (blue) and "data tools" (amber). Meta controls
    // (title, edit-JSON, undo/redo), + Data and the primary Save stay neutral.
    addPanelBtn = iconButton('panel', 'Panel', function () { doAddPanel(); }, 'cxb-bt-add');
    addControlBtn = iconButton('control', 'Control', function () { doAddControl(); }, 'cxb-bt-interact');
    addFiltersBtn = iconButton('filters', 'Filters', function () { doAddFilters(); }, 'cxb-bt-interact');
    var editJsonBtn = button('✎', function () { doEditJson(); });
    editJsonBtn.setAttribute('title', 'Edit dashboard JSON');
    editJsonBtn.setAttribute('aria-label', 'Edit dashboard JSON');
    undoBtn = iconOnlyButton('undo', function () { undo(); });
    undoBtn.setAttribute('title', 'Undo (Ctrl+Z)');
    undoBtn.setAttribute('aria-label', 'Undo');
    redoBtn = iconOnlyButton('redo', function () { redo(); });
    redoBtn.setAttribute('title', 'Redo (Ctrl+Shift+Z)');
    redoBtn.setAttribute('aria-label', 'Redo');
    updateHistoryButtons();
    // "+ Function" appears only once the server says it runs data functions
    // for this user (the check is async; hidden until then).
    addFunctionBtn = iconButton('braces', 'Function', function () { doAddFunction(); }, 'cxb-bt-data');
    addFunctionBtn.setAttribute('title', 'Add a panel computed by an R / Python data function');
    addFunctionBtn.style.display = 'none';
    functionStatus().then(function (status) {
      if (status.languages.length) addFunctionBtn.style.display = '';
      updateAddPanelState();
    });
    // "Links": how a selection in one panel marks the related rows of panels
    // built on other sources (spec.relationships + spec.markingMode).
    linksBtn = iconButton('links', 'Links', function () { doEditLinks(); }, 'cxb-bt-data');
    // "Storyboard": a guided tour of saved views, each step a snapshot of the live filters and
    // parameters plus a line of narration (spec.storyboard).
    storyboardBtn = iconButton('storyboard', 'Storyboard', function () { doEditStoryboard(); }, 'cxb-bt-data');
    // "Insights": switch on the findings strip and set the limits to watch (spec.insights), no JSON.
    insightsBtn = iconButton('insights', 'Insights', function () { doEditInsights(); }, 'cxb-bt-data');
    // "ƒx Fields": calculated fields computed once on a source, so every panel,
    // filter, join and link on it can use them (data.<ref>.calculatedFields).
    fieldsBtn = iconButton('fields', 'Fields', function () { doEditFields(); }, 'cxb-bt-data');
    // "Shape data": filter, keep columns or summarize, sort and limit a
    // source's rows (its `pushdown` query; in its database when it has one).
    shapeBtn = iconButton('table', 'Shape data', function () { doShapeData(); }, 'cxb-bt-data');
    // Analysis controls (not display filters): a transform toggle that re-expresses
    // a panel's data (log/z-score/normalize), and an FDR threshold slider that
    // recorrects and re-filters every significance panel at once.
    addTransformBtn = iconButton('transform', 'Transform', function () { doAddTransform(); }, 'cxb-bt-data');
    addTransformBtn.setAttribute('title', 'Add a transform control (log / z-score / normalize) for a panel');
    addFdrBtn = iconButton('percent', 'FDR slider', function () { doAddFdr(); }, 'cxb-bt-interact');
    addFdrBtn.setAttribute('title', 'Add an FDR threshold slider that re-filters every significance panel');
    // Significance brackets: author pairwise comparisons (group A vs B + p-value) and a
    // correction method on a graph panel; writes its statInference config.
    addSignificanceBtn = iconButton('significance', 'Significance', function () { doAddSignificance(); }, 'cxb-bt-interact');
    addSignificanceBtn.setAttribute('title', 'Add significance brackets (pairwise comparisons + correction) to a graph panel');
    // Three drop-downs, one per accent colour: add content / add interaction /
    // data tools. The buttons are the same elements updateAddPanelState() enables,
    // disables and retitles; the menus only host them.
    var addMenu = toolbarMenu('+ Add', 'cxb-bt-add', [addPanelBtn,
      iconButton('text', 'Text', function () { doAddText(); }, 'cxb-bt-add'),
      iconButton('image', 'Image', function () { doAddImage(); }, 'cxb-bt-add'),
      (addCodeBtn = iconButton('code', 'Code', function () { doAddCodePanel(); }, 'cxb-bt-add'))], updateAddPanelState);
    // Whether this server can convert pasted code decides the Code item's state; the
    // check is async, so the item stays enabled until it answers (see updateAddPanelState).
    codeSources().then(function (found) {
      codeAvailable = found.available.length > 0;
      updateAddPanelState();
    });
    var interactMenu = toolbarMenu('Interact', 'cxb-bt-interact',
      [addControlBtn, addFiltersBtn, addFdrBtn, addSignificanceBtn], updateAddPanelState);
    // Data: prepare the data first (calculated fields, shaping, a transform), then
    // relate and compute across sources.
    var dataItems = [fieldsBtn, shapeBtn, addTransformBtn, linksBtn, insightsBtn, storyboardBtn, addFunctionBtn];
    if (showAddData) dataItems.push(iconButton('database', 'Data source', function () { doAddDataSource(); }, 'cxb-bt-data'));
    var dataMenu = toolbarMenu('Data', 'cxb-bt-data', dataItems, updateAddPanelState);
    // Left: identity + history. Middle: the three menus. Right: utilities + Save
    // (the only filled button).
    append(row1, [titleInput, undoBtn, redoBtn, addMenu, interactMenu, dataMenu,
      el('span', 'cxb-spacer'), editJsonBtn, button('Save', function () { doSave(); }, 'cxb-btn-primary')]);
    // Row 2: a contextual strip for the selected element's configuration. It is
    // ALWAYS present (min-height reserved in CSS), so selecting or adding an
    // element never changes the toolbar height — the stage doesn't jump. With
    // nothing selected it shows a one-line hint instead of sitting empty.
    append(toolbarHost, [row1, propsGroup]);
  }
  buildToolbar();
  updateAddPanelState();

  // The stage comes FIRST so the dashboard starts at the same offset as the
  // viewer pages; the status message line sits below it.
  var stage = el('div', 'cxb-stage');
  root.appendChild(stage);

  // Data-flow card: floats over the stage's top-right (outside the stage, which
  // is rebuilt on every render; floating so selection never shifts the layout).
  var flowEl = el('div', 'cxb-flow cX-UI-Controls');
  flowEl.style.display = 'none';
  root.appendChild(flowEl);
  var flowDismissedFor = null;   // the selection whose card the user closed

  var msg = el('div', 'cxb-msg');
  root.appendChild(msg);
  // Clicking empty space (not a panel) stops the edit state — deselects the
  // current panel and clears its properties from the toolbar.
  on(stage, 'click', function (ev) {
    if (ev.target && ev.target.closest && !ev.target.closest('.cxb-cell')) deselect();
  });
  // Drag a dataset from the host's data list onto the canvas to create a new
  // panel bound to it, chart type auto-picked from the data shape. Wired to the
  // whole builder root, not just the stage: an EMPTY dashboard's stage is only
  // as tall as its hint, so the large drop area the user aims at is the root.
  setupDatasetDrop(root);
  // Track the selection inside text editors so the format toolbar (which blurs
  // the editor when clicked) can restore it before applying a command.
  if (typeof document !== 'undefined' && document.addEventListener && typeof window !== 'undefined') {
    // Undo / redo keyboard shortcuts. Text fields keep the browser's native
    // text undo: the shortcut is ignored while an input, textarea, select or
    // contenteditable has focus. Ctrl/Cmd+Z undoes; +Shift (or Ctrl+Y) redoes.
    document.addEventListener('keydown', function (ev) {
      if (!root.isConnected) return;
      if (!(ev.ctrlKey || ev.metaKey) || ev.altKey) return;
      var key = (ev.key || '').toLowerCase();
      if (key !== 'z' && key !== 'y') return;
      var target = ev.target;
      if (target && (/^(input|textarea|select)$/i.test(target.tagName || '') ||
          (target.closest && target.closest('[contenteditable], .cxb-editable')))) return;
      ev.preventDefault();
      if (key === 'y' || ev.shiftKey) redo();
      else undo();
    });
    document.addEventListener('selectionchange', function () {
      var sel = window.getSelection && window.getSelection();
      if (!sel || !sel.rangeCount) return;
      var node = sel.anchorNode;
      var elm = node && (node.nodeType === 1 ? node : node.parentNode);
      if (elm && elm.closest && elm.closest('.cxb-editable')) savedTextRange = sel.getRangeAt(0);
    });
  }

  rebuild();
  loadDatasets();
  if (typeof window !== 'undefined') window.addEventListener('resize', onStageResize);

  // ---------------------------------------------------------------- actions
  /**
   * Fetch the stored datasets (once) so the panel Data dropdown can offer them
   * for one-click binding. Refreshes the props panel if one is open. No-op when
   * the client can't list datasets (front-end-only / not signed in).
   * @returns {void}
   */
  function loadDatasets() {
    if (typeof options.listConnectorSources === 'function') {
      // Host-provided database/connector sources ({name, url}) — offered in
      // the Data dropdown alongside stored datasets.
      Promise.resolve(options.listConnectorSources()).then(function (list) {
        availableConnectors = list || [];
        updateAddPanelState();
        if (selectedId) renderProps();
      }, function () { /* leave availableConnectors as-is on failure */ });
    }
    if (typeof options.listLiveSources === 'function') {
      // Host-provided live (streaming) sources — offered in the Data dropdown;
      // picking one binds the panel to a kind:"live" source.
      Promise.resolve(options.listLiveSources()).then(function (list) {
        availableLiveSources = list || [];
        if (selectedId) renderProps();
      }, function () { /* leave availableLiveSources as-is on failure */ });
    }
    if (!client || typeof client.listDatasets !== 'function') return;
    client.listDatasets().then(function (list) {
      availableDatasets = list || [];
      if (selectedId) renderProps();
    }, function () { /* leave availableDatasets as-is on failure */ });
  }

  /**
   * "+ Panel": pick a source (the dashboard's, or one of the user's database
   * sources, which is then added), a chart type and its fields, with a live
   * preview; the panel is added full width and selected.
   * @param {object} [prefill] - Initial dialog choices (see `openPanelDialog` on the handle).
   * @returns {Promise<?{id: string, dataRef: string}>} The new panel, or null when cancelled.
   */
  function doAddPanel(prefill) {
    var doc = container.ownerDocument || document;
    return openPanelDialog(doc, { sources: controlSources(), dataOf: pickData, CanvasXpress: CX, prefill: prefill })
      .then(function (result) {
        if (!result) return null;
        var added = ensurePickSource(result.pick);
        var newSource = added.spec !== spec;
        var id = uniquePanelId(added.spec);
        var cfg = Object.assign({}, result.config, { title: false });
        commit(addPanel(added.spec, { id: id, title: result.title || added.ref, dataRef: added.ref, w: 12, h: 12, config: cfg }), false);
        selectedId = id;
        if (newSource || !(liveHandle && liveHandle.addPanel && gridEl)) {
          syncLiveConfigs();
          rebuild();
        } else {
          lastRender = liveHandle.addPanel(itemFor(id), spec.panels[id], spec.layout.items).then(function () { renderProps(); });
        }
        return { id: id, dataRef: added.ref };
      });
  }


  /**
   * Add a Bar panel bound to a source and select it.
   * @param {string} [dataRef] - The source the panel reads.
   * @param {boolean} [newSource] - The source was just added: the live
   *   dashboard does not know it yet, so rebuild instead of adding in place.
   * @returns {void}
   * @private
   */
  function addPanelBound(dataRef, newSource) {
    var id = uniquePanelId(spec);
    commit(addPanel(spec, { id: id, title: newSource ? dataRef : 'Panel ' + id.replace(/\D/g, ''), dataRef: dataRef, w: 6, h: 12,
      config: { graphType: 'Bar', graphOrientation: 'vertical', title: false } }), false);
    selectedId = id;
    // Add incrementally so existing panels (and their live customizer state) are
    // never destroyed — a full re-render would reset them.
    if (newSource) {
      syncLiveConfigs();
      rebuild();
    } else if (liveHandle && liveHandle.addPanel && gridEl) {
      lastRender = liveHandle.addPanel(itemFor(id), spec.panels[id], spec.layout.items).then(function () { renderProps(); });
    } else {
      rebuild();
    }
  }

  /**
   * Add a text element and select it. Text elements carry free-form text instead
   * of a graph (edited in the panel properties).
   * @returns {void}
   */
  function doAddText() {
    var id = uniquePanelId(spec);
    commit(addPanel(spec, { id: id, type: 'text', text: 'Click to edit text…', w: 4, h: 1 }), false);
    selectedId = id;
    if (liveHandle && liveHandle.addPanel && gridEl) {
      lastRender = liveHandle.addPanel(itemFor(id), spec.panels[id], spec.layout.items).then(function () { renderProps(); });
    } else {
      rebuild();
    }
  }

  /**
   * Add an image element and select it. It starts empty (a placeholder) — the
   * URL / uploaded file, fit and alt text are set from the panel properties.
   * @returns {void}
   */
  function doAddImage() {
    var id = uniquePanelId(spec);
    commit(addPanel(spec, { id: id, type: 'image', src: '', fit: 'contain', w: 4, h: 6 }), false);
    selectedId = id;
    if (liveHandle && liveHandle.addPanel && gridEl) {
      lastRender = liveHandle.addPanel(itemFor(id), spec.panels[id], spec.layout.items).then(function () { renderProps(); });
    } else {
      rebuild();
    }
  }

  // Starter snippets for each "chart from code" source. Each must assign its
  // chart to `g`.
  var CODE_SNIPPETS = {
    ggplot: 'library(ggplot2)\n' +
      'g <- ggplot(mtcars, aes(x = wt, y = mpg, color = factor(cyl))) +\n' +
      '  geom_point(size = 2) +\n' +
      '  labs(x = "Weight (1000 lbs)", y = "MPG", color = "Cylinders")\n',
    'cx-r': 'library(canvasXpress)\n' +
      'y <- matrix(c(10, 20, 30, 40, 50, 60), nrow = 2, byrow = TRUE,\n' +
      '            dimnames = list(c("A", "B"), c("c1", "c2", "c3")))\n' +
      'g <- canvasXpress(data = y, graphType = "Bar")\n',
    'cx-python': 'from canvasxpress.canvas import CanvasXpress\n' +
      'from canvasxpress.data.keypair import CXDictData\n' +
      'g = CanvasXpress(\n' +
      "    data=CXDictData({'y': {'vars': ['A', 'B'], 'smps': ['c1', 'c2', 'c3'],\n" +
      "                           'data': [[10, 20, 30], [40, 50, 60]]}}),\n" +
      "    config={'graphType': 'Bar'})\n"
  };

  // The three code → panel sources, each describing its label, conversion
  // endpoint, resulting panel type, and language. `cx-*` go through
  // /api/cx/convert; `ggplot` through /api/ggplot/convert.
  var CODE_SOURCES = [
    { key: 'ggplot', label: 'ggplot2 (R)', endpoint: '/api/ggplot/convert',
      panelType: 'ggplot', language: 'r' },
    { key: 'cx-r', label: 'canvasXpress (R)', endpoint: '/api/cx/convert',
      panelType: 'cxcode', language: 'r' },
    { key: 'cx-python', label: 'canvasXpress (Python)', endpoint: '/api/cx/convert',
      panelType: 'cxcode', language: 'python' }
  ];

  /**
   * Add a panel from pasted chart code — ggplot2, R `canvasXpress`, or Python
   * `canvasxpress`. The one dialog offers whichever sources this server can run.
   * The snippet (which must assign its chart to `g`) is converted in the
   * SANDBOXED runtime (no network, writes confined to a throwaway temp dir,
   * CPU/memory/output limits). Running pasted code is the same trust boundary as
   * authoring a data function, so it is gated to function authors.
   * @returns {void}
   * @private
   */
  function doAddCodePanel() {
    codeSources().then(function (found) {
      if (!found.fetchImpl) return showError('Converting pasted code needs a server connection.');
      if (!found.available.length) return showError(CODE_UNAVAILABLE);
      openCodePanelDialog(found.fetchImpl, found.available);
    });
  }

  /** Why the Code item is disabled (also the error when it is clicked anyway). */
  var CODE_UNAVAILABLE = 'Adding a panel from code is disabled on this server, or ' +
    'restricted to administrators (it runs pasted code in the sandboxed runtime).';

  /**
   * Probe which code → panel sources this server can run. Never rejects: a failed
   * or missing status endpoint (an old server, no network) means "unavailable".
   * Used both when the Code item is clicked and to set its enabled state up front.
   * @returns {Promise<{fetchImpl: ?Function, available: object[]}>} The fetch in use
   *   (null when there is none) and the usable CODE_SOURCES entries.
   * @private
   */
  function codeSources() {
    var fetchImpl = typeof globalThis !== 'undefined' ? globalThis.fetch : undefined;
    if (typeof fetchImpl !== 'function') return Promise.resolve({ fetchImpl: null, available: [] });
    function status(path) {
      return fetchImpl(baseUrl + path, { credentials: 'include' })
        .then(function (res) { return res.ok ? res.json() : {}; }, function () { return {}; })
        .then(function (found) { return found || {}; });
    }
    return Promise.all([status('/api/ggplot/status'), status('/api/cx/status')]).then(function (results) {
      var gg = results[0];
      var cx = results[1];
      var cxLangs = (cx && cx.languages) || [];
      var available = CODE_SOURCES.filter(function (source) {
        if (source.key === 'ggplot') return !!(gg.available && gg.canRun);
        return !!(cx.available && cx.canRun && cxLangs.indexOf(source.language) !== -1);
      });
      return { fetchImpl: fetchImpl, available: available };
    });
  }

  /**
   * The unified "add a panel from code" modal: a source picker (ggplot2 / R
   * canvasXpress / Python canvasxpress, whichever the server offers), a textarea,
   * and a Convert button that posts to the source's endpoint and, on success,
   * adds the matching panel (`ggplot` or `cxcode`). Reuses the shared code-dialog
   * styling.
   * @param {Function} fetchImpl - The fetch implementation to use.
   * @param {object[]} sources - The available CODE_SOURCES entries.
   * @returns {void}
   * @private
   */
  function openCodePanelDialog(fetchImpl, sources) {
    var doc = container.ownerDocument || document;
    var source = sources[0];                 // current selection
    var backdrop = doc.createElement('div');
    backdrop.className = 'cxd-code-backdrop';
    var dialog = doc.createElement('div');
    dialog.className = 'cxd-code-dialog';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-label', 'Add a panel from code');

    var head = doc.createElement('div');
    head.className = 'cxd-code-head';
    var heading = doc.createElement('div');
    heading.className = 'cxd-code-heading';
    heading.textContent = 'Add a panel from code';
    var close = doc.createElement('button');
    close.type = 'button';
    close.className = 'cxd-code-close';
    close.textContent = '×';
    close.setAttribute('aria-label', 'Close');
    head.appendChild(heading);
    head.appendChild(close);

    var body = doc.createElement('div');
    body.className = 'cxd-code-body';
    var note = doc.createElement('div');
    note.className = 'cxd-code-step-detail';
    note.textContent = 'Paste chart code that assigns its plot to g. It is converted ' +
      'on the server (sandboxed) into a native, interactive panel.';
    body.appendChild(note);

    // Source picker — only when the server offers more than one source.
    var sourceSel = null;
    if (sources.length > 1) {
      var sourceRow = doc.createElement('label');
      sourceRow.className = 'cxd-code-step-detail';
      sourceRow.textContent = 'Source: ';
      sourceSel = doc.createElement('select');
      sources.forEach(function (s) {
        var o = doc.createElement('option');
        o.value = s.key;
        o.textContent = s.label;
        sourceSel.appendChild(o);
      });
      sourceSel.value = source.key;
      sourceRow.appendChild(sourceSel);
      body.appendChild(sourceRow);
    }

    var wrap = doc.createElement('div');
    wrap.className = 'cxd-code-block';
    var area = doc.createElement('textarea');
    area.className = 'cxd-code-edit';
    area.spellcheck = false;
    area.rows = 10;
    area.value = CODE_SNIPPETS[source.key] || '';
    wrap.appendChild(area);

    // Switching source swaps the starter snippet, but never clobbers edits the
    // user has already made (only replace an untouched default).
    if (sourceSel) {
      sourceSel.addEventListener('change', function () {
        if (area.value === (CODE_SNIPPETS[source.key] || '')) {
          area.value = CODE_SNIPPETS[sourceSel.value] || '';
        }
        for (var i = 0; i < sources.length; i++) {
          if (sources[i].key === sourceSel.value) { source = sources[i]; break; }
        }
      });
    }
    var bar = doc.createElement('div');
    bar.className = 'cxd-code-actions';
    var statusEl = doc.createElement('span');
    statusEl.className = 'cxd-code-status';
    var addBtn = doc.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'cxd-code-apply';
    addBtn.textContent = 'Convert & add';
    bar.appendChild(statusEl);
    bar.appendChild(addBtn);
    body.appendChild(wrap);
    body.appendChild(bar);
    dialog.appendChild(head);
    makeDialogDraggable(dialog, head);
    dialog.appendChild(body);
    backdrop.appendChild(dialog);

    function dismiss() {
      if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
    }
    close.addEventListener('click', dismiss);
    backdrop.addEventListener('click', function (ev) { if (ev.target === backdrop) dismiss(); });

    addBtn.addEventListener('click', function () {
      var code = area.value;
      if (!code.trim()) {
        statusEl.className = 'cxd-code-status cxd-code-error';
        statusEl.textContent = 'Paste some code first.';
        return;
      }
      addBtn.disabled = true;
      statusEl.className = 'cxd-code-status';
      statusEl.textContent = 'Converting on the server…';
      var chosen = source;                   // capture for this conversion
      fetchImpl(baseUrl + chosen.endpoint, {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: code, language: chosen.language })
      }).then(function (res) {
        return res.json().then(function (b) {
          return { ok: res.ok, status: res.status, body: b };
        });
      }).then(function (r) {
        addBtn.disabled = false;
        if (!r.ok || !r.body || !r.body.spec) {
          statusEl.className = 'cxd-code-status cxd-code-error';
          statusEl.textContent = (r.body && r.body.detail) ||
            ('Conversion failed (' + r.status + ').');
          return;
        }
        var id = uniquePanelId(spec);
        var panel = chosen.panelType === 'ggplot'
          ? { id: id, type: 'ggplot', title: ggplotPanelTitle(r.body.spec),
              spec: r.body.spec, code: code, w: 6, h: 7 }
          : { id: id, type: 'cxcode', title: cxCodePanelTitle(r.body.spec),
              spec: r.body.spec, code: code, language: chosen.language, w: 6, h: 7 };
        commit(addPanel(spec, panel), false);
        selectedId = id;
        dismiss();
        if (liveHandle && liveHandle.addPanel && gridEl) {
          lastRender = liveHandle.addPanel(itemFor(id), spec.panels[id], spec.layout.items)
            .then(function () { renderProps(); });
        } else {
          rebuild();
        }
        setMsg('Added a panel from ' + chosen.label + ' code.');
      }, function (err) {
        addBtn.disabled = false;
        statusEl.className = 'cxd-code-status cxd-code-error';
        statusEl.textContent = 'Error: ' + err;
      });
    });

    container.appendChild(backdrop);
    if (typeof area.focus === 'function') area.focus();
  }

  /**
   * A panel title for a converted ggplot: its ggplot title if any, else a default.
   * @param {object} ggSpec - The isGGPlot spec.
   * @returns {string} The title.
   * @private
   */
  function ggplotPanelTitle(ggSpec) {
    if (ggSpec && ggSpec.labels && typeof ggSpec.labels.title === 'string' && ggSpec.labels.title) {
      return ggSpec.labels.title;
    }
    return 'ggplot panel';
  }

  /**
   * A panel title for a converted canvasXpress chart: its config title if any,
   * else a default.
   * @param {object} cxSpec - The native CanvasXpress spec.
   * @returns {string} The title.
   * @private
   */
  function cxCodePanelTitle(cxSpec) {
    var cfg = cxSpec && cxSpec.config;
    if (cfg && typeof cfg.title === 'string' && cfg.title) return cfg.title;
    if (cfg && typeof cfg.graphType === 'string' && cfg.graphType) {
      return cfg.graphType + ' panel';
    }
    return 'CanvasXpress panel';
  }

  /**
   * Add a Filters panel (a multi-field filter inspector) over the first data
   * source, with its fields auto-derived from that source, and select it.
   * @returns {void}
   */
  function doAddFilters() {
    var id = uniquePanelId(spec);
    var firstRef = Object.keys(spec.data || {})[0];
    commit(addPanel(spec, { id: id, type: 'filters', title: 'Filters', dataRef: firstRef, w: 3, h: 12 }), false);
    selectedId = id;
    if (liveHandle && liveHandle.addPanel && gridEl) {
      lastRender = liveHandle.addPanel(itemFor(id), spec.panels[id], spec.layout.items).then(function () { renderProps(); });
    } else {
      rebuild();
    }
  }

  /**
   * "+ Control": ask what the control does — filter this page (the plain
   * annotation control, set up in the properties bar), or QUERY a source: list a
   * column's values and re-run another source with the picked one. A database
   * source the dashboard does not use yet is added to it.
   * @param {object} [prefill] - Initial dialog choices (see `openControlDialog` on the handle).
   * @returns {Promise<?object>} What was added, or null when cancelled.
   */
  function doAddControl(prefill) {
    var doc = container.ownerDocument || document;
    return openControlDialog(doc, { sources: controlSources(), dataOf: pickData, sqlOf: pickSql, prefill: prefill })
      .then(function (result) {
        if (!result) return null;
        if (result.mode === 'filter') { addFilterControl(); return result; }
        try {
          var next = spec;
          var choicesRef = ensurePickSource(result.choices);
          next = choicesRef.spec;
          var targetRef = result.target.key === result.choices.key ? { ref: choicesRef.ref, spec: next }
            : ensurePickSource(result.target, next);
          next = targetRef.spec;
          var id = uniquePanelId(next);
          next = addQueryControl(next, { id: id, param: result.param, choicesRef: choicesRef.ref, annotation: result.annotation,
            targetRef: targetRef.ref, field: result.field, value: result.value, title: result.title, style: result.style });
          syncLiveConfigs();
          commit(next, false);
          selectedId = id;
          rebuild();   // a new parameter + binding re-resolve the target's panels
          setMsg('Control “' + result.title + '” re-runs ' + targetRef.ref + ' with $' + result.param + '.');
          return { mode: 'param', id: id, choicesRef: choicesRef.ref, targetRef: targetRef.ref, param: result.param };
        } catch (e) {
          showError(e);
          return null;
        }
      });
  }

  /**
   * The dashboard source for a pick: its own ref, or a new connector source for
   * a database source the dashboard does not use yet.
   * @param {object} pick - From {@link controlSources}.
   * @param {object} [aSpec] - The spec to add to (default: the current one).
   * @returns {{ref: string, spec: object}} The ref and the (possibly new) spec.
   * @private
   */
  function ensurePickSource(pick, aSpec) {
    var base = aSpec || spec;
    if (pick.ref) return { ref: pick.ref, spec: base };
    var ref = uniqueSourceNameIn(base, pick.name);
    return { ref: ref, spec: setDataSource(base, ref, { kind: 'connector', url: pick.url }) };
  }

  /**
   * Add a plain annotation-filter control (filters the page) and select it; its
   * source / column / style are edited in the properties bar.
   * @returns {void}
   * @private
   */
  function addFilterControl() {
    var id = uniquePanelId(spec);
    var firstRef = Object.keys(spec.data || {})[0];
    commit(addPanel(spec, {
      id: id, type: 'control', title: 'Filter', dataRef: firstRef,
      compartment: 'x', annotation: '', style: 'auto', w: 4, h: 2
    }), false);
    selectedId = id;
    if (liveHandle && liveHandle.addPanel && gridEl) {
      lastRender = liveHandle.addPanel(itemFor(id), spec.panels[id], spec.layout.items).then(function () { renderProps(); });
    } else {
      rebuild();
    }
  }

  /**
   * The first graph panel's id (a panel with no `type` — not a control/text/
   * image/filters element), preferring the current selection when it is one.
   * @returns {?string}
   * @private
   */
  function firstGraphPanelId() {
    var panels = spec.panels || {};
    if (selectedId && panels[selectedId] && !panels[selectedId].type) return selectedId;
    var ids = Object.keys(panels);
    for (var i = 0; i < ids.length; i++) {
      if (!panels[ids[i]].type) return ids[i];
    }
    return null;
  }

  /**
   * "∿ Transform": add a transform control (analysis control) bound to a target
   * graph panel; changing it re-expresses that panel's data (log/z-score/
   * normalize) via updateData. Edited further in the properties bar.
   * @returns {void}
   * @private
   */
  function doAddTransform() {
    var target = firstGraphPanelId();
    if (!target) { setMsg('Add a graph panel first — a transform control needs a panel to transform.'); return; }
    var id = uniquePanelId(spec);
    var ctl = buildTransformControl({ target: target, title: 'Transform' });
    commit(addPanel(spec, {
      id: id, type: 'control', title: ctl.title, mode: 'transform', target: target,
      options: ctl.options, value: ctl.value, w: 4, h: 2
    }), false);
    selectedId = id;
    if (liveHandle && liveHandle.addPanel && gridEl) {
      lastRender = liveHandle.addPanel(itemFor(id), spec.panels[id], spec.layout.items).then(function () { renderProps(); });
    } else {
      rebuild();
    }
    setMsg('Transform control added for panel “' + target + '”.');
  }

  /**
   * "FDR slider": add an FDR threshold slider (analysis control). It declares an
   * `fdr` param and, on slide, recorrects dashboard-scope and re-filters every
   * significance (statInference) panel at the chosen cut-off.
   * @returns {void}
   * @private
   */
  function doAddFdr() {
    var ctl = buildFdrSliderControl({ param: 'fdr', value: 0.05 });
    var withParam = setParam(spec, ctl.param, ctl.value);
    var id = uniquePanelId(withParam);
    commit(addPanel(withParam, {
      id: id, type: 'control', title: ctl.title, mode: 'param', style: 'range', param: ctl.param,
      analysis: 'fdr', method: ctl.method, min: ctl.min, max: ctl.max, step: ctl.step, value: ctl.value, w: 4, h: 2
    }), false);
    selectedId = id;
    rebuild();   // a new param + the FDR binding re-resolve the dashboard
    setMsg('FDR threshold slider added (param $' + ctl.param + ', ' + ctl.method + ' correction).');
  }

  /**
   * Whether a panel is a 1D group chart (Boxplot / Violin / Bar) — the only charts
   * significance brackets render on. A ggplot / code panel has no `config`, so it
   * never is. Shared by the "Significance" action and its enabled state.
   * @param {object} panel - A panel definition from `spec.panels`.
   * @returns {boolean} True when brackets can be added to it.
   * @private
   */
  function isGroupChartPanel(panel) {
    return !!(panel && panel.config && /^(Boxplot|Violin|Bar)$/.test(panel.config.graphType || ''));
  }

  /**
   * "✴ Significance": author significance brackets on a graph panel. Resolves the
   * panel's group values, opens the picker (pairwise comparisons + correction +
   * annotate), and writes showStatInference + statInference into the panel config.
   * Brackets render on a vertical orientation, so it is set when absent.
   * @returns {void}
   * @private
   */
  function doAddSignificance() {
    // Target a 1D group chart (Boxplot/Violin/Bar) — the only charts brackets render
    // on. Prefer the selected panel when it is one; otherwise auto-pick the first such
    // panel so clicking "Significance" opens the picker without a manual selection step
    // (it must not silently target a KaplanMeier/Scatter panel, where it is a no-op).
    var panels = spec.panels || {};
    var id = selectedId && isGroupChartPanel(panels[selectedId]) ? selectedId : null;
    if (!id) {
      var groupIds = Object.keys(panels);
      for (var gi = 0; gi < groupIds.length; gi++) {
        if (isGroupChartPanel(panels[groupIds[gi]])) { id = groupIds[gi]; break; }
      }
    }
    if (!id) {
      setMsg('Significance brackets need a grouped Boxplot, Violin or Bar panel — add or select one first.');
      return;
    }
    selectedId = id;   // reflect which panel the brackets target
    syncLiveConfigs();
    var doc = container.ownerDocument || document;
    var cfg = (spec.panels[id] && spec.panels[id].config) || {};
    var inst = instByPanel[id];
    var data = inst && inst.data;
    if (!data || !data.y) { setMsg('This panel has no data yet.'); return; }
    // The grouping factor name, flattened (the engine may nest it, e.g. [["group"]]).
    var grouping = cfg.groupingFactors != null ? cfg.groupingFactors : inst.groupingFactors;
    while (Array.isArray(grouping)) { grouping = grouping[0]; }
    var groupingName = typeof grouping === 'string' ? grouping : null;
    // Distinct group values, in first-appearance order: the grouping annotation
    // when present, otherwise the sample-axis categories.
    var groups = [];
    var seen = {};
    var labels = groupingName && data.x && Array.isArray(data.x[groupingName]) ? data.x[groupingName] : data.y.smps;
    (labels || []).forEach(function (v) {
      // The engine may wrap each annotation value in a single-element array.
      var label = Array.isArray(v) ? v[0] : v;
      var key = String(label);
      if (!seen[key]) { seen[key] = true; groups.push(label); }
    });
    if (groups.length < 2) { setMsg('This panel needs at least two groups to compare.'); return; }
    // Value range (for auto bracket heights + headroom) from ONLY the variables the
    // chart actually plots on the value axis (cfg.xAxis), not the whole bound matrix.
    // A multi-variable source (e.g. an expression matrix where the Boxplot shows one
    // gene) would otherwise take its extent from unrelated rows, pushing the brackets —
    // and the forced axis maximum — far above the boxes and collapsing them.
    var plotted = cfg.xAxis != null ? cfg.xAxis : inst.xAxis;
    while (Array.isArray(plotted) && plotted.length === 1 && Array.isArray(plotted[0])) { plotted = plotted[0]; }
    var plottedSet = null;
    if (Array.isArray(plotted) && plotted.length) {
      plottedSet = {};
      plotted.forEach(function (name) { plottedSet[String(name)] = true; });
    }
    var vars = (data.y && data.y.vars) || [];
    var minValue = Infinity, maxValue = -Infinity;
    (data.y.data || []).forEach(function (row, rowIndex) {
      if (plottedSet && !plottedSet[String(vars[rowIndex])]) { return; }
      (row || []).forEach(function (v) {
        var n = typeof v === 'number' ? v : parseFloat(v);
        if (isFinite(n)) { if (n < minValue) minValue = n; if (n > maxValue) maxValue = n; }
      });
    });
    if (!isFinite(minValue)) { minValue = 0; maxValue = 1; }
    openSignificanceDialog(doc, { groups: groups, minValue: minValue, maxValue: maxValue, prefill: cfg })
      .then(function (result) {
        if (!result) return;
        if (result.remove) {
          var cleared = Object.assign({}, cfg);
          cleared.showStatInference = false;
          delete cleared.statInference;
          // The brackets forced a value-axis maximum for headroom; drop it (both
          // orientations) so the axis auto-ranges back to the data instead of
          // staying expanded/collapsed.
          delete cleared.setMaxX;
          delete cleared.setMaxY;
          commit(updatePanel(spec, id, { config: cleared }), false);
          rebuild();
          setMsg('Significance brackets removed from panel “' + id + '”.');
          return;
        }
        var merged = Object.assign({}, cfg, {
          showStatInference: true,
          statInference: result.statInference
        });
        if (!merged.graphOrientation) merged.graphOrientation = 'vertical';
        // Reserve bracket headroom on the VALUE axis, which follows orientation:
        // Y for vertical (the default), X for horizontal. (Before this, headroom was
        // always written to setMaxX — wrong axis once vertical became the default.)
        if (result.setMaxX != null) {
          if (merged.graphOrientation === 'horizontal') { merged.setMaxX = result.setMaxX; delete merged.setMaxY; }
          else { merged.setMaxY = result.setMaxX; delete merged.setMaxX; }
        }
        commit(updatePanel(spec, id, { config: merged }), false);
        rebuild();
        setMsg('Significance brackets added to panel “' + id + '”.');
      });
  }

  /**
   * The sources a new control / panel can use: the dashboard's own (not live
   * streams), then the user's database sources it does not use yet (🗄).
   * @returns {Array<object>} `{key, label, ref?, name?, url?}` picks.
   * @private
   */
  function controlSources() {
    var out = [];
    var used = {};
    Object.keys(spec.data || {}).forEach(function (ref) {
      var src = spec.data[ref];
      if (!src || src.kind === 'live') return;
      if (src.kind === 'connector') used[connectorSourceName(src.url)] = true;
      var queried = !!src.query && Object.keys(src.query).some(function (f) { return /^\$/.test(String(src.query[f])); });
      out.push({ key: 'ref:' + ref, label: ref, ref: ref, url: src.kind === 'connector' ? src.url : null, queried: queried });
    });
    (availableConnectors || []).forEach(function (c) {
      if (used[c.name]) return;
      out.push({ key: 'db:' + c.name, label: '🗄 ' + c.name, name: c.name, url: c.url });
    });
    return out;
  }

  /**
   * A pick's data: a dashboard source as the panels see it, or a database source
   * the dashboard does not use yet, read once through the same store.
   * @param {object} pick - From {@link controlSources}.
   * @returns {Promise<?object>} The data object, or null.
   * @private
   */
  function pickData(pick) {
    if (!pick) return Promise.resolve(null);
    var source = pick.ref ? (spec.data || {})[pick.ref] : { kind: 'connector', url: pick.url };
    if (!source) return Promise.resolve(null);
    // The live render's store when there is one (it holds the current
    // parameter values); before the first panel, a store of our own.
    var store = liveHandle && liveHandle.store ? liveHandle.store : pickStore();
    var opts = { sources: spec.data };
    if (spec.params) opts.params = paramValues();
    return store.resolve(pick.ref || 'db:' + pick.name, source, opts)
      .then(function (data) { return data || null; }, function () { return null; });
  }

  /**
   * A data store for the dialogs while nothing is rendered yet (same base URL
   * and connectors session as the renderer's).
   * @returns {object} The store.
   * @private
   */
  function pickStore() {
    if (!ownStore) {
      ownStore = createDataStore({ baseUrl: baseUrl, CanvasXpress: CX,
        functionsRuntime: options.functionsRuntime,
        prepareConnectors: options.prepareConnectors || options.prepareLive });
    }
    return ownStore;
  }

  /**
   * The dashboard's current parameter values (`{name: value}`).
   * @returns {object} Values.
   * @private
   */
  function paramValues() {
    var out = {};
    Object.keys(spec.params || {}).forEach(function (name) { out[name] = spec.params[name] && spec.params[name].value; });
    return out;
  }

  /**
   * A pick's SQL when it is one of the user's database sources (null otherwise).
   * @param {object} pick - From {@link controlSources}.
   * @returns {Promise<?string>} The SQL, or null.
   * @private
   */
  function pickSql(pick) {
    var name = pick && (pick.name || connectorSourceName(pick.url));
    if (!name || typeof options.describeConnectorSource !== 'function') return Promise.resolve(null);
    return Promise.resolve(options.describeConnectorSource(name)).then(function (src) {
      return src && typeof src.sql === 'string' ? src.sql : null;
    }, function () { return null; });
  }

  /**
   * A source name not used in `aSpec` (base, base-2, …).
   * @param {object} aSpec - A spec.
   * @param {string} base - Preferred name.
   * @returns {string} A free name.
   * @private
   */
  function uniqueSourceNameIn(aSpec, base) {
    var existing = aSpec.data || {};
    if (!existing[base]) return base;
    for (var n = 2; ; n++) {
      if (!existing[base + '-' + n]) return base + '-' + n;
    }
  }

  /**
   * Open the "Add data source" dialog and register the chosen source. Adding a
   * source doesn't touch existing panels, so no re-render is needed.
   * @returns {void}
   */
  function doAddDataSource() {
    var doc = container.ownerDocument || document;
    // Offer the "upload to a store" path only when a client can list stores, and
    // the "use an existing dataset" path when it can list datasets.
    var storesPromise = (client && typeof client.listStores === 'function')
      ? client.listStores('dataset').then(function (s) { return s; }, function () { return []; })
      : Promise.resolve([]);
    var datasetsPromise = (client && typeof client.listDatasets === 'function')
      ? client.listDatasets().then(function (d) { return d; }, function () { return []; })
      : Promise.resolve([]);
    // Offer "Data function" only when the server runs them for this user.
    var functionsPromise = functionStatus().then(function (status) {
      return status.canAuthor ? status.languages : [];
    });
    Promise.all([storesPromise, datasetsPromise, functionsPromise]).then(function (res) {
      openDataDialog(doc, Object.keys(spec.data || {}),
        { client: client, stores: res[0], datasets: res[1], functionLanguages: res[2], spec: spec, dataOf: sourceData }).then(function (result) {
        if (!result) return;
        if (result.source.kind === 'join') {
          // A join also links its two inputs for marking, and the renderer
          // builds that graph per render: fold live edits, then rebuild.
          syncLiveConfigs();
          commit(setDataSource(spec, result.name, result.source), false);
          rebuild();
          return;
        }
        commit(setDataSource(spec, result.name, result.source), false);
        renderProps();
        loadDatasets();   // a store upload may have created a new dataset
      });
    });
  }

  /**
   * "+ Function": write an R / Python data function over the dashboard's
   * sources, add it as a source, and add a panel that charts its result.
   * @returns {void}
   * @private
   */
  function doAddFunction() {
    var doc = container.ownerDocument || document;
    functionStatus().then(function (status) {
      var langs = status.canAuthor ? status.languages : [];
      if (!langs.length) return;
      openDataDialog(doc, Object.keys(spec.data || {}), { functionLanguages: langs, onlyFunction: true }).then(function (result) {
        if (!result) return;
        commit(setDataSource(spec, result.name, result.source), false);
        addPanelBound(result.name, true);
      });
    });
  }

  /**
   * "🔗 Links": edit how a selection marks related rows across sources — the
   * marking mode and the declared relationships. Applying folds live
   * customizer edits first, then rebuilds: the renderer builds its marking
   * graph once per render, so new links only take effect after a rebuild.
   * @returns {void}
   * @private
   */
  function doEditLinks() {
    var doc = container.ownerDocument || document;
    syncLiveConfigs();
    openLinksDialog(doc, rawSpec(), sourceData).then(function (edited) {
      if (!edited) return;
      var next = rawSpec();
      if (edited.relationships && edited.relationships.length) next.relationships = edited.relationships;
      else delete next.relationships;
      if (edited.markingMode) next.markingMode = edited.markingMode;
      else delete next.markingMode;
      commit(next, false);
      rebuild();
      setMsg(describeLinkCount(next));
    });
  }

  /**
   * "Storyboard": edit the guided tour. The dialog can snapshot the live view (the filters and
   * parameters as they are on screen right now) as a step; applying writes `spec.storyboard`
   * (a spec-only change, so no rebuild).
   * @returns {void}
   * @private
   */
  function doEditStoryboard() {
    var doc = container.ownerDocument || document;
    var current = rawSpec();
    var live = {
      filters: liveHandle && typeof liveHandle.getFilterState === 'function' ? liveHandle.getFilterState() : [],
      params: liveHandle && typeof liveHandle.getParams === 'function' ? liveHandle.getParams() : {}
    };
    openStoryboardDialog(doc, current, live).then(function (edited) {
      if (!edited) return;
      var next = rawSpec();
      if (edited.steps.length) {
        next.storyboard = { steps: edited.steps };
        if (edited.title) next.storyboard.title = edited.title;
        if (current.storyboard && current.storyboard.seconds) next.storyboard.seconds = current.storyboard.seconds;
      } else {
        delete next.storyboard;
      }
      commit(next, false);
      setMsg(edited.steps.length ? 'Storyboard: ' + edited.steps.length + (edited.steps.length === 1 ? ' step' : ' steps') : 'Storyboard removed');
    });
  }

  /**
   * "Insights": the no-code editor for `spec.insights`. It reads the columns of the dashboard's data
   * sources (the checks skip narrowed copies, so does this), offers the numeric ones as the measures a
   * limit can watch, and writes the block the server's checks read. A spec-only change: no rebuild.
   * @returns {void}
   * @private
   */
  function doEditInsights() {
    var doc = container.ownerDocument || document;
    var current = rawSpec();
    var refs = Object.keys(current.data || {}).filter(function (ref) {
      var source = current.data[ref];
      return source && !source.pushdown;
    });
    Promise.all(refs.map(function (ref) { return sourceData(ref); })).then(function (datas) {
      var measures = [];
      refs.forEach(function (ref, i) {
        if (!datas[i]) return;
        var axis = sourceAxis(ref, current.data);
        var fields;
        try { fields = tableFields(datas[i], axis); } catch (e) { return; }
        fields.columns.forEach(function (name) { measures.push({ source: ref, field: name }); });
        fields.annotations.forEach(function (name) {
          var column = tableColumn(datas[i], axis, name);
          var numeric = column && column.values.some(function (v) { return v != null && v !== ''; }) &&
            column.values.every(function (v) { return v == null || v === '' || isFinite(Number(v)); });
          if (numeric) measures.push({ source: ref, field: name });
        });
      });
      openInsightsDialog(doc, current, refs, measures).then(function (edited) {
        if (!edited) return;
        var next = rawSpec();
        if (edited.insights) next.insights = edited.insights;
        else delete next.insights;
        commit(next, false);
        var limits = edited.insights && edited.insights.thresholds ? edited.insights.thresholds.length : 0;
        setMsg(edited.insights ? 'Insights on' + (limits ? ' with ' + limits + (limits === 1 ? ' limit' : ' limits') : '') : 'Insights off');
      });
    });
  }

  /**
   * "ƒx Fields": add, replace or remove the calculated fields of the data
   * sources. Applying folds live customizer edits, writes each changed source's
   * `calculatedFields`, then rebuilds so every panel resolves the new columns.
   * @returns {void}
   * @private
   */
  function doEditFields() {
    var doc = container.ownerDocument || document;
    syncLiveConfigs();
    openFieldsDialog(doc, rawSpec(), sourceRawData, CX).then(function (edited) {
      if (!edited) return;
      var next = rawSpec();
      Object.keys(edited).forEach(function (ref) {
        if (!next.data[ref]) return;
        if (edited[ref] && edited[ref].length) next.data[ref].calculatedFields = edited[ref];
        else delete next.data[ref].calculatedFields;
      });
      commit(next, false);
      rebuild();
      var count = Object.keys(next.data || {}).reduce(function (n, ref) {
        return n + ((next.data[ref].calculatedFields || []).length);
      }, 0);
      setMsg(count === 1 ? '1 calculated field.' : count + ' calculated fields.');
    });
  }

  /**
   * "▦ Shape data": set a source's `pushdown` query. Applying folds live
   * customizer edits, writes the query, then rebuilds so the panels on the
   * source resolve its new rows.
   * @returns {void}
   * @private
   */
  function doShapeData() {
    var doc = container.ownerDocument || document;
    syncLiveConfigs();
    openShapeDialog(doc, rawSpec(), unshapedData).then(function (edited) {
      if (!edited) return;
      var next;
      try {
        next = setSourcePushdown(rawSpec(), edited.ref, edited.query);
      } catch (e) {
        showError(e);
        return;
      }
      commit(next, false);
      rebuild();
      setMsg(next.data[edited.ref].pushdown ? 'Shaped "' + edited.ref + '".' : 'Removed the shaping of "' + edited.ref + '".');
    });
  }

  /**
   * A source's rows before its pushdown query, for the Shape dialog's column
   * lists and preview: a browser source resolved without its query; a
   * connector source asked for a 50-row sample (its query runs in its
   * database, so the dialog never pulls the whole table).
   * @param {string} ref - Source ref.
   * @returns {Promise<?object>} The data object, or null when it can't be resolved.
   * @private
   */
  function unshapedData(ref) {
    var source = (spec.data || {})[ref];
    if (!source || !liveHandle || !liveHandle.store) return Promise.resolve(null);
    var copy = Object.assign({}, source);
    if (source.kind === 'connector') copy.pushdown = { limit: 50 };
    else delete copy.pushdown;
    return liveHandle.store.resolveSource(ref, copy, { sources: spec.data }).then(function (data) {
      return data || null;
    }, function () { return null; });
  }

  /**
   * Resolve a data source's data as fetched, WITHOUT its calculated fields (the
   * Fields dialog re-applies the fields being edited on top of it).
   * @param {string} ref - Source ref.
   * @returns {Promise<?object>} The data object, or null when it can't be resolved.
   * @private
   */
  function sourceRawData(ref) {
    var source = (spec.data || {})[ref];
    if (!source || !liveHandle || !liveHandle.store) return Promise.resolve(null);
    return liveHandle.store.resolveSource(ref, source, { sources: spec.data }).then(function (data) {
      return data || null;
    }, function () { return null; });
  }

  /**
   * Resolve a data source's data object, for offering its key columns. Always
   * the SOURCE data (what joins and marking read), never a panel instance's
   * data, which may be transposed or projected to a subset of columns.
   * @param {string} ref - Source ref.
   * @returns {Promise<?object>} The data object, or null when it can't be resolved.
   * @private
   */
  function sourceData(ref) {
    var source = (spec.data || {})[ref];
    if (!source || !liveHandle || !liveHandle.store) return Promise.resolve(null);
    // `sources` lets a join source resolve its inputs.
    return liveHandle.store.resolve(ref, source, { sources: spec.data }).then(function (data) {
      return data || null;
    }, function () { return null; });
  }

  /**
   * What the server's data-function runtime offers the current user
   * (`GET <baseUrl>/api/functions/status`), fetched once per builder:
   * `languages` it runs (empty when disabled/unreachable) and `canAuthor`
   * — whether this user may write / edit functions (everyone else may only
   * view them and run administrators' saved code).
   * @returns {Promise<{languages: string[], canAuthor: boolean}>} The status.
   * @private
   */
  function functionStatus() {
    if (functionStatusPromise) return functionStatusPromise;
    var none = { languages: [], canAuthor: false };
    var fetchImpl = typeof globalThis !== 'undefined' ? globalThis.fetch : undefined;
    if (!client || typeof fetchImpl !== 'function') return Promise.resolve(none);
    functionStatusPromise = fetchImpl(baseUrl + '/api/functions/status', { credentials: 'include' }).then(function (res) {
      return res.ok ? res.json() : null;
    }).then(function (status) {
      var out = status && status.enabled && Array.isArray(status.languages)
        ? { languages: status.languages, canAuthor: status.canAuthor !== false } : none;
      canAuthorFunctions = out.canAuthor;
      return out;
    }, function () { return none; });
    return functionStatusPromise;
  }

  /**
   * Persist the current spec via the client.
   * @returns {void}
   */
  function doSave() {
    if (!client) return showError('No persistence client configured.');
    // Editing a dashboard shared by another owner keeps its id (the edit grant
    // covers that dashboard only) and saves back to that owner.
    var owner = options.owner && spec.id === ownerSpecId ? options.owner : null;
    if (owner) {
      setMsg('Saving…');
      client.save(getSpec(), { owner: owner }).then(function () {
        setMsg('Saved “' + spec.id + '” for ' + owner + '.');
      }, showError);
      return;
    }
    // The store keys dashboards by spec.id, derived from the title, so a new
    // name creates a NEW dashboard. Re-saving one of your own dashboards saves
    // straight away; anything else (a new dashboard, or one you can see but not
    // change — a shipped example, a view-only share) opens the Save dialog: a
    // name that is not taken, and who may access it. The server enforces the
    // same rule (409 for a foreign id).
    var slug = slugOf(spec.title) || spec.id;
    var doc = container.ownerDocument || document;
    var listing = typeof client.list === 'function' ? client.list() : Promise.resolve([]);
    listing.then(function (rows) { return rows || []; }, function () { return null; }).then(function (rows) {
      if (rows === null) return saveAs(spec.title || slug, slug, []);   // no listing: plain save
      // Whose each dashboard is, by id (ownership), and the names in use, by id
      // AND title slug (an id need not match its title's slug, e.g.
      // "biomarker-cohort" titled "Immuno-Oncology Biomarker Cohort").
      var ownIds = {};
      var foreignIds = {};
      var own = {};
      var taken = {};
      rows.forEach(function (d) {
        var mine = !(d.shared || d.example);
        if (mine) ownIds[d.id] = true; else foreignIds[d.id] = d.owner;
        [d.id, slugOf(d.title)].forEach(function (key) {
          if (key) { if (mine) own[key] = true; else taken[key] = d.owner; }
        });
      });
      // Re-saving your own dashboard (or saving it under another of your ids).
      if (ownIds[slug] && !foreignIds[spec.id]) return saveAs(spec.title || slug, slug, []);
      // Opened someone else's board, or renamed onto one of their names: a copy.
      var foreignOwner = foreignIds[spec.id] || (!ownIds[slug] && taken[slug]) || null;
      var directory = typeof client.directory === 'function'
        ? client.directory().then(null, function () { return null; }) : Promise.resolve(null);
      // Leave the signed-in user out of the people to share with.
      var me = typeof client.me === 'function'
        ? client.me().then(function (r) { return r && r.user; }, function () { return null; }) : Promise.resolve(null);
      directory = Promise.all([directory, me]).then(function (res) {
        var dir = res[0];
        if (dir && res[1]) dir = { users: (dir.users || []).filter(function (u) { return u !== res[1]; }), groups: dir.groups || [] };
        return dir;
      });
      return directory.then(function (dir) {
        return openSaveDialog(doc, {
          title: spec.title || slug, foreignOwner: foreignOwner,
          own: own, taken: taken, directory: dir
        });
      }).then(function (result) {
        if (result) saveAs(result.title, slugOf(result.title), result.grants);
      });
    });
  }

  /**
   * Save the dashboard as the caller's own under a title (and its id), then
   * apply the chosen access grants.
   * @param {string} title - Dashboard title.
   * @param {string} id - Its id (slug of the title).
   * @param {object[]} grants - `[{principal, level}]` to share it with.
   * @returns {void}
   * @private
   */
  function saveAs(title, id, grants) {
    var next = Object.assign({}, spec, { title: title, id: id });
    // A broadcastGroup that just mirrored the old id follows the rename, so
    // separately-saved dashboards don't share a coordination domain.
    if (spec.broadcastGroup === spec.id) next.broadcastGroup = id;
    var renamed = next.id !== spec.id || next.title !== spec.title;
    spec = next;
    if (titleInput.value !== title) titleInput.value = title;
    if (renamed && options.onChange) { try { options.onChange(getSpec()); } catch (e) { /* noop */ } }
    setMsg('Saving…');
    client.save(getSpec()).then(function () {
      return Promise.all((grants || []).map(function (g) {
        return client.setGrant('dashboard', id, g.principal, g.level).then(function () { return null; },
          function (e) { return principalName(g.principal) + ': ' + ((e && e.message) || e); });
      }));
    }).then(function (errors) {
      var failed = errors.filter(Boolean);
      var shared = (grants || []).length
        ? ' · shared with ' + grants.map(function (g) { return principalName(g.principal) + ' (' + g.level + ')'; }).join(', ')
        : '';
      setMsg('Saved “' + id + '”' + shared + (failed.length ? ' — sharing failed: ' + failed.join('; ') : '') + '.');
    }, showError);
  }

  /**
   * Open a modal editor on the dashboard's raw spec JSON (the ✎ button next to
   * the title). Save first parses the JSON, then runs {@link validateSpec};
   * nothing is applied until both pass — errors show inline and the editor
   * stays open. A valid spec replaces the current one, re-renders the board,
   * and persists through the normal save path when a client is attached.
   * @returns {void}
   */
  function doEditJson() {
    var overlay = modalOverlay();
    var modal = el('div', 'cxb-modal cxb-modal-wide');
    var heading = el('h3', 'cxb-modal-title');
    heading.textContent = 'Edit dashboard JSON';
    // highlight.js-style editor: a line-number gutter and a colorized layer
    // sit UNDER a transparent-text textarea; the textarea owns editing/scroll
    // and the layers follow it. Self-contained (no external highlighter).
    var editor = el('div', 'cxb-jsoned');
    var gutter = el('div', 'cxb-jsoned-gutter');
    var hl = el('pre', 'cxb-jsoned-hl');
    var hlCode = el('code');
    hl.appendChild(hlCode);
    var area = el('textarea', 'cxb-jsoned-ta');
    area.value = JSON.stringify(getSpec(), null, 2);
    area.spellcheck = false;
    area.setAttribute('aria-label', 'Dashboard spec JSON');
    var editorBody = el('div', 'cxb-jsoned-body');
    append(editorBody, [hl, area]);
    append(editor, [gutter, editorBody]);

    /**
     * Rebuild the colorized layer + line numbers from the textarea text.
     * Tokens follow highlight.js JSON classes: attr (key), string, number,
     * literal (true/false/null).
     * @returns {void}
     */
    function refreshHighlight() {
      var text = area.value;
      var esc = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      var html = esc.replace(
        /("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*")(\s*:)?|\b(true|false|null)\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/g,
        function (m, str, colon, lit) {
          if (str) {
            return colon
              ? '<span class="cxb-hl-attr">' + str + '</span>' + colon
              : '<span class="cxb-hl-string">' + str + '</span>';
          }
          if (lit) return '<span class="cxb-hl-literal">' + lit + '</span>';
          return '<span class="cxb-hl-number">' + m + '</span>';
        });
      // A failed Save marks the offending line (errLine, 1-based): red-tinted
      // in the code layer and bold red in the gutter, cleared on the next edit.
      if (errLine > 0) {
        var lineParts = html.split('\n');
        if (errLine <= lineParts.length) {
          lineParts[errLine - 1] =
            '<span class="cxb-hl-errline">' + (lineParts[errLine - 1] || ' ') + '</span>';
        }
        html = lineParts.join('\n');
      }
      // Trailing newline needs a placeholder line so the layer keeps its height.
      hlCode.innerHTML = html + (/\n$/.test(text) ? ' ' : '');
      var lines = text.split('\n').length;
      var nums = [];
      for (var i = 1; i <= lines; i++) {
        nums.push(i === errLine ? '<span class="cxb-jsoned-gutter-err">' + i + '</span>' : i);
      }
      gutter.innerHTML = nums.join('\n');
    }
    function syncScroll() {
      hl.scrollTop = area.scrollTop;
      hl.scrollLeft = area.scrollLeft;
      gutter.scrollTop = area.scrollTop;
    }

    var errLine = 0;   // 1-based line to mark; 0 = none

    /**
     * Mark a line as the error location: tint it, flag its gutter number,
     * scroll it into view, and put the caret at its start.
     * @param {number} line - 1-based line number.
     * @returns {void}
     */
    function markErrorLine(line) {
      errLine = line;
      refreshHighlight();
      var lineHeight = 13 * 1.5;   // editor font metrics (see styles)
      area.scrollTop = Math.max(0, (line - 4) * lineHeight);
      var idx = 0, text = area.value;
      for (var i = 1; i < line; i++) {
        idx = text.indexOf('\n', idx) + 1;
        if (idx === 0) { idx = text.length; break; }
      }
      if (typeof area.setSelectionRange === 'function') area.setSelectionRange(idx, idx);
      if (typeof area.focus === 'function') area.focus();
      syncScroll();
    }

    /**
     * Best-effort line number for an error message: prefer an explicit
     * "(line N column M)", fall back to "position N" (counted into the text),
     * else look up the first quoted key/path segment the message names.
     * @param {string} msg - The error message.
     * @returns {number} 1-based line, or 0 when nothing locatable.
     */
    function errorLineFor(msg) {
      var m = /line (\d+) column \d+/.exec(msg);
      if (m) return +m[1];
      m = /position (\d+)/.exec(msg);
      if (m) return area.value.slice(0, +m[1]).split('\n').length;
      m = /"([^"]+)"/.exec(msg) || /spec\.(\w+)/.exec(msg);
      if (m) {
        var at = area.value.indexOf('"' + m[1].split('.').pop() + '"');
        if (at !== -1) return area.value.slice(0, at).split('\n').length;
      }
      return 0;
    }
    on(area, 'input', function () {
      if (errLine) errLine = 0;
      refreshHighlight();
    });
    on(area, 'scroll', syncScroll);
    // Tab inserts two spaces instead of leaving the editor.
    on(area, 'keydown', function (ev) {
      if (ev.key === 'Tab') {
        ev.preventDefault();
        var s = area.selectionStart, e2 = area.selectionEnd;
        area.value = area.value.slice(0, s) + '  ' + area.value.slice(e2);
        area.selectionStart = area.selectionEnd = s + 2;
        refreshHighlight();
      }
    });
    refreshHighlight();
    var errEl = el('div', 'cxb-modal-err');
    function fail(text) {
      errEl.textContent = '⚠ ' + text;
      var line = errorLineFor(text);
      if (line > 0) markErrorLine(line);
    }
    function close() { if (overlay.parentNode) overlay.parentNode.removeChild(overlay); }
    var cancelBtn = button('Cancel', close);
    var saveBtn = button('Save', function () {
      var next;
      try {
        next = JSON.parse(area.value);
      } catch (e) {
        return fail('Invalid JSON: ' + (e && e.message || e));
      }
      var result = validateSpec(next);
      if (!result.valid) {
        return fail('Invalid spec: ' + result.errors.join(' · '));
      }
      close();
      setSpec(next);
      titleInput.value = next.title || next.id;
      if (client) doSave();
      else setMsg('Spec updated.');
    }, 'cxb-btn-primary');
    var footer = el('div', 'cxb-modal-footer');
    append(footer, [cancelBtn, saveBtn]);
    append(modal, [heading, editor, errEl, footer]);
    overlay.appendChild(modal);
    on(overlay, 'click', function (ev) { if (ev.target === overlay) close(); });
    (document.body || document.documentElement).appendChild(overlay);
    if (typeof area.focus === 'function') area.focus();
  }

  // ---------------------------------------------------------------- render
  /**
   * Rebuild the stage (live panels) and the editor drawer.
   * @returns {void}
   */
  function rebuild() {
    titleInput.value = spec.title || spec.id;
    renderStage();
    renderProps();
  }

  /**
   * Render the live panel grid — decorated with editing chrome in edit mode,
   * clean in preview mode.
   * @returns {void}
   */
  function renderStage() {
    teardownLive();
    // Drop the previous render's title-bar observers (their elements are about
    // to be removed) so they don't leak or fire against detached nodes.
    chromeObservers.forEach(function (observer) { try { observer.disconnect(); } catch (e) { /* noop */ } });
    chromeObservers = [];
    stage.innerHTML = '';
    cellEls = {};
    instByPanel = {};
    gridEl = null;

    if (!(spec.layout.items || []).length) {
      // options.emptyHint: false hides the empty-state hint (the host shows its
      // own guidance), a string replaces it, undefined keeps the default.
      if (options.emptyHint !== false) {
        var hint = el('div', 'cxb-msg');
        hint.textContent = typeof options.emptyHint === 'string'
          ? options.emptyHint
          : 'Empty dashboard — drag a dataset here, or use + Add → Panel to begin.';
        stage.appendChild(hint);
      }
      lastRender = Promise.resolve();
      return;
    }

    var host = el('div');
    stage.appendChild(host);
    // WYSIWYG: the builder renders with EXACTLY the options the viewer pages
    // use (no editing-only canvasInset) so what you build is what a client
    // sees. Only a spec-level canvasInset (Settings) applies, as everywhere.
    var opts = { CanvasXpress: CX, validate: false, baseUrl: baseUrl, observeResize: false,
      // On a phone or portrait-tablet window, stack to one column exactly as the
      // viewer does, and refit the graphs when the mode flips (rotation, resize).
      stackWhen: isNarrowWindow, onStackChange: onStageResize,
      functionsRuntime: options.functionsRuntime };
    // Live (streaming) sources: the host's session hook and, for tests / non-browser
    // hosts, the EventSource and frame scheduler — passed through unchanged.
    ['prepareLive', 'EventSource', 'requestAnimationFrame'].forEach(function (key) {
      if (options[key]) opts[key] = options[key];
    });
    opts.onPanelRendered = decorate;
    opts.onControlRendered = decorateControl;
    // Keep the data-flow card's "$param = value" current as controls change.
    opts.onParamChange = function (param, value, done) {
      renderFlow();
    };
    // A filter scheme saved in a Filters panel becomes part of the spec.
    opts.onFilterSchemesChange = function (schemes) {
      var next = rawSpec();
      next.filterSchemes = schemes;
      commit(next, false);
    };
    // Record the sources this render resolves against; the live handle closes
    // over this spec snapshot, so a later fast per-panel re-render can only bind
    // to these refs. Binding a source added afterwards needs a full rebuild.
    liveRefs = {};
    Object.keys(spec.data || {}).forEach(function (ref) { liveRefs[ref] = true; });
    lastRender = renderDashboard(rawSpec(), host, opts).then(function (handle) {
      liveHandle = handle;
      gridEl = host.querySelector('.cxd-grid');
      return handle.ready;
    }).catch(showError);
  }

  /**
   * Attach editing chrome to a dashboard-wide control (table/filter strip):
   * a delete icon and a bottom edge that drags to resize its height. The
   * chosen height persists as `control.height` in the spec.
   * @param {object} info - `{ control, index, cell, instance, state }`.
   * @returns {void}
   * @private
   */
  function decorateControl(info) {
    var cell = info.cell;
    cell.classList.add('cxb-cell');

    var chrome = el('div', 'cxb-chrome');
    var del = iconBtn('×', 'Delete', function (ev) {
      stop(ev);
      var next = rawSpec();
      next.controls.splice(info.index, 1);
      commit(next, false);
      rebuild();
    });
    on(del, 'pointerdown', stop);
    var tools = el('span', 'cxb-tools');
    append(tools, [del]);
    append(chrome, [tools]);
    cell.appendChild(chrome);

    // Bottom-edge height resize: live-drag the cell, persist on release.
    var handleEl = el('div', 'cxb-ctl-resize');
    handleEl.setAttribute('title', 'Drag to resize');
    on(handleEl, 'pointerdown', function (ev) {
      stop(ev);
      var startY = ev.clientY;
      var startH = cell.getBoundingClientRect().height;
      function move(e) {
        cell.style.height = Math.max(120, startH + (e.clientY - startY)) + 'px';
      }
      function up() {
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', up);
        var next = rawSpec();
        if (next.controls && next.controls[info.index]) {
          next.controls[info.index].height = Math.round(cell.getBoundingClientRect().height);
          commit(next, false);
          rebuild();   // re-render so the canvas resizes to the new cell height
        }
      }
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', up);
    });
    cell.appendChild(handleEl);
  }

  /**
   * Attach editing chrome to a freshly-rendered live panel: drag-to-move on the
   * title, a ⚙ customize icon (opens the native CanvasXpress customizer), a
   * delete icon, and a corner resize handle.
   * @param {object} info - `{ panelId, item, cell, canvas, body, instance }`.
   * @returns {void}
   * @private
   */
  /**
   * Vertically centre the floating edit-chrome pill on a panel's title bar using
   * the bar's measured height, so a larger title font (a taller bar) does not
   * leave the icons sitting high against the CSS fixed-offset default. Falls back
   * to the CSS top when the bar has not been laid out yet.
   * @param {HTMLElement} chrome - The `.cxb-chrome` pill.
   * @param {HTMLElement} title - The `.cxd-panel-title` bar.
   * @returns {void}
   * @private
   */
  function centerChromeOnTitle(chrome, title) {
    function apply() {
      if (!title.isConnected) return;
      var barHeight = title.offsetHeight;
      if (!barHeight) return;   // not laid out yet — wait for the observer
      chrome.style.top = (title.offsetTop + barHeight / 2) + 'px';
      chrome.style.transform = 'translateY(-50%)';
    }
    apply();
    // The bar's final height settles AFTER this render (web-font load, layout)
    // and changes when the panel is resized — re-centre on any size change.
    if (typeof ResizeObserver === 'function') {
      var observer = new ResizeObserver(apply);
      observer.observe(title);
      chromeObservers.push(observer);
    } else if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(apply);
    }
    if (typeof document !== 'undefined' && document.fonts && document.fonts.ready && document.fonts.ready.then) {
      document.fonts.ready.then(apply);
    }
  }

  function decorate(info) {
    var cell = info.cell;
    var panelType = info.type ||
      (spec.panels[info.panelId] && spec.panels[info.panelId].type);
    var isText = panelType === 'text';
    var isControl = panelType === 'control';
    var isImage = panelType === 'image';
    var isFilters = panelType === 'filters';
    cell.classList.add('cxb-cell');
    if (info.panelId === selectedId) cell.classList.add('cxb-selected');
    cellEls[info.panelId] = cell;
    instByPanel[info.panelId] = info.instance;
    // Baseline for diff-based save capture: what getConfig() reports right
    // after render, per key as JSON. On save, only keys whose value CHANGED
    // since this snapshot (i.e. actual customizer edits) are persisted —
    // render-derived state present from the start never reaches the spec.
    // CanvasXpress attaches getConfig() asynchronously, after this callback,
    // so wait for it: without a baseline every derived key (broadcastFilter,
    // theme, a clustered heatmap's dendrogram…) would be saved into the spec.
    if (info.instance) {
      pendingBaselines.push(takeBaseline(info.panelId, info.instance));
    }

    var cols = gridCols(spec);
    var rowHeight = (spec.layout && spec.layout.rowHeight) || 30;
    var gap = (spec.layout && spec.layout.gap != null) ? spec.layout.gap : 12;

    // Floating chrome (drag grip + tools), shown on hover/selection. It works
    // with or without a title bar — text elements and hidden-title panels have
    // no bar, so the chrome is what makes them movable/deletable.
    var chrome = el('div', 'cxb-chrome');
    var grip = el('span', 'cxb-grip');
    grip.textContent = '⠿';
    grip.setAttribute('title', 'Drag to move');
    on(grip, 'pointerdown', function (ev) { startDrag(ev, info.panelId, cols, rowHeight, gap); });
    on(grip, 'click', function (ev) { stop(ev); selectPanel(info.panelId); });
    var tools = el('span', 'cxb-tools');
    if (!isText && !isControl && !isImage && !isFilters) {
      var gear = iconBtn('⚙', 'Customize graph', function (ev) {
        stop(ev);
        var inst = instByPanel[info.panelId];
        if (inst && typeof inst.showCustomizer === 'function') inst.showCustomizer(ev);
      });
      on(gear, 'pointerdown', stop);
      // Flip the panel between its chart and the data it draws (in place).
      var dataBtn = iconBtn('▦', 'Switch between chart and data table', function (ev) {
        stop(ev);
        toggleDataView(info.panelId, ev);
      });
      dataBtn.classList.add('cxb-tool-data');
      on(dataBtn, 'pointerdown', stop);
      append(tools, [dataBtn, gear]);
      var codePanel = spec.panels[info.panelId] || {};
      var ggplotCode = codePanel.type === 'ggplot';
      var cxCode = codePanel.type === 'cxcode';
      var functionCode = typeof codePanel.dataRef === 'string' &&
        sourceLineage(spec.data || {}, codePanel.dataRef).some(function (ref) { return spec.data[ref].kind === 'function'; });
      if (ggplotCode || cxCode || functionCode) {
        var codeBtn = iconBtn('</>', ggplotCode ? 'Code: the R ggplot2 code and the data'
          : cxCode ? 'Code: the R canvasXpress code'
          : 'Code: edit the data function and the chart config', function (ev) {
          stop(ev);
          openCodeEditor(info.panelId);
        });
        codeBtn.classList.add('cxb-tool-code');
        on(codeBtn, 'pointerdown', stop);
        append(tools, [codeBtn]);
      }
    }
    var del = iconBtn('×', 'Delete', function (ev) { stop(ev); removePanelById(info.panelId); });
    on(del, 'pointerdown', stop);
    append(tools, [del]);
    append(chrome, [grip, tools]);
    cell.appendChild(chrome);

    // A title bar (when shown) is also a drag handle + click-to-select.
    var title = cell.querySelector('.cxd-panel-title');
    if (title) {
      on(title, 'pointerdown', function (ev) { startDrag(ev, info.panelId, cols, rowHeight, gap); });
      on(title, 'click', function () { selectPanel(info.panelId); });
      // Centre the floating chrome on the title bar's ACTUAL height: a larger
      // title font makes the bar taller than the default, so the CSS fixed
      // top offset would leave the icons sitting high. Measured once per render;
      // panels without a title bar keep the CSS top (top-right float).
      centerChromeOnTitle(chrome, title);
    }

    var resize = el('div', 'cxb-resize');
    resize.setAttribute('title', 'Resize');
    // The same glyph as the `nwse-resize` cursor shown while dragging: one diagonal
    // line with an arrowhead at each end, pointing at opposite corners.
    resize.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
      'stroke-linecap="round" stroke-linejoin="round" focusable="false" aria-hidden="true">' +
      '<path d="M6 6l12 12"/><path d="M6 12V6h6"/><path d="M18 12v6h-6"/></svg>';
    on(resize, 'pointerdown', function (ev) { startResize(ev, info.panelId, cols, rowHeight, gap); });
    cell.appendChild(resize);

    // Text elements are edited inline (contenteditable + format toolbar);
    // graphs are data drop targets.
    if (isText) {
      var textEl = cell.querySelector('.cxd-text');
      if (textEl) setupTextEditing(textEl, info.panelId);
    } else if (isControl || isImage) {
      // Clicking the widget/image selects it (its inputs keep working); an image
      // is configured from the props toolbar, never a data drop target.
      on(cell, 'click', function () { if (selectedId !== info.panelId) selectPanel(info.panelId); });
    } else {
      setupPanelDrop(cell, info.panelId);
    }
  }

  /**
   * Make a text element editable in place: contenteditable + persist edits as
   * sanitized HTML; pasted content is sanitized too.
   * @param {HTMLElement} textEl - The `.cxd-text` element.
   * @param {string} panelId - The text panel id.
   * @returns {void}
   * @private
   */
  function setupTextEditing(textEl, panelId) {
    textEl.setAttribute('contenteditable', 'true');
    textEl.classList.add('cxb-editable');
    on(textEl, 'focus', function () { selectPanel(panelId); });
    on(textEl, 'click', function () { if (selectedId !== panelId) selectPanel(panelId); });
    // Remember the selection inside the editor so toolbar clicks (which blur it)
    // can restore it before applying a format command.
    on(textEl, 'keyup', saveTextSelection);
    on(textEl, 'mouseup', saveTextSelection);
    on(textEl, 'input', function () {
      saveTextSelection();
      // Persist without re-rendering (keeps the caret in place).
      commit(updatePanel(spec, panelId, { html: sanitizeHtml(textEl.innerHTML) }), false);
    });
    on(textEl, 'paste', function (ev) {
      ev.preventDefault();
      var cd = ev.clipboardData || (typeof window !== 'undefined' && window.clipboardData);
      var html = cd && (cd.getData('text/html') || '');
      var clean = html ? sanitizeHtml(html) : escapeTextHtml(cd ? cd.getData('text/plain') : '');
      if (document.execCommand) document.execCommand('insertHTML', false, clean);
    });
  }

  /** Save the current selection range if it's inside a text editor. @private */
  function saveTextSelection() {
    if (typeof window === 'undefined' || !window.getSelection) return;
    var sel = window.getSelection();
    if (sel && sel.rangeCount) savedTextRange = sel.getRangeAt(0);
  }

  /**
   * Build the text formatting toolbar (bold / italic / underline / colour /
   * size). Commands apply to the selected text element via execCommand.
   * @returns {HTMLElement} The toolbar.
   * @private
   */
  function buildTextFormatBar(panel) {
    var bar = el('span', 'cxb-fmt');
    function cmdBtn(label, cmd, styleCss) {
      var b = el('span', 'cxb-fmtbtn');
      b.textContent = label;
      if (styleCss) b.setAttribute('style', styleCss);
      b.setAttribute('title', cmd);
      // mousedown+preventDefault keeps the editor focused (selection intact).
      on(b, 'mousedown', function (ev) { ev.preventDefault(); execFormat(cmd); });
      return b;
    }
    // Text colour: the Word "A" icon over a bar showing the current colour.
    var color = colorControl(FONT_COLOR_ICON, 'Text colour', '#000000', function (value) {
      execFormat('foreColor', value);
    });

    // Grow / shrink font size (MS Word style): chevron up / down.
    var sizeUp = sizeBtn(CHEVRON_UP, +1, 'Increase font size');
    var sizeDown = sizeBtn(CHEVRON_DOWN, -1, 'Decrease font size');

    // Background (fill) for the whole text element — the Word highlighter icon;
    // defaults to the dashboard background so a new text element blends in.
    var bg = colorControl(HIGHLIGHT_ICON, 'Background colour', (panel && panel.bg) || dashboardColor(), function (value) {
      commit(updatePanel(spec, selectedId, { bg: value }), false);
      var cell = cellEls[selectedId];
      if (cell) { cell.classList.add('cxd-text-cell'); cell.style.background = value; }
    });

    var sup = cmdBtn('x²', 'superscript', 'font-size:15px');
    var sub = cmdBtn('x₂', 'subscript', 'font-size:15px');

    // Font family — the CanvasXpress web-safe set, applied to the selection.
    var fontSel = el('select', 'cxb-fmtfont');
    fontSel.setAttribute('title', 'Font family');
    CX_FONTS.forEach(function (f) {
      var o = document.createElement('option');
      o.value = f;
      o.textContent = f;
      o.style.fontFamily = f;
      fontSel.appendChild(o);
    });
    fontSel.value = 'Arial';
    on(fontSel, 'mousedown', function (ev) { ev.stopPropagation(); });
    on(fontSel, 'change', function () { execFormat('fontName', fontSel.value); });

    // Styles, grow/shrink size, super/subscript, font, then the colour controls.
    append(bar, [cmdBtn('B', 'bold', 'font-weight:700'), cmdBtn('I', 'italic', 'font-style:italic'),
      cmdBtn('U', 'underline', 'text-decoration:underline'),
      cmdBtn('S', 'strikeThrough', 'text-decoration:line-through'),
      sizeUp, sizeDown, sup, sub, fontSel, color, bg]);
    return bar;
  }

  /**
   * A font grow/shrink button. Steps the selection's HTML font size (1–7).
   * @param {string} iconSvg - Inline SVG chevron (trusted constant).
   * @param {number} delta - +1 to grow, -1 to shrink.
   * @param {string} title - Tooltip.
   * @returns {HTMLElement} The button.
   * @private
   */
  function sizeBtn(iconSvg, delta, title) {
    var b = el('span', 'cxb-fmtbtn cxb-fmtsizebtn');
    var a = el('span', 'cxb-fmtsizeA' + (delta < 0 ? ' cxb-fmtsizeA-small' : ''));
    a.textContent = 'A';
    var chev = el('span', 'cxb-fmtsizechev');
    chev.innerHTML = iconSvg;   // trusted constant SVG
    append(b, [a, chev]);
    b.setAttribute('title', title);
    on(b, 'mousedown', function (ev) { ev.preventDefault(); stepFontSize(delta); });
    return b;
  }

  /**
   * Grow/shrink the selected text's font size within the HTML 1–7 scale.
   * @param {number} delta - +1 or -1.
   * @returns {void}
   * @private
   */
  function stepFontSize(delta) {
    var cell = cellEls[selectedId];
    var textEl = cell && cell.querySelector('.cxd-text');
    if (!textEl || !document.execCommand) return;
    textEl.focus();
    if (savedTextRange && typeof window !== 'undefined' && window.getSelection) {
      var sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(savedTextRange);
    }
    // Step in pixels (x1.2 per click) with no legacy 1-7 ceiling: read the
    // selection's computed size, mark the selection via the legacy fontSize
    // command, then convert the generated <font size="7"> wrappers into
    // px-styled spans at the stepped size.
    var sel = typeof window !== 'undefined' && window.getSelection && window.getSelection();
    var node = sel && sel.anchorNode;
    var anchorEl = node && (node.nodeType === 1 ? node : node.parentNode);
    // When the selection wraps an element from outside (anchor = parent,
    // offset = child index — the shape our own re-selection produces), probe
    // the wrapped child, not the parent, or every step re-reads the base size.
    if (node && node.nodeType === 1 && sel.anchorOffset != null) {
      var wrapped = node.childNodes[sel.anchorOffset];
      if (wrapped && wrapped.nodeType === 1) anchorEl = wrapped;
    }
    var curPx = 16;
    if (anchorEl && anchorEl.ownerDocument && anchorEl.ownerDocument.defaultView) {
      curPx = parseFloat(anchorEl.ownerDocument.defaultView.getComputedStyle(anchorEl).fontSize) || 16;
    }
    var nextPx = Math.round(delta > 0 ? curPx * 1.2 : curPx / 1.2);
    nextPx = Math.max(8, Math.min(400, nextPx));
    document.execCommand('fontSize', false, '7');
    var wrappers = textEl.querySelectorAll('font[size="7"]');
    var spans = [];
    for (var i = 0; i < wrappers.length; i++) {
      var f = wrappers[i];
      var span = textEl.ownerDocument.createElement('span');
      span.style.fontSize = nextPx + 'px';
      while (f.firstChild) span.appendChild(f.firstChild);
      f.parentNode.replaceChild(span, f);
      spans.push(span);
    }
    // Re-select the converted spans — the old range pointed at the replaced
    // <font> nodes, and without this the next step would lose the selection.
    if (spans.length && sel) {
      var range = textEl.ownerDocument.createRange();
      range.setStartBefore(spans[0]);
      range.setEndAfter(spans[spans.length - 1]);
      sel.removeAllRanges();
      sel.addRange(range);
      savedTextRange = range;
    }
    saveTextSelection();
    commit(updatePanel(spec, selectedId, { html: sanitizeHtml(textEl.innerHTML) }), false);
  }

  /**
   * A labelled colour control: an icon glyph over a bar showing the current
   * colour, with the native colour picker overlaid transparently.
   * @param {string} iconSvg - Inline SVG icon markup (trusted constant).
   * @param {string} title - Tooltip.
   * @param {string} initial - Initial `#rrggbb` value.
   * @param {function(string): void} onColor - Called with the chosen colour.
   * @returns {HTMLElement} The control.
   * @private
   */
  function colorControl(iconSvg, title, initial, onColor) {
    var wrap = el('span', 'cxb-colorctl');
    wrap.setAttribute('title', title);
    var icon = el('span', 'cxb-colorctl-ic');
    icon.innerHTML = iconSvg;   // trusted constant SVG
    var barEl = el('span', 'cxb-colorctl-bar');
    barEl.style.background = initial;
    var input = el('input');
    input.type = 'color';
    input.className = 'cxb-colorctl-input';
    input.value = initial;
    on(input, 'change', function () { barEl.style.background = input.value; onColor(input.value); });
    append(wrap, [icon, barEl, input]);
    return wrap;
  }

  /**
   * The dashboard's background as a hex colour for a color input, or white.
   * @returns {string} A `#rrggbb` colour.
   * @private
   */
  function dashboardColor() {
    var b = spec.background;
    return (typeof b === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(b)) ? b : '#ffffff';
  }

  /**
   * Apply a formatting command to the selected text element, restoring the saved
   * selection first (a toolbar click may have blurred the editor).
   * @param {string} cmd - execCommand name.
   * @param {string} [value] - Command value.
   * @returns {void}
   * @private
   */
  function execFormat(cmd, value) {
    var cell = cellEls[selectedId];
    var textEl = cell && cell.querySelector('.cxd-text');
    if (!textEl || !document.execCommand) return;
    textEl.focus();
    if (savedTextRange && typeof window !== 'undefined' && window.getSelection) {
      var sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(savedTextRange);
    }
    document.execCommand(cmd, false, value == null ? undefined : value);
    saveTextSelection();
    commit(updatePanel(spec, selectedId, { html: sanitizeHtml(textEl.innerHTML) }), false);
  }

  /**
   * Make a panel cell a drop target: dropping a valid CanvasXpress file (CSV /
   * TSV / CanvasXpress JSON / PNG / …) loads it, stores it, and binds the panel
   * to it. No-op without a client (nowhere to persist).
   * @param {HTMLElement} cell - The panel cell element.
   * @param {string} panelId - The panel this cell belongs to.
   * @returns {void}
   * @private
   */
  function setupPanelDrop(cell, panelId) {
    if (!client || typeof client.uploadDataset !== 'function') return;
    function stopEv(ev) { ev.preventDefault(); ev.stopPropagation(); }
    // Capture phase so we intercept before CanvasXpress's own canvas drop.
    cell.addEventListener('dragenter', function (ev) { stopEv(ev); cell.classList.add('cxb-drop'); }, true);
    cell.addEventListener('dragover', function (ev) {
      stopEv(ev); if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy'; cell.classList.add('cxb-drop');
    }, true);
    cell.addEventListener('dragleave', function (ev) {
      stopEv(ev); if (!cell.contains(ev.relatedTarget)) cell.classList.remove('cxb-drop');
    }, true);
    cell.addEventListener('drop', function (ev) {
      stopEv(ev); cell.classList.remove('cxb-drop');
      var file = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0];
      if (file) { handlePanelDrop(panelId, ev, file); return; }
      // A dataset / database source dragged from the data list and dropped on an
      // existing panel creates a NEW panel from it (the cell's capture handler
      // stops the event reaching the document-level drop, so handle it here).
      handleSourceDrop(ev);
    }, true);
  }

  /**
   * Read a dropped CanvasXpress JSON's own `config` (a CX export is
   * `{data, config}`). Non-JSON files resolve to null (their config, if any,
   * comes from the parsed instance instead).
   * @param {File} file - The dropped file.
   * @param {function(object|null): void} done - Receives the file's config or null.
   * @returns {void}
   * @private
   */
  function readFileConfig(file, done) {
    var name = (file.name || '').toLowerCase();
    var looksJson = /\.(json|cx)$/.test(name) || (file.type || '').indexOf('json') >= 0;
    if (!looksJson || typeof FileReader === 'undefined') { done(null); return; }
    var reader = new FileReader();
    reader.onload = function () {
      var cfg = null;
      try {
        var obj = JSON.parse(reader.result);
        if (obj && obj.config && typeof obj.config === 'object') cfg = stripDerived(obj.config);
      } catch (e) { cfg = null; }
      done(cfg);
    };
    reader.onerror = function () { done(null); };
    reader.readAsText(file);
  }

  /**
   * Handle a file dropped on a panel: let CanvasXpress parse it (via the panel's
   * own instance), persist the loaded data to the store, and bind this panel to
   * the new dataset.
   * @param {string} panelId - The panel the file was dropped on.
   * @param {DataTransfer} dataTransfer - The drop's data transfer.
   * @param {File} file - The dropped file.
   * @returns {void}
   * @private
   */
  function handlePanelDrop(panelId, event, file) {
    var inst = instByPanel[panelId];
    if (!inst || typeof inst.loadFile !== 'function') return;
    var title = (file.name || 'dataset').replace(/\.[^.]+$/, '');
    setMsg('Loading “' + (file.name || 'file') + '” …');
    // Delimited text (CSV/TSV) uploads directly: the server keeps it a raw 2D
    // array, so CanvasXpress's own ingest (arrayToCX) runs on every render and
    // content auto-detection — e.g. an oncoprint gene × sample alteration
    // matrix — keeps working. The engine loadFile path below flattens the file
    // into a {y} object whose stored form bypasses that detection (a mutation
    // matrix then renders as a plain heatmap). JSON/PNG still need the engine
    // (CanvasXpress exports/PNGs only it can decode).
    if (/\.(csv|tsv|tab|txt)$/i.test(file.name || '')) {
      var finish = function (summary) {
        availableDatasets.push(summary);
        selectedId = panelId;
        useDataset(summary);
        loadDatasets();
        setMsg('Loaded “' + (summary.title || summary.id) + '”.');
      };
      if (/\.csv$/i.test(file.name)) {
        client.uploadDataset(file, { format: 'csv', title: title }).then(finish, showError);
      } else {
        file.text().then(function (text) {
          return client.uploadDataset(delimitedToCsv(text), { format: 'csv', title: title });
        }).then(finish, showError);
      }
      return;
    }
    // Read the file's own config first (CanvasXpress JSON = {data, config}); a
    // File stays valid across this async read, so we pass it to loadFile below.
    readFileConfig(file, function (fileConfig) {
      // loadFile(event, isFlag, callback, providedFile, asTable): CanvasXpress
      // parses the file (via providedFile) and hands the new instance back.
      inst.loadFile(event, false, function (newInstance) {
        var data = newInstance && newInstance.data;
        if (!data || !data.y) { showError('That file isn’t a dataset CanvasXpress can load.'); return; }
        // Prefer the file's explicit config; else fall back to the parsed
        // instance's non-default config. Associated so panels bound to this
        // dataset adopt it as their initial state.
        var config = fileConfig;
        if (!config) {
          try {
            if (typeof newInstance.getConfig === 'function') config = stripDerived(newInstance.getConfig() || {});
          } catch (e) { config = null; }
        }
        var opts = { format: 'cx', title: title };
        if (config && Object.keys(config).length) opts.config = config;
        client.uploadDataset({ y: data.y, x: data.x }, opts).then(function (summary) {
          availableDatasets.push(summary);   // selectable immediately (carries config)
          selectedId = panelId;              // bind + select the dropped panel
          useDataset(summary);               // create/reuse source, adopt config, re-render
          loadDatasets();                    // refresh the cached dataset list
          setMsg('Loaded “' + (summary.title || summary.id) + '”.');
        }, showError);
      }, file, false);
    });
  }

  /**
   * The "Title" checkbox: show or hide a panel's title bar (`panel.hideTitle`).
   * Shared by every panel type that has a title bar, so graph, filters, ggplot and
   * code panels all carry the same control.
   * @param {object} panel - The selected panel's definition.
   * @returns {HTMLElement} The labelled checkbox.
   * @private
   */
  function buildTitleToggle(panel) {
    var toggle = el('label', 'cxb-check');
    var checkbox = el('input');
    checkbox.type = 'checkbox';
    checkbox.checked = !panel.hideTitle;
    on(checkbox, 'change', function () {
      commit(updatePanel(spec, selectedId, { hideTitle: !checkbox.checked }), false);
      rerenderPanel(selectedId);   // adding/removing the title bar changes the DOM
    });
    var text = el('span');
    text.textContent = 'Title';
    toggle.appendChild(checkbox);
    toggle.appendChild(text);
    return toggle;
  }

  /**
   * The "Method" checkbox: show the auto-derived provenance method line as a
   * figure footer beneath a panel (`panel.provenance.show`; see provenance.js).
   * @param {object} panel - The selected panel's definition.
   * @returns {HTMLElement} The labelled checkbox.
   * @private
   */
  function buildMethodToggle(panel) {
    var toggle = el('label', 'cxb-check');
    var box = el('input');
    box.type = 'checkbox';
    box.checked = !!(panel.provenance && panel.provenance.show);
    box.setAttribute('title', 'Show how this panel was computed (method line) as a figure footer');
    on(box, 'change', function () {
      var provenance = {};
      for (var key in (panel.provenance || {})) {
        if (Object.prototype.hasOwnProperty.call(panel.provenance, key)) provenance[key] = panel.provenance[key];
      }
      provenance.show = box.checked;
      commit(updatePanel(spec, selectedId, { provenance: provenance }), false);
      rerenderPanel(selectedId);   // adding/removing the footer changes the DOM
    });
    var text = el('span');
    text.textContent = 'Method';
    toggle.appendChild(box);
    toggle.appendChild(text);
    return toggle;
  }

  /**
   * Render the selected panel's properties inline in the toolbar (label, title,
   * data source, delete). Empty when nothing is selected. Graph styling lives in
   * the per-panel ⚙ customizer, not here.
   * @returns {void}
   */
  function renderProps() {
    renderFlow();
    if (!propsGroup) return;
    propsGroup.innerHTML = '';
    var hasSelection = !!(selectedId && spec.panels[selectedId]);
    if (hasSelection) propsGroup.classList.add('cxb-props-active');
    else propsGroup.classList.remove('cxb-props-active');
    if (!hasSelection) {
      var hint = el('span', 'cxb-props-hint');
      hint.textContent = 'Select a panel to edit its title, data and options — or drag a dataset onto the canvas to add one.';
      propsGroup.appendChild(hint);
      return;
    }
    var panel = spec.panels[selectedId];
    var refs = Object.keys(spec.data || {});

    var titleLabel = el('span', 'cxb-tlabel');
    titleLabel.textContent = 'Panel';

    var titleField = el('input');
    titleField.type = 'text';
    titleField.className = 'cxb-tinput';
    titleField.value = panel.title || '';
    titleField.setAttribute('title', 'Panel title');
    on(titleField, 'input', function () {
      commit(updatePanel(spec, selectedId, { title: titleField.value }), false);
      updateCellTitle(selectedId, titleField.value);
    });

    // Text elements: edit inline (contenteditable); the toolbar hosts the
    // formatting controls (bold/italic/underline, colour, size) plus the
    // cell alignment fields.
    if (panel.type === 'text') {
      var textLabel = el('span', 'cxb-tlabel');
      textLabel.textContent = 'Text';
      append(propsGroup, [textLabel, buildTextFormatBar(panel)].concat(alignmentFields(panel)));
      return;
    }

    // Image elements: a URL or uploaded file, a fit mode, and alt text. Resize is
    // the cell's own handle (like any panel); alignment pins a cover/none image.
    if (panel.type === 'image') {
      renderImageProps(panel);
      return;
    }

    // Annotation-filter controls: label + data source + scope (samples /
    // variables) + annotation + widget style. One annotation per control.
    if (panel.type === 'control') {
      renderControlProps(panel, refs, titleField);
      return;
    }

    // ggplot panels are self-contained charts converted from R (ggplot.as.list):
    // their data and styling are baked into panel.spec, so there is no data
    // binding or graph config to edit here. The builder edits the title (above)
    // and alignment; the chart itself is re-authored in R and re-run through the
    // cxd-ggplot tool. Show a short read-only note instead of the graph UI.
    if (panel.type === 'ggplot') {
      var ggLabel = el('span', 'cxb-tlabel');
      ggLabel.textContent = 'ggplot';
      var ggNote = el('div', 'cxb-tlabel');
      ggNote.textContent = 'Converted from R (ggplot2); its data and styling are ' +
        'baked in. Open </> Code on the panel to edit the R and re-convert it.';
      // The "</> Code" recipe (R code + data) is on the panel's chrome toolbar,
      // same as the data-function panels — not duplicated here. No alignment
      // controls: the chart canvas fills the cell, so align/valign is a no-op.
      // Title and Method are the same controls every other panel has.
      append(propsGroup, [titleLabel, titleField, buildTitleToggle(panel), buildMethodToggle(panel), ggLabel, ggNote]);
      return;
    }

    // cxcode panels are self-contained too: a native CanvasXpress spec converted
    // from R `canvasXpress` code. Same read-only treatment as ggplot panels.
    if (panel.type === 'cxcode') {
      var cxLangLabel = panel.language === 'python' ? 'Python' : 'R';
      var cxPkgLabel = panel.language === 'python' ? 'canvasxpress' : 'canvasXpress';
      var cxLabel = el('span', 'cxb-tlabel');
      cxLabel.textContent = 'CanvasXpress (' + cxLangLabel + ')';
      var cxNote = el('div', 'cxb-tlabel');
      cxNote.textContent = 'Converted from ' + cxLangLabel + ' (' + cxPkgLabel +
        ' package); its data and styling are baked in. Open </> Code on the panel ' +
        'to edit the ' + cxLangLabel + ' and re-convert it.';
      // No alignment controls: the chart canvas fills the cell (align/valign no-op).
      // Title and Method are the same controls every other panel has.
      append(propsGroup, [titleLabel, titleField, buildTitleToggle(panel), buildMethodToggle(panel), cxLabel, cxNote]);
      return;
    }

    var dataLabel = el('span', 'cxb-tlabel');
    dataLabel.textContent = 'Data';

    var dsField = buildDataSelect(panel, refs);
    dsField.setAttribute('title', 'Data source');

    // A live (streaming) source adds its Window / Every settings after Data.
    var boundSource = panel.dataRef ? (spec.data || {})[panel.dataRef] : null;
    var liveFields = boundSource && boundSource.kind === 'live'
      ? buildLiveFields(panel.dataRef, boundSource) : [];

    // A checkbox to show/hide this panel's title bar.
    var titleToggle = buildTitleToggle(panel);

    // A Filters panel filters its data source's fields (auto-derived); it has
    // no graph, so no click-to-parameter wiring.
    if (panel.type === 'filters') {
      append(propsGroup, [titleLabel, titleField, dataLabel, dsField, titleToggle]);
      return;
    }

    // Chart-click cross-filter: when the dashboard declares parameters, a graph
    // panel can set one from the clicked mark, re-querying the panels bound to
    // sources that consume it.
    var crossFilter = [];
    var paramNames = Object.keys(spec.params || {});
    if (paramNames.length) {
      var clickLabel = el('span', 'cxb-tlabel');
      clickLabel.textContent = 'Click sets';
      var clickField = selectField([''].concat(paramNames), panel.clickParam || '', function (value) {
        commit(updatePanel(spec, selectedId, { clickParam: value }), false);
        rerenderPanel(selectedId);
      });
      clickField.setAttribute('title', 'Clicking a mark sets this parameter (cross-filter)');
      labelOptions(clickField, { '': '(no cross-filter)' });
      crossFilter = [clickLabel, clickField];
    }

    // Flip the panel between its chart and the data it draws (same as its ▦ tool).
    var previewBtn = button(isTableView(selectedId) ? '◧ Chart' : '▦ Table', function (ev) { toggleDataView(selectedId, ev); });
    previewBtn.setAttribute('title', 'Switch this chart between its canvas and its data table');

    // A checkbox to show the auto-derived provenance method line as a figure
    // footer beneath this panel (sets panel.provenance.show; see provenance.js).
    var methodToggle = buildMethodToggle(panel);

    // No Delete here — the panel frame already carries a × delete control.
    append(propsGroup, [titleLabel, titleField, dataLabel, dsField, previewBtn].concat(liveFields, crossFilter, [titleToggle, methodToggle]));
  }

  /**
   * How a source is described in the data-flow card: an icon, a label, and —
   * for a connectors database source ("…/connectors/api/data?source=NAME") —
   * its database source name (so the card can offer its SQL).
   * @param {string} ref - The source ref.
   * @returns {{icon: string, label: string, kind: string, dbName: (string|null)}} The description.
   * @private
   */
  function describeSource(ref) {
    var src = (spec.data || {})[ref] || {};
    var m = src.kind === 'connector' && typeof src.url === 'string'
      ? /\/connectors\/api\/data\?(?:.*&)?source=([^&]+)/.exec(src.url) : null;
    if (m) return { icon: '🗄', label: decodeURIComponent(m[1]), kind: 'database query', dbName: decodeURIComponent(m[1]) };
    if (src.kind === 'connector') return { icon: '🌐', label: ref, kind: 'web service ' + String(src.url || '').split('?')[0], dbName: null };
    if (src.kind === 'dataset') return { icon: '📄', label: src.id || ref, kind: 'stored dataset', dbName: null };
    if (src.kind === 'join') return { icon: '⋈', label: ref, kind: 'join of ' + src.left + ' + ' + src.right, dbName: null };
    if (src.kind === 'function') return { icon: 'ƒ', label: ref, kind: (src.language || '') + ' function', dbName: null };
    if (src.kind === 'live') return { icon: '📡', label: ref, kind: 'live stream', dbName: null };
    return { icon: '▦', label: ref, kind: 'inline data', dbName: null };
  }

  /**
   * The current value of a dashboard parameter: the live one (what a control
   * last set) when the dashboard is rendered, else the spec default.
   * @param {string} param - Parameter name.
   * @returns {*} The value.
   * @private
   */
  function currentParam(param) {
    var live = liveHandle && typeof liveHandle.getParams === 'function' ? liveHandle.getParams() : {};
    if (Object.prototype.hasOwnProperty.call(live, param)) return live[param];
    var def = (spec.params || {})[param];
    return def && typeof def === 'object' ? def.value : def;
  }

  /**
   * The wiring around a selected element, as chains of steps:
   * control → $param → source(s) → panel(s). For a param control: what it sets
   * and everything that reads it. For a graph panel: which controls feed its
   * source, or just its source when nothing does. Null when there is nothing
   * worth showing (plain inline data, text, images).
   * @param {string} panelId - The selected element.
   * @returns {(object|null)} `{steps: [...]}` for the card, or null.
   * @private
   */
  function flowFor(panelId) {
    var panels = spec.panels || {};
    var panel = panels[panelId];
    if (!panel) return null;
    var steps = [];
    function panelsOn(refs) {
      return Object.keys(panels).filter(function (id) {
        var p = panels[id];
        return p && p.type !== 'control' && p.type !== 'text' && p.type !== 'image' && refs.indexOf(p.dataRef) !== -1;
      });
    }
    function paramControls(param) {
      return Object.keys(panels).filter(function (id) {
        return panels[id] && panels[id].type === 'control' && panels[id].param === param;
      });
    }
    function readers(param) {
      return Object.keys(spec.data || {}).filter(function (ref) { return sourceUsesParam(spec.data[ref], param); });
    }
    if (panel.type === 'control') {
      if (panel.mode === 'param' && panel.param) {
        var refs = readers(panel.param);
        steps.push({ kind: 'control', ids: [panelId], choices: panel.optionsFrom && panel.optionsFrom.dataRef });
        steps.push({ kind: 'param', param: panel.param, verb: 'sets' });
        steps.push({ kind: 'sources', refs: refs, param: panel.param, verb: 'fills' });
        steps.push({ kind: 'panels', ids: panelsOn(refs), verb: 'feeds' });
        return { steps: steps };
      }
      if (panel.annotation) {
        steps.push({ kind: 'control', ids: [panelId] });
        steps.push({ kind: 'note', text: 'filters every panel whose data has the “' + panel.annotation + '” annotation', verb: 'then' });
        return { steps: steps };
      }
      return null;
    }
    if (panel.type === 'text' || panel.type === 'image' || !panel.dataRef) return null;
    var src = (spec.data || {})[panel.dataRef];
    var params = Object.keys(spec.params || {}).filter(function (p) { return sourceUsesParam(src, p); });
    var ctls = [];
    params.forEach(function (p) { paramControls(p).forEach(function (c) { if (ctls.indexOf(c) === -1) ctls.push(c); }); });
    var info = describeSource(panel.dataRef);
    if (!params.length && !info.dbName && (!src || src.kind === 'inline')) return null;
    if (ctls.length) steps.push({ kind: 'control', ids: ctls });
    params.forEach(function (p) { steps.push({ kind: 'param', param: p, verb: ctls.length ? 'sets' : 'uses' }); });
    steps.push({ kind: 'sources', refs: [panel.dataRef], param: params[0], verb: params.length ? 'fills' : '' });
    steps.push({ kind: 'panels', ids: [panelId], verb: 'feeds', current: panelId });
    return { steps: steps };
  }

  /**
   * Draw (or hide) the floating data-flow card for the current selection.
   * Every panel/control name is a link that selects it; a database source
   * offers "SQL" (via the host's describeConnectorSource) with its parameters
   * highlighted. Closing hides it until the selection changes.
   * @returns {void}
   * @private
   */
  function renderFlow() {
    if (!flowEl) return;
    // A close lasts only while that element stays selected.
    if (flowDismissedFor !== null && flowDismissedFor !== selectedId) flowDismissedFor = null;
    var flow = selectedId ? flowFor(selectedId) : null;
    if (!flow || flowDismissedFor === selectedId) {
      flowEl.style.display = 'none';
      flowEl.innerHTML = '';
      return;
    }
    flowEl.innerHTML = '';
    var head = el('div', 'cxb-flow-head');
    var title = el('span', 'cxb-flow-title');
    title.textContent = 'Data flow';
    var closeBtn = el('button', 'cxb-flow-close');
    closeBtn.type = 'button';
    closeBtn.textContent = '×';
    closeBtn.setAttribute('aria-label', 'Close data flow');
    on(closeBtn, 'click', function () { flowDismissedFor = selectedId; renderFlow(); });
    append(head, [title, closeBtn]);
    flowEl.appendChild(head);
    var panels = spec.panels || {};
    function panelLink(id, current) {
      var p = panels[id] || {};
      var a = el('button', 'cxb-flow-link' + (current ? ' cxb-flow-current' : ''));
      a.type = 'button';
      a.textContent = (p.type === 'control' ? '🎛 ' : '📊 ') + (p.title || id);
      a.setAttribute('title', current ? 'This panel' : 'Select this ' + (p.type === 'control' ? 'control' : 'panel'));
      on(a, 'click', function () { if (id !== selectedId) selectPanel(id); });
      return a;
    }
    flow.steps.forEach(function (step, i) {
      if (i > 0 && step.verb) {
        var arrow = el('div', 'cxb-flow-arrow');
        arrow.textContent = '↓ ' + step.verb;
        flowEl.appendChild(arrow);
      }
      var node = el('div', 'cxb-flow-node');
      if (step.kind === 'control' || step.kind === 'panels') {
        if (!step.ids.length) {
          node.textContent = step.kind === 'panels' ? '(no panel uses this source yet)' : '';
        }
        step.ids.forEach(function (id) { node.appendChild(panelLink(id, id === step.current)); });
        if (step.kind === 'control' && step.choices) {
          var c = describeSource(step.choices);
          var sub = el('div', 'cxb-flow-sub');
          sub.textContent = 'choices from ' + c.icon + ' ' + c.label;
          if (c.dbName) sub.appendChild(sqlLink(c.dbName, null));
          node.appendChild(sub);
        }
      } else if (step.kind === 'param') {
        var v = currentParam(step.param);
        node.className += ' cxb-flow-param';
        node.textContent = '$' + step.param + ' = ' + (v == null || v === '' ? '(any)' : String(v));
      } else if (step.kind === 'sources') {
        if (!step.refs.length) node.textContent = '(no data source reads $' + step.param + ' yet)';
        step.refs.forEach(function (ref) {
          var d = describeSource(ref);
          var line = el('div');
          var name = el('strong');
          name.textContent = d.icon + ' ' + d.label;
          var kind = el('span', 'cxb-flow-kind');
          kind.textContent = '  ' + d.kind;
          append(line, [name, kind]);
          if (d.dbName) line.appendChild(sqlLink(d.dbName, step.param));
          node.appendChild(line);
        });
      } else if (step.kind === 'note') {
        node.textContent = step.text;
      }
      flowEl.appendChild(node);
    });
    flowEl.style.display = '';
  }

  /**
   * A "SQL" link for a database source: fetches its query from the host and
   * shows it read-only, with `:param` bind parameters highlighted.
   * @param {string} name - The database source name.
   * @param {(string|null)} param - The parameter to emphasize, if any.
   * @returns {HTMLElement} The link.
   * @private
   */
  function sqlLink(name, param) {
    var a = el('button', 'cxb-flow-sql');
    a.type = 'button';
    a.textContent = 'SQL';
    a.setAttribute('title', 'Show the database query');
    if (typeof options.describeConnectorSource !== 'function') { a.style.display = 'none'; return a; }
    on(a, 'click', function () { showSourceSql(name, param); });
    return a;
  }

  /**
   * Modal with a database source's SQL, `:name` bind parameters highlighted
   * (they are filled from the dashboard parameter of the same name).
   * @param {string} name - Database source name.
   * @param {(string|null)} param - Parameter to mention in the note.
   * @returns {void}
   * @private
   */
  function showSourceSql(name, param) {
    var overlay = modalOverlay();
    var modal = el('div', 'cxb-modal cxb-modal-wide');
    var heading = el('h3', 'cxb-modal-title');
    heading.textContent = '🗄 ' + name + ' · database query';
    var note = el('div', 'cxb-save-note');
    note.textContent = 'Loading…';
    var pre = el('pre', 'cxb-flow-sqltext');
    var footer = el('div', 'cxb-modal-footer');
    function close() { if (overlay.parentNode) overlay.parentNode.removeChild(overlay); }
    append(footer, [button('Close', close)]);
    append(modal, [heading, note, pre, footer]);
    overlay.appendChild(modal);
    on(overlay, 'click', function (ev) { if (ev.target === overlay) close(); });
    (document.body || document.documentElement).appendChild(overlay);
    Promise.resolve(options.describeConnectorSource(name)).then(function (info) {
      var sql = info && info.sql ? String(info.sql) : '';
      if (!sql) { note.textContent = 'This source has no SQL to show (or you cannot view it).'; return; }
      var binds = [];
      sql.split(/(:[A-Za-z_]\w*)/).forEach(function (part) {
        if (/^:[A-Za-z_]\w*$/.test(part) && part !== '::') {
          var mk = el('mark');
          mk.textContent = part;
          pre.appendChild(mk);
          if (binds.indexOf(part.slice(1)) === -1) binds.push(part.slice(1));
        } else {
          pre.appendChild(document.createTextNode(part));
        }
      });
      note.textContent = binds.length
        ? 'Highlighted: ' + binds.map(function (b) { return ':' + b; }).join(', ') +
          ' — filled from the dashboard parameter' + (binds.length > 1 ? 's' : '') + ' of the same name' +
          (param ? ' (here $' + param + ', set by the control).' : '.')
        : 'This query takes no parameters.';
    }, function (err) {
      note.textContent = 'Could not load the query: ' + (err && err.message ? err.message : err);
    });
  }

  /**
   * Whether a panel's CanvasXpress instance is showing its own data table.
   * @param {string} panelId - The panel.
   * @returns {boolean} True in the table view.
   * @private
   */
  function isTableView(panelId) {
    var inst = instByPanel[panelId];
    return !!(inst && inst.view && inst.view !== 'canvas');
  }

  /**
   * Flip a panel's CanvasXpress instance between its canvas and its OWN data
   * table — the engine's view switch (changeView, what its toolbar "View table"
   * button does), so the table is the chart's real data, not a copy.
   * @param {string} panelId - The panel.
   * @param {Event} [ev] - The triggering event (passed to the engine).
   * @returns {void}
   * @private
   */
  function toggleDataView(panelId, ev) {
    var inst = instByPanel[panelId];
    if (!inst || typeof inst.changeView !== 'function') return;
    inst.changeView(ev || null, isTableView(panelId) ? 'canvas' : 'table');
    if (panelId === selectedId) renderProps();
  }


  /**
   * Toolbar properties for an image element: a URL field, an Upload button
   * (embeds a local file as a data: URI), a Fit selector (contain | cover | fill
   * | none | scale-down), Alt text, and the shared alignment fields (which pin a
   * cover/none image within its cell). Each change re-renders just this element.
   * Resizing is the cell's own handle — no separate control needed.
   * @param {object} panel - The selected image panel.
   * @returns {void}
   * @private
   */
  function renderImageProps(panel) {
    var urlLabel = el('span', 'cxb-tlabel');
    urlLabel.textContent = 'Image';

    var urlField = el('input');
    urlField.type = 'text';
    urlField.className = 'cxb-tinput';
    urlField.value = panel.src || '';
    urlField.setAttribute('placeholder', 'Image URL or upload →');
    urlField.setAttribute('title', 'Image URL or data: URI');
    on(urlField, 'input', function () {
      commit(updatePanel(spec, selectedId, { src: urlField.value }), false);
      rerenderPanel(selectedId);
    });

    // Upload: embed a local file as a data: URI so the dashboard stays
    // self-contained (no external host needed) and travels with the spec.
    var fileInput = el('input');
    fileInput.type = 'file';
    fileInput.accept = 'image/*';
    fileInput.style.display = 'none';
    on(fileInput, 'change', function () {
      var file = fileInput.files && fileInput.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () {
        commit(updatePanel(spec, selectedId, { src: String(reader.result) }), false);
        urlField.value = '';   // a data: URI is too long to show; the picture is the feedback
        rerenderPanel(selectedId);
      };
      reader.readAsDataURL(file);
    });
    var uploadBtn = button('Upload', function () { fileInput.click(); });
    uploadBtn.setAttribute('title', 'Embed a local image file');

    var fitField = selectField(['contain', 'cover', 'fill', 'none', 'scale-down'],
      panel.fit || 'contain', function (value) {
        commit(updatePanel(spec, selectedId, { fit: value }), false);
        rerenderPanel(selectedId);
      });
    fitField.setAttribute('title', 'How the image scales within its cell');
    labelOptions(fitField, {
      contain: 'Fit', cover: 'Fill & crop', fill: 'Stretch', none: 'Actual size', 'scale-down': 'Scale down'
    });

    var altField = el('input');
    altField.type = 'text';
    altField.className = 'cxb-tinput';
    altField.value = panel.alt || '';
    altField.setAttribute('placeholder', 'Alt text');
    altField.setAttribute('title', 'Alternative text (accessibility)');
    on(altField, 'input', function () {
      commit(updatePanel(spec, selectedId, { alt: altField.value }), false);
    });

    append(propsGroup, [urlLabel, urlField, uploadBtn, fileInput, fitField, altField]
      .concat(alignmentFields(panel)));
  }

  /**
   * Toolbar properties for an annotation-filter control: Label (+ show/hide
   * checkbox), Data, Annotation (enumerated from the bound dataset's metadata,
   * sample and variable annotations together — the compartment is detected
   * from the chosen name), and widget Style. Committing annotation/style
   * re-renders just this control so the live widget follows immediately.
   * @param {object} panel - The selected control panel.
   * @param {string[]} refs - Current spec data-source names.
   * @param {HTMLInputElement} titleField - The shared title input (as Label).
   * @returns {void}
   * @private
   */
  function renderControlProps(panel, refs, titleField) {
    var labelTag = el('span', 'cxb-tlabel');
    labelTag.textContent = 'Filter';
    titleField.style.width = '90px';   // compact: the whole row fits one line
    // Keep the live widget's inline label in step while typing.
    on(titleField, 'input', function () {
      var cell = cellEls[selectedId];
      var lbl = cell && cell.querySelector('.cxd-annctl-label');
      if (lbl) lbl.textContent = titleField.value;
    });

    // Whether the widget shows its label in the dashboard.
    var labelToggle = el('label', 'cxb-check');
    var labelCheck = el('input');
    labelCheck.type = 'checkbox';
    labelCheck.checked = !panel.hideTitle;
    on(labelCheck, 'change', function () {
      commit(updatePanel(spec, selectedId, { hideTitle: !labelCheck.checked }), false);
      rerenderPanel(selectedId);
    });
    var labelToggleText = el('span');
    labelToggleText.textContent = 'Title';
    labelToggle.appendChild(labelCheck);
    labelToggle.appendChild(labelToggleText);
    labelToggle.setAttribute('title', 'Show the filter title in the dashboard');

    var dataLabel = el('span', 'cxb-tlabel');
    dataLabel.textContent = 'Data';
    var dsField = buildDataSelect(panel, refs);
    dsField.setAttribute('title', 'Data source');

    // Annotation names from BOTH compartments; choosing one detects whether it
    // is a sample ('x') or variable ('z') annotation — no Scope field needed.
    var COMP_OPT = ':';   // option value = compartment + ':' + name
    var annField = el('select');
    annField.setAttribute('title', 'Annotation');
    var placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = panel.dataRef ? '(choose annotation)' : '(bind data first)';
    annField.appendChild(placeholder);
    var currentValue = (panel.compartment || 'x') + COMP_OPT + panel.annotation;
    if (panel.annotation) {
      // Show the current pick immediately; the resolved list replaces it below.
      var cur = document.createElement('option');
      cur.value = currentValue;
      cur.textContent = panel.annotation;
      annField.appendChild(cur);
      annField.value = currentValue;
    }
    var editingId = selectedId;
    function fillAnnotations(data) {
      if (selectedId !== editingId) return;   // selection moved on
      var xNames = annotationNames(data, 'x');
      var zNames = annotationNames(data, 'z');
      while (annField.options.length > 1) annField.remove(1);
      if (!xNames.length && !zNames.length) placeholder.textContent = '(no annotations)';
      function addNames(names, comp, host) {
        names.forEach(function (name) {
          var o = document.createElement('option');
          o.value = comp + COMP_OPT + name;
          o.textContent = name;
          host.appendChild(o);
        });
      }
      if (xNames.length && zNames.length) {
        // Both kinds present: group them so same-named annotations stay distinct.
        var gx = document.createElement('optgroup');
        gx.label = 'Samples';
        addNames(xNames, 'x', gx);
        annField.appendChild(gx);
        var gz = document.createElement('optgroup');
        gz.label = 'Variables';
        addNames(zNames, 'z', gz);
        annField.appendChild(gz);
      } else {
        addNames(xNames, 'x', annField);
        addNames(zNames, 'z', annField);
      }
      var have = xNames.indexOf(panel.annotation) >= 0 || zNames.indexOf(panel.annotation) >= 0;
      annField.value = have ? currentValue : '';
      if (annField.value !== currentValue && have) {
        // The stored compartment didn't match where the name actually lives —
        // select by detected compartment instead.
        annField.value = (xNames.indexOf(panel.annotation) >= 0 ? 'x' : 'z') + COMP_OPT + panel.annotation;
      }
    }
    if (panel.dataRef) {
      // Prefer the metadata a live panel bound to the same source already
      // holds — no refetch, and it works even when the source can't be
      // re-resolved right now. Fall back to resolving through the data store.
      var liveData = null;
      Object.keys(instByPanel).some(function (id) {
        var p = spec.panels[id];
        var inst = instByPanel[id];
        if (p && p.dataRef === panel.dataRef && inst && inst.data) { liveData = inst.data; return true; }
        return false;
      });
      if (liveData) {
        fillAnnotations(liveData);
      } else if (liveHandle && liveHandle.store) {
        liveHandle.store.resolve(panel.dataRef, (spec.data || {})[panel.dataRef]).then(fillAnnotations,
          function (err) {
            if (selectedId !== editingId) return;
            placeholder.textContent = '(data failed: ' + (err && err.message || err) + ')';
          });
      }
    }
    on(annField, 'change', function () {
      var v = annField.value;
      var sep = v.indexOf(COMP_OPT);
      var comp = sep > 0 ? v.slice(0, sep) : 'x';
      var name = sep > 0 ? v.slice(sep + 1) : '';
      commit(updatePanel(spec, selectedId, { compartment: comp, annotation: name }), false);
      rerenderPanel(selectedId);
    });

    var styleField = selectField(['auto', 'dropdown', 'radio', 'buttons'], panel.style || 'auto', function (value) {
      commit(updatePanel(spec, selectedId, { style: value }), false);
      rerenderPanel(selectedId);
    });
    styleField.setAttribute('title', 'Widget style');
    labelOptions(styleField, { auto: 'Auto', dropdown: 'Dropdown', radio: 'Radio', buttons: 'Buttons' });

    var annLabel = el('span', 'cxb-tlabel');
    annLabel.textContent = 'Annotation';
    var styleLabel = el('span', 'cxb-tlabel');
    styleLabel.textContent = 'Style';

    // Mode: filter the page (client-side, default) vs write a parameter that
    // re-queries a data source and refreshes the bound panels (live data).
    var mode = panel.mode === 'param' ? 'param' : 'filter';
    var modeLabel = el('span', 'cxb-tlabel');
    modeLabel.textContent = 'Action';
    var modeField = selectField(['filter', 'param'], mode, function (value) {
      commit(updatePanel(spec, selectedId, { mode: value }), false);
      renderProps();          // swap the field set for the chosen mode
      rerenderPanel(selectedId);
    });
    modeField.setAttribute('title', 'Filter this page, or query a data source');
    labelOptions(modeField, { filter: 'Filter page', param: 'Query source' });

    if (mode !== 'param') {
      // The show-title checkbox goes LAST, mirroring the Panel props row.
      append(propsGroup, [labelTag, titleField, modeLabel, modeField, dataLabel, dsField,
        annLabel, annField, styleLabel, styleField]
        .concat(alignmentFields(panel), [labelToggle]));
    } else {
      append(propsGroup, [labelTag, titleField, modeLabel, modeField]
        .concat(paramControlFields(panel, refs, styleField))
        .concat(alignmentFields(panel), [labelToggle]));
    }
  }

  /**
   * The extra property fields for a `mode:"param"` control: the parameter name,
   * the choice source (a static list or another dataset's values), and the
   * "applies to" wiring that writes `$param` into a target source's query.
   * @param {object} panel - The selected control panel.
   * @param {string[]} refs - Current spec data-source names.
   * @param {HTMLElement} styleField - The shared widget-style select.
   * @returns {HTMLElement[]} Fields to append to the props row.
   * @private
   */
  function paramControlFields(panel, refs, styleField) {
    var out = [];

    // Parameter name — declared in spec.params so a source query can read it.
    var paramLabel = el('span', 'cxb-tlabel');
    paramLabel.textContent = 'Param';
    var paramField = el('input');
    paramField.type = 'text';
    paramField.value = panel.param || '';
    paramField.setAttribute('placeholder', 'e.g. region');
    paramField.setAttribute('title', 'Parameter name (shared with the source query)');
    paramField.style.width = '90px';
    on(paramField, 'change', function () {
      var name = paramField.value.trim();
      var next = spec;
      if (name) next = setParam(next, name, (spec.params && spec.params[name]) || { value: null });
      next = updatePanel(next, selectedId, { param: name });
      commit(next, false);
      rerenderPanel(selectedId);
    });
    out.push(paramLabel, paramField);

    // A search-style control takes free text, so it has no choice list — skip the
    // Choices fields for it and go straight to the query wiring.
    var isSearch = panel.style === 'search';

    // Choices: a static list, or another dataset's distinct values.
    var usesFrom = panel.optionsFrom != null;
    if (!isSearch) {
    var choiceLabel = el('span', 'cxb-tlabel');
    choiceLabel.textContent = 'Choices';
    var choiceField = selectField(['static', 'from'], usesFrom ? 'from' : 'static', function (value) {
      var next;
      if (value === 'from') next = updatePanel(spec, selectedId, { optionsFrom: { dataRef: refs[0] || '' } });
      else next = updatePanel(spec, selectedId, { options: [], optionsFrom: null });
      commit(next, false);
      renderProps();
      rerenderPanel(selectedId);
    });
    choiceField.setAttribute('title', 'Where the control gets its choices');
    labelOptions(choiceField, { static: 'Static list', from: 'From data' });
    out.push(choiceLabel, choiceField);

    if (!usesFrom) {
      var listField = el('input');
      listField.type = 'text';
      listField.value = (panel.options || []).join(', ');
      listField.setAttribute('placeholder', 'EMEA, APAC, AMER');
      listField.setAttribute('title', 'Comma-separated choices (an "All" entry is added automatically)');
      listField.style.width = '160px';
      on(listField, 'change', function () {
        var options = listField.value.split(',').map(function (s) { return s.trim(); })
          .filter(function (s) { return s.length; });
        commit(updatePanel(spec, selectedId, { options: options }), false);
        rerenderPanel(selectedId);
      });
      out.push(listField);
    } else {
      var from = panel.optionsFrom || {};
      var fromSrc = selectField(refs, from.dataRef || refs[0] || '', function (value) {
        commit(updatePanel(spec, selectedId, { optionsFrom: mergeInto(panel.optionsFrom, { dataRef: value }) }), false);
        rerenderPanel(selectedId);
      });
      fromSrc.setAttribute('title', 'Dataset supplying the choices');
      var fromAnn = el('input');
      fromAnn.type = 'text';
      fromAnn.value = from.annotation || '';
      fromAnn.setAttribute('placeholder', 'field');
      fromAnn.setAttribute('title', 'Annotation/field whose values become the choices');
      fromAnn.style.width = '90px';
      on(fromAnn, 'change', function () {
        commit(updatePanel(spec, selectedId, { optionsFrom: mergeInto(panel.optionsFrom, { annotation: fromAnn.value.trim() }) }), false);
        rerenderPanel(selectedId);
      });
      out.push(fromSrc, fromAnn);
    }
    }   // end if (!isSearch)

    // Applies to: which source gets `$param` written into which query field.
    var binding = findParamBinding(spec, panel.param);
    var appliesLabel = el('span', 'cxb-tlabel');
    appliesLabel.textContent = 'Query';
    var targetField = selectField([''].concat(refs), binding ? binding.ref : '', function (value) {
      rewireParamBinding(value, fieldField.value.trim());
    });
    targetField.setAttribute('title', 'Data source this control queries');
    labelOptions(targetField, { '': '(none)' });
    var fieldField = el('input');
    fieldField.type = 'text';
    fieldField.value = binding ? binding.field : '';
    fieldField.setAttribute('placeholder', 'field');
    fieldField.setAttribute('title', 'Backend query field the parameter fills');
    fieldField.style.width = '90px';
    on(fieldField, 'change', function () { rewireParamBinding(targetField.value, fieldField.value.trim()); });
    out.push(appliesLabel, targetField, fieldField);

    // Param controls support an extra 'search' style (a debounced free-text box)
    // that the shared filter style select does not, so build a dedicated one.
    var styleLabel2 = el('span', 'cxb-tlabel');
    styleLabel2.textContent = 'Style';
    var paramStyleField = selectField(['auto', 'dropdown', 'radio', 'buttons', 'search'],
      panel.style || 'auto', function (value) {
        commit(updatePanel(spec, selectedId, { style: value }), false);
        renderProps();     // search hides the choice fields; others show them
        rerenderPanel(selectedId);
      });
    paramStyleField.setAttribute('title', 'Widget style');
    labelOptions(paramStyleField, { auto: 'Auto', dropdown: 'Dropdown', radio: 'Radio', buttons: 'Buttons', search: 'Search box' });
    out.push(styleLabel2, paramStyleField);
    return out;
  }

  /**
   * Rewire the "applies to" query binding for the selected param control: clear
   * any existing `$param` entries, then (when both target and field are given)
   * write the token into the chosen source's query.
   * @param {string} target - Target data-source ref (or '' to unbind).
   * @param {string} field - Backend query field name.
   * @returns {void}
   * @private
   */
  function rewireParamBinding(target, field) {
    var param = spec.panels[selectedId] && spec.panels[selectedId].param;
    if (!param) return;
    var next = clearParamBindings(spec, param);
    if (target && field) next = setSourceQuery(next, target, field, '$' + param);
    commit(next, false);
    rerenderPanel(selectedId);
  }

  /**
   * Find which data source consumes a parameter, and via which query field.
   * @param {object} spec - The dashboard spec.
   * @param {string} param - The parameter name.
   * @returns {?{ref: string, field: string}} The binding, or null if unbound.
   * @private
   */
  function findParamBinding(spec, param) {
    if (!param) return null;
    var token = '$' + param;
    var sources = spec.data || {};
    var found = null;
    Object.keys(sources).some(function (ref) {
      var query = sources[ref] && sources[ref].query;
      if (!query) return false;
      return Object.keys(query).some(function (field) {
        if (query[field] === token) { found = { ref: ref, field: field }; return true; }
        return false;
      });
    });
    return found;
  }

  /**
   * Remove every query entry (across all sources) that references `$param`.
   * @param {object} spec - The dashboard spec.
   * @param {string} param - The parameter name.
   * @returns {object} A new spec with those bindings cleared.
   * @private
   */
  function clearParamBindings(spec, param) {
    var token = '$' + param;
    var next = spec;
    var sources = spec.data || {};
    Object.keys(sources).forEach(function (ref) {
      var query = sources[ref] && sources[ref].query;
      if (!query) return;
      Object.keys(query).forEach(function (field) {
        if (query[field] === token) next = setSourceQuery(next, ref, field, null);
      });
    });
    return next;
  }

  /**
   * Shallow-merge patch keys onto a copy of an object (or a fresh one).
   * @param {?object} base - The object to extend (may be null).
   * @param {object} patch - Keys to set.
   * @returns {object} The merged object.
   * @private
   */
  function mergeInto(base, patch) {
    var out = {};
    if (base) for (var k in base) if (Object.prototype.hasOwnProperty.call(base, k)) out[k] = base[k];
    for (var p in patch) if (Object.prototype.hasOwnProperty.call(patch, p)) out[p] = patch[p];
    return out;
  }

  /**
   * The Align (left/center/right) + Baseline (top/middle/bottom) fields shared
   * by text and control props — they position the content within its grid
   * cell. Committing re-renders just the selected element.
   * @param {object} panel - The selected panel (reads `align`, `valign`).
   * @returns {HTMLElement[]} Label + select pairs to append to the props row.
   * @private
   */
  function alignmentFields(panel) {
    var alignLabel = el('span', 'cxb-tlabel');
    alignLabel.textContent = 'Align';
    var alignField = selectField(['left', 'center', 'right'], panel.align || 'left', function (value) {
      commit(updatePanel(spec, selectedId, { align: value }), false);
      rerenderPanel(selectedId);
    });
    alignField.setAttribute('title', 'Horizontal alignment in the cell');
    labelOptions(alignField, { left: 'Left', center: 'Center', right: 'Right' });

    var valignField = selectField(['top', 'middle', 'bottom'], panel.valign || 'top', function (value) {
      commit(updatePanel(spec, selectedId, { valign: value }), false);
      rerenderPanel(selectedId);
    });
    valignField.setAttribute('title', 'Vertical alignment (baseline) in the cell');
    labelOptions(valignField, { top: 'Top', middle: 'Middle', bottom: 'Bottom' });
    // One label for both axes keeps the control props row on a single line.
    return [alignLabel, alignField, valignField];
  }

  // Sentinel prefix marking a "use a stored dataset" option (vs a spec ref).
  var STORE_OPT = ' ds:';
  // Sentinel prefix marking a "use a database/connector source" option.
  var CONN_OPT = ' cx:';
  var LIVE_OPT = ' cx-live:';

  /**
   * Build the panel Data dropdown. Every dataset from the store is directly
   * usable (no "add" step): picking one binds the panel to it, transparently
   * reusing or creating the underlying spec source. Inline/connector sources the
   * dashboard already defines stay listed as their own options.
   * @param {object} panel - The selected panel.
   * @param {string[]} refs - Current spec data-source names.
   * @returns {HTMLSelectElement} The configured <select>.
   * @private
   */
  function buildDataSelect(panel, refs) {
    var doc = container.ownerDocument || document;
    var select = el('select');

    function addOption(value, label) {
      var o = doc.createElement('option');
      o.value = value;
      o.textContent = label;
      select.appendChild(o);
      return o;
    }

    addOption('', '(none)');

    // Non-dataset sources (inline JSON / connector) remain named options.
    refs.forEach(function (ref) {
      var src = (spec.data || {})[ref];
      if (!src || src.kind !== 'dataset') addOption(ref, ref);
    });

    // Every stored dataset, directly usable — unless the host UI owns the
    // dataset roster (limitDatasetsToSpec), in which case only datasets the
    // spec declares as sources are offered.
    var declared = null;
    if (limitDatasetsToSpec) {
      declared = {};
      refs.forEach(function (ref) {
        var src = (spec.data || {})[ref];
        if (src && src.kind === 'dataset' && src.id) declared[src.id] = true;
      });
    }
    availableDatasets.forEach(function (d, i) {
      if (declared && !declared[d.id]) return;
      addOption(STORE_OPT + i, (d.title || d.id) + (d.store ? '  (' + d.store + ')' : ''));
    });

    // Database/connector sources the host exposes (e.g. per-user
    // canvasxpress-connectors sources) — picking one binds the panel to a
    // live-querying connector source.
    availableConnectors.forEach(function (c, i) {
      addOption(CONN_OPT + i, '\u{1F5C4} ' + (c.title || c.name));
    });

    // Live (streaming) sources the host exposes — picking one binds the panel
    // to a kind:"live" source that pushes new samples as they happen.
    availableLiveSources.forEach(function (s, i) {
      addOption(LIVE_OPT + i, '\u{1F4E1} ' + (s.title || s.name));
    });

    // Reflect the panel's current binding as the selected option.
    var current = '';
    var curSrc = panel.dataRef ? (spec.data || {})[panel.dataRef] : null;
    if (curSrc && curSrc.kind === 'dataset' && curSrc.id) {
      var idx = indexOfDataset(curSrc.id);
      if (idx >= 0) {
        current = STORE_OPT + idx;
      } else {
        addOption(panel.dataRef, curSrc.id);   // dataset not loaded yet
        current = panel.dataRef;
      }
    } else if (curSrc && curSrc.kind === 'connector') {
      var ci = -1;
      availableConnectors.forEach(function (c, i) { if (ci < 0 && sameConnectorUrl(c.url, curSrc.url)) ci = i; });
      current = ci >= 0 ? CONN_OPT + ci : panel.dataRef;
      if (ci >= 0) {
        // Remove the duplicate plain-ref option (the connector row covers it).
        for (var oi = select.options.length - 1; oi >= 0; oi--) {
          if (select.options[oi].value === panel.dataRef) select.remove(oi);
        }
      }
    } else if (curSrc && curSrc.kind === 'live') {
      // Match on the stream path: the query carries per-dashboard settings
      // (e.g. the interval), which must not make the stream look unlisted.
      var li = -1;
      availableLiveSources.forEach(function (s, i) {
        if (li < 0 && liveStreamPath(s.url) === liveStreamPath(curSrc.url)) li = i;
      });
      current = li >= 0 ? LIVE_OPT + li : panel.dataRef;
      if (li >= 0) {
        for (var lo = select.options.length - 1; lo >= 0; lo--) {
          if (select.options[lo].value === panel.dataRef) select.remove(lo);
        }
      }
    } else if (curSrc) {
      current = panel.dataRef;   // inline
    }
    select.value = current;

    on(select, 'change', function () {
      var v = select.value;
      if (v.indexOf(STORE_OPT) === 0) {
        var d = availableDatasets[parseInt(v.slice(STORE_OPT.length), 10)];
        if (d) useDataset(d); else renderProps();
        return;
      }
      if (v.indexOf(CONN_OPT) === 0) {
        var c = availableConnectors[parseInt(v.slice(CONN_OPT.length), 10)];
        if (c) useConnectorSource(c); else renderProps();
        return;
      }
      if (v.indexOf(LIVE_OPT) === 0) {
        var s = availableLiveSources[parseInt(v.slice(LIVE_OPT.length), 10)];
        if (s) useLiveSource(s); else renderProps();
        return;
      }
      // Changing the source re-instantiates this panel's graph.
      commit(updatePanel(spec, selectedId, { dataRef: v || undefined }), false);
      rerenderPanel(selectedId);
    });
    return select;
  }

  /**
   * Index of a dataset by id in the loaded list, or -1.
   * @param {string} id - Dataset id.
   * @returns {number} Index or -1.
   * @private
   */
  function indexOfDataset(id) {
    for (var i = 0; i < availableDatasets.length; i++) {
      if (availableDatasets[i].id === id) return i;
    }
    return -1;
  }

  /**
   * Bind the selected panel to a stored dataset, reusing a source that already
   * points at it or creating one transparently.
   * @param {object} dataset - A dataset summary ({id, title, store}).
   * @returns {void}
   * @private
   */
  function useDataset(dataset) {
    var existing = spec.data || {};
    var name = null;
    Object.keys(existing).forEach(function (ref) {
      var srcx = existing[ref];
      if (!name && srcx && srcx.kind === 'dataset' && srcx.id === dataset.id) name = ref;
    });
    var next = spec;
    if (!name) {
      name = uniqueSourceName(dataset.id);
      var source = { kind: 'dataset', id: dataset.id };
      if (dataset.store) source.store = dataset.store;
      next = setDataSource(spec, name, source);
    }
    next = updatePanel(next, selectedId, { dataRef: name });
    // If the dataset carries an associated config, adopt it as the panel's
    // initial state (a deep copy so the shared dataset config isn't mutated).
    var adoptedConfig = dataset.config && Object.keys(dataset.config).length;
    if (adoptedConfig) {
      next = updatePanel(next, selectedId, { config: JSON.parse(JSON.stringify(dataset.config)) });
    }
    commit(next, false);
    // The rebuild path folds each live instance's config back into the spec
    // (syncLiveConfigs). Drop this panel's stale instance so that fold doesn't
    // clobber the config we just adopted from the dataset.
    if (adoptedConfig) delete instByPanel[selectedId];
    rerenderPanel(selectedId);
    renderProps();
  }

  /**
   * Create a NEW panel bound to a stored dataset (unlike {@link useDataset},
   * which rebinds the selected panel). The chart type is auto-picked: the
   * dataset's associated config if it carries one, else {@link suggestPanelType}
   * over the fetched data for a recognised scientific shape
   * (Heatmap/Oncoprint/Kaplan-Meier/Manhattan/Volcano), else a default Bar. Used
   * by the drag-a-dataset-onto-the-canvas gesture ({@link setupDatasetDrop}) and
   * exposed on the handle as `createPanelFromDataset`.
   * @param {object} info - Dataset summary `{id, title?, store?, config?}`.
   * @returns {void}
   * @private
   */
  function createPanelFromDataset(info) {
    if (!info || !info.id) return;
    // Reuse a dataset source already declared for this id, else add one.
    var existing = spec.data || {};
    var ref = null;
    Object.keys(existing).forEach(function (r) {
      var srcx = existing[r];
      if (!ref && srcx && srcx.kind === 'dataset' && srcx.id === info.id) ref = r;
    });
    var newSource = false;
    var next = spec;
    if (!ref) {
      ref = uniqueSourceName(info.id);
      var source = { kind: 'dataset', id: info.id };
      if (info.store) source.store = info.store;
      next = setDataSource(spec, ref, source);
      newSource = true;
    }
    var id = uniquePanelId(next);
    var title = info.title || info.id;
    var DEFAULT_CFG = { graphType: 'Bar', graphOrientation: 'vertical', title: false };

    // Place the panel full-height at half width, select it, and insert it
    // incrementally when possible (a brand-new source needs a full rebuild so
    // the live render learns it).
    function place(config) {
      commit(addPanel(next, { id: id, title: title, dataRef: ref, w: 6, h: 12, config: config }), false);
      selectedId = id;
      if (newSource || !(liveHandle && liveHandle.addPanel && gridEl)) {
        syncLiveConfigs();
        rebuild();
      } else {
        lastRender = liveHandle.addPanel(itemFor(id), spec.panels[id], spec.layout.items).then(function () { renderProps(); });
      }
    }

    // A dataset that carries its own config wins — it is the author's chosen
    // chart (useDataset adopts it the same way when rebinding a panel).
    if (info.config && Object.keys(info.config).length) {
      place(Object.assign({ title: false }, JSON.parse(JSON.stringify(info.config))));
      return;
    }
    // No config and no way to read the data: fall back to a Bar.
    if (!client || typeof client.getDataset !== 'function') { place(DEFAULT_CFG); return; }
    // Fetch the data and let the shape detector pick the chart (same engine the
    // "+ Panel" wizard's "this looks like …" hint uses). Best-effort: any
    // failure falls back to a Bar.
    setMsg('Adding “' + title + '” …');
    client.getDataset(info.id, { store: info.store }).then(function (data) {
      var hit = data ? suggestPanelType(data) : null;
      var cfg = DEFAULT_CFG;
      if (hit && hit.graphType) {
        try { cfg = buildScientificConfig(hit.graphType, {}, { title: false }, data); }
        catch (e) { cfg = { graphType: hit.graphType, title: false }; }
      }
      place(cfg);
      setMsg('');
    }, function () { place(DEFAULT_CFG); setMsg(''); });
  }

  /**
   * Create a NEW panel bound to a database (connector) source dragged from the
   * host's data list. Reuses a connector source already pointing at the same URL
   * or adds one, then adds a default Bar panel (the connector's data is resolved
   * at render time, so no shape detection here — change the chart via the ⚙
   * customizer). Companion to {@link createPanelFromDataset}.
   * @param {object} info - Connector descriptor `{name?, url}`.
   * @returns {void}
   * @private
   */
  function createPanelFromConnector(info) {
    if (!info || !info.url) return;
    var existing = spec.data || {};
    var ref = null;
    Object.keys(existing).forEach(function (r) {
      var srcx = existing[r];
      if (!ref && srcx && srcx.kind === 'connector' && sameConnectorUrl(srcx.url, info.url)) ref = r;
    });
    var newSource = false;
    var next = spec;
    if (!ref) {
      ref = uniqueSourceName(info.name || 'database');
      next = setDataSource(spec, ref, { kind: 'connector', url: info.url });
      newSource = true;
    }
    var id = uniquePanelId(next);
    commit(addPanel(next, { id: id, title: info.name || ref, dataRef: ref, w: 6, h: 12,
      config: { graphType: 'Bar', graphOrientation: 'vertical', title: false } }), false);
    selectedId = id;
    if (newSource || !(liveHandle && liveHandle.addPanel && gridEl)) {
      syncLiveConfigs();
      rebuild();
    } else {
      lastRender = liveHandle.addPanel(itemFor(id), spec.panels[id], spec.layout.items).then(function () { renderProps(); });
    }
  }

  /**
   * Wire the stage as a drop target for a dataset dragged from the host's data
   * list: dropping one on empty canvas creates a new panel via
   * {@link createPanelFromDataset}. Only reacts to the DATASET_DND_MIME payload,
   * so panel moves and per-panel file drops ({@link setupPanelDrop}) are
   * untouched. A dataset dropped on an existing panel cell is handled there.
   *
   * Listeners go on the DOCUMENT (capture phase), not the builder root: an empty
   * dashboard's root collapses to the toolbar height (~28px), so the large area
   * the user actually drops a dataset onto belongs to the HOST page's layout
   * (the view/main containers that hold #builder-host), which the builder does
   * not own. Document capture catches the drop wherever it lands; the strict
   * DATASET_DND_MIME gate keeps every other drag (files, panel moves) untouched,
   * and the root.isConnected guard stops us firing after the builder is torn
   * down. The highlight class still goes on the builder root.
   * @param {HTMLElement} builderRoot - The builder root element (`.cxb`).
   * @returns {void}
   * @private
   */
  function setupDatasetDrop(builderRoot) {
    var doc = builderRoot.ownerDocument || document;
    function hasType(ev, mime) {
      var types = ev.dataTransfer && ev.dataTransfer.types;
      if (!types) return false;
      // DOMStringList (.contains) in some browsers, a plain array in others.
      return types.contains ? types.contains(mime)
        : Array.prototype.indexOf.call(types, mime) >= 0;
    }
    function hasPayload(ev) { return hasType(ev, DATASET_DND_MIME) || hasType(ev, CONNECTOR_DND_MIME); }
    // Only react while this builder is still in the page (document listeners
    // outlive a destroyed builder otherwise).
    function live(ev) { return builderRoot.isConnected && hasPayload(ev); }
    doc.addEventListener('dragover', function (ev) {
      if (!live(ev)) return;                    // leave file / panel-move drags alone
      ev.preventDefault();                       // required or the browser rejects the drop
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
      builderRoot.classList.add('cxb-dataset-drop');
    }, true);
    doc.addEventListener('dragleave', function (ev) {
      // relatedTarget is null when the pointer leaves the window entirely.
      if (builderRoot.isConnected && !ev.relatedTarget) builderRoot.classList.remove('cxb-dataset-drop');
    }, true);
    doc.addEventListener('drop', function (ev) {
      if (!live(ev)) return;
      ev.preventDefault();
      builderRoot.classList.remove('cxb-dataset-drop');
      handleSourceDrop(ev);
    }, true);
  }

  /**
   * Route a dataset/connector drag drop to the matching panel-creator.
   * @param {DragEvent} ev - The drop event.
   * @returns {boolean} True when a payload was recognised and handled.
   * @private
   */
  function handleSourceDrop(ev) {
    var dt = ev.dataTransfer;
    if (!dt || !dt.getData) return false;
    var ds = dt.getData(DATASET_DND_MIME);
    if (ds) { try { createPanelFromDataset(JSON.parse(ds)); return true; } catch (e) { return false; } }
    var cs = dt.getData(CONNECTOR_DND_MIME);
    if (cs) { try { createPanelFromConnector(JSON.parse(cs)); return true; } catch (e) { return false; } }
    return false;
  }

  /**
   * Bind the selected panel to a database/connector source, reusing a spec
   * source that already points at its URL or creating one transparently.
   * @param {object} connector - `{name, url}` from options.listConnectorSources.
   * @returns {void}
   * @private
   */
  function useConnectorSource(connector) {
    var existing = spec.data || {};
    var name = null;
    Object.keys(existing).forEach(function (ref) {
      var srcx = existing[ref];
      if (!name && srcx && srcx.kind === 'connector' && sameConnectorUrl(srcx.url, connector.url)) name = ref;
    });
    var next = spec;
    if (!name) {
      name = uniqueSourceName(connector.name);
      next = setDataSource(spec, name, { kind: 'connector', url: connector.url });
    }
    next = updatePanel(next, selectedId, { dataRef: name });
    commit(next, false);
    rerenderPanel(selectedId);
    renderProps();
  }

  /**
   * Bind the selected panel to a live (streaming) source, reusing a spec source
   * that already subscribes to the same stream or creating one. A panel still
   * on the default Bar switches to a vertical Line — a rolling time series.
   * Always a full rebuild: streams are opened per dashboard render.
   * @param {object} stream - `{name, title, url, variables}` from options.listLiveSources.
   * @returns {void}
   * @private
   */
  function useLiveSource(stream) {
    var existing = spec.data || {};
    var name = null;
    Object.keys(existing).forEach(function (ref) {
      var srcx = existing[ref];
      if (!name && srcx && srcx.kind === 'live' && liveStreamPath(srcx.url) === liveStreamPath(stream.url)) {
        name = ref;
      }
    });
    var next = spec;
    if (!name) {
      name = uniqueSourceName(stream.name);
      var source = { kind: 'live', url: stream.url };
      if (stream.variables && stream.variables.length) source.variables = stream.variables.slice();
      next = setDataSource(spec, name, source);
    }
    next = updatePanel(next, selectedId, { dataRef: name });
    var config = (next.panels[selectedId] || {}).config || {};
    var adoptLine = !config.graphType || config.graphType === 'Bar';
    if (adoptLine) {
      next = updatePanel(next, selectedId, {
        config: Object.assign({}, config, { graphType: 'Line', graphOrientation: 'vertical' })
      });
    }
    commit(next, false);
    // As in useDataset: drop the stale instance so the rebuild's config fold
    // does not restore the Bar we just replaced.
    if (adoptLine) delete instByPanel[selectedId];
    syncLiveConfigs();
    rebuild();
  }

  /**
   * The Window / Every fields for a panel bound to a live source: samples kept
   * (the source's `window`) and seconds between updates (the stream's
   * `interval` query parameter, which the stream server clamps). Each change
   * rebuilds, reopening the stream with the new settings.
   * @param {string} ref - The live source's name.
   * @param {object} source - The `kind:"live"` source spec.
   * @returns {HTMLElement[]} Label/field pairs to append to the props panel.
   * @private
   */
  function buildLiveFields(ref, source) {
    function numberField(value, placeholder, step, title, onChange) {
      var input = el('input');
      input.type = 'number';
      input.className = 'cxb-tinput';
      input.min = step;
      input.step = step;
      input.value = value == null ? '' : String(value);
      input.setAttribute('placeholder', placeholder);
      input.setAttribute('title', title);
      input.style.width = '5.5em';
      on(input, 'change', function () { onChange(input.value.trim()); });
      return input;
    }
    function save(nextSource) {
      commit(setDataSource(spec, ref, nextSource), false);
      syncLiveConfigs();
      rebuild();
    }

    var windowLabel = el('span', 'cxb-tlabel');
    windowLabel.textContent = 'Window';
    var windowField = numberField(source.window, '1000', '1',
      'Samples kept; the oldest are dropped as new ones arrive', function (text) {
        var next = Object.assign({}, source);
        var n = parseInt(text, 10);
        if (n > 0) next.window = n; else delete next.window;
        save(next);
      });

    var everyLabel = el('span', 'cxb-tlabel');
    everyLabel.textContent = 'Every (s)';
    var everyField = numberField(queryParam(source.url, 'interval'), '1', '0.1',
      'Seconds between updates (sent to the stream as ?interval=; the server clamps it)',
      function (text) {
        var seconds = parseFloat(text);
        save(Object.assign({}, source, {
          url: withQueryParam(source.url, 'interval', seconds > 0 ? String(seconds) : null)
        }));
      });

    return [windowLabel, windowField, everyLabel, everyField];
  }

  /**
   * A data-source name based on `base`, de-duplicated against existing sources.
   * @param {string} base - Preferred name (usually the dataset id).
   * @returns {string} A name not already present in spec.data.
   * @private
   */
  function uniqueSourceName(base) {
    var existing = spec.data || {};
    if (!existing[base]) return base;
    for (var n = 2; ; n++) {
      if (!existing[base + '-' + n]) return base + '-' + n;
    }
  }

  /**
   * Update a live cell's visible title without a rebuild.
   * @param {string} id - Panel id.
   * @param {string} value - New title text.
   * @returns {void}
   * @private
   */
  function updateCellTitle(id, value) {
    var cell = cellEls[id];
    var titleEl = cell && cell.querySelector('.cxd-panel-title');
    if (titleEl && titleEl.childNodes && titleEl.childNodes.length) titleEl.childNodes[0].textContent = value;
  }

  // ---------------------------------------------------------------- drag/resize
  /**
   * Begin a move drag on a panel title.
   * @param {object} ev - pointerdown event.
   * @param {string} panelId - Panel being moved.
   * @param {number} cols - Columns.
   * @param {number} rowHeight - Row height px.
   * @param {number} gap - Gap px.
   * @returns {void}
   * @private
   */
  function startDrag(ev, panelId, cols, rowHeight, gap) {
    stop(ev);
    selectPanel(panelId);
    if (isStacked()) return;   // one-column view: grid coordinates are not on screen
    var rect0 = gridEl && gridEl.getBoundingClientRect();
    var item0 = itemFor(panelId);
    if (!rect0 || !item0) return;
    // Preserve where within the panel (relative to its top-left cell) the drag
    // started — otherwise the panel snaps its top-left to the pointer, which is
    // jumpy when the drag handle sits away from the top-left (e.g. the grip that
    // floats above the panel).
    var start = rawCell(ev.clientX, ev.clientY, rect0, cols, rowHeight, gap);
    var offX = item0.x - start.x;
    var offY = item0.y - start.y;
    // Every frame resolves from the DRAG-START spec (spec0) plus the current
    // pointer cell — never from the incrementally mutated spec, where displaced
    // panels drift further on every move and the release resolution becomes
    // meaningless (the panel snaps back to where it came from).
    var spec0 = spec;
    var y0 = item0.y;
    var lastX = item0.x, lastY = item0.y;
    // While held, the cell floats above the board semi-transparent, so passing
    // over another panel reads as "in motion", not as a broken overlap.
    var dragCell = cellEls[panelId];
    if (dragCell) dragCell.classList.add('cxb-dragging');
    dragLoop(ev, function (moveEv) {
      if (!gridEl) return;
      var rect = gridEl.getBoundingClientRect();
      var c = rawCell(moveEv.clientX, moveEv.clientY, rect, cols, rowHeight, gap);
      var nx = c.x + offX;
      var ny = c.y + offY;
      if (nx === lastX && ny === lastY) return;
      lastX = nx; lastY = ny;
      // Preview: the other panels take their would-be drop layout, while the
      // held panel itself tracks the pointer cell (the trailing movePanel
      // overrides only the resolver's placement of the active panel).
      var preview = resolveDrop(movePanel(spec0, panelId, nx, ny), panelId, ny > y0);
      commit(movePanel(preview, panelId, nx, ny), false);
      applyAllCellRects();
    }, function () {
      // Release: resolve the drop for real — the drop row expresses ordering
      // intent, so the panel lands (and stays) where it was dropped.
      if (dragCell) dragCell.classList.remove('cxb-dragging');
      commit(resolveDrop(movePanel(spec0, panelId, lastX, lastY), panelId, lastY > y0), false);
      applyAllCellRects();
    });
  }

  /**
   * Pointer position → grid cell, WITHOUT clamping (may be negative/out of
   * range), so grab-offset maths stays correct above/left of the grid.
   * @param {number} clientX - Pointer X.
   * @param {number} clientY - Pointer Y.
   * @param {DOMRect} rect - Grid bounding rect.
   * @param {number} cols - Columns.
   * @param {number} rowHeight - Row height px.
   * @param {number} gap - Gap px.
   * @returns {{x:number, y:number}} Raw (unclamped) cell.
   * @private
   */
  function rawCell(clientX, clientY, rect, cols, rowHeight, gap) {
    var colWidth = (rect.width + gap) / cols;
    return {
      x: Math.floor((clientX - rect.left) / Math.max(1, colWidth)),
      y: Math.floor((clientY - rect.top) / Math.max(1, rowHeight + gap))
    };
  }

  /**
   * Begin a resize drag on a panel's corner handle.
   * @param {object} ev - pointerdown event.
   * @param {string} panelId - Panel being resized.
   * @param {number} cols - Columns.
   * @param {number} rowHeight - Row height px.
   * @param {number} gap - Gap px.
   * @returns {void}
   * @private
   */
  function startResize(ev, panelId, cols, rowHeight, gap) {
    stop(ev);
    selectPanel(panelId);
    if (isStacked()) return;
    var cell = cellEls[panelId];
    var item0 = itemFor(panelId);
    if (!cell || !item0) return;
    // Measure the panel's own cell as the ruler: a panel spans exactly its
    // columns/rows with NO internal gap tracks, so cell.width/w and cell.height/h
    // are the true per-unit sizes. (pointerToCell divides by rowHeight+gap
    // uniformly, which drifts across gutters and makes resize jumpy.) The panel's
    // top-left is fixed while dragging the bottom-right handle.
    var r0 = cell.getBoundingClientRect();
    var leftPx = r0.left, topPx = r0.top;
    var colUnit = r0.width / Math.max(1, item0.w);
    var rowUnit = r0.height / Math.max(1, item0.h);
    dragLoop(ev, function (moveEv) {
      if (!gridEl) return;
      var item = itemFor(panelId);
      if (!item) return;
      var w = Math.max(1, Math.round((moveEv.clientX - leftPx) / colUnit));
      var h = Math.max(1, Math.round((moveEv.clientY - topPx) / rowUnit));
      if (w !== item.w || h !== item.h) {
        commit(resolveCollisions(resizePanel(spec, panelId, w, h), panelId), false);
        applyAllCellRects();
      }
    }, function () { resizePanelGraph(panelId); });   // fit the graph once the drag ends
  }

  /**
   * After the stage changes width (the app's side-panel handle, or the window),
   * re-fit only the graphs that no longer match their cell — an unchanged graph
   * is never redrawn. Debounced; the listener is removed in destroy().
   * @returns {void}
   * @private
   */
  /**
   * Whether the dashboard is in the narrow-screen one-column view (the renderer
   * marks its container `.cxd-stacked`). Moving and resizing panels is paused
   * there: both edit grid coordinates that are not what is on screen.
   * @returns {boolean} True while stacked.
   * @private
   */
  function isStacked() {
    return !!(gridEl && gridEl.closest && gridEl.closest('.cxd-stacked'));
  }

  /**
   * Whether the window is a phone or a tablet in portrait — the only case where
   * the builder gives up its editable grid for the stacked view.
   * @returns {boolean} True at 900px wide or less.
   * @private
   */
  function isNarrowWindow() {
    return typeof window !== 'undefined' && !!window.matchMedia &&
      window.matchMedia('(max-width: 900px)').matches;
  }

  function onStageResize() {
    if (stageFitTimer) clearTimeout(stageFitTimer);
    stageFitTimer = setTimeout(fitStaleGraphs, 200);
  }
  function fitStaleGraphs() {
    stageFitTimer = null;
    var inset = typeof spec.canvasInset === 'number' ? spec.canvasInset : 0;
    Object.keys(instByPanel).forEach(function (panelId) {
      var inst = instByPanel[panelId];
      var cell = cellEls[panelId];
      var canvas = inst && inst.target ? document.getElementById(inst.target) : null;
      if (!cell || !canvas) return;
      var body = cell.querySelector('.cxd-panel-body') || cell;
      var box = body.getBoundingClientRect();
      var have = canvas.getBoundingClientRect();
      var w = Math.floor(box.width) - inset;
      var h = Math.floor(box.height) - inset;
      if (Math.abs(have.width - w) > 2 || Math.abs(have.height - h) > 2) resizePanelGraph(panelId);
    });
  }

  /**
   * Fit a panel's graph to its (just-resized) cell once the drag ends, by
   * calling CanvasXpress `setDimensions` (via resizeInstance) at the cell size.
   * @param {string} panelId - Panel to fit.
   * @returns {void}
   * @private
   */
  function resizePanelGraph(panelId) {
    var inst = instByPanel[panelId];
    var cell = cellEls[panelId];
    if (!inst || !cell) return;
    var body = cell.querySelector('.cxd-panel-body') || cell;
    var box = body.getBoundingClientRect();
    var inset = typeof spec.canvasInset === 'number' ? spec.canvasInset : 0;
    resizeInstance(inst, Math.floor(box.width) - inset, Math.floor(box.height) - inset);
  }

  /**
   * Update one cell's grid placement from the current spec, in place — the grid
   * (and any live instance) stays intact; a ResizeObserver in the renderer keeps
   * the graph sized to the cell.
   * @param {string} panelId - Panel to reposition.
   * @returns {void}
   * @private
   */
  /**
   * Re-place EVERY panel cell after a layout change that may have moved
   * neighbours (collision push / compaction), then restyle the grid tracks.
   * @returns {void}
   * @private
   */
  function applyAllCellRects() {
    (spec.layout.items || []).forEach(function (it) { applyCellRect(it.panel); });
  }

  function applyCellRect(panelId) {
    var cell = cellEls[panelId];
    var item = itemFor(panelId);
    if (!cell || !item) return;
    if (isStacked()) return;   // the renderer owns placement in the one-column view
    var area = cellArea(item);
    cell.style.gridColumn = area.column;
    cell.style.gridRow = area.row;
    // The row count can change as a panel moves, so refresh the track template
    // in place (uniform gap and column count are unaffected; placement is a
    // plain span, so cells never jump).
    if (gridEl) {
      var cols = gridCols(spec);
      var rowHeight = (spec.layout && spec.layout.rowHeight) || 30;
      var gap = (spec.layout && spec.layout.gap != null) ? spec.layout.gap : 12;
      var tpl = gridTemplate(spec.layout.items || [], cols, rowHeight, gap);
      gridEl.style.gridTemplateColumns = tpl.columns;
      gridEl.style.gridTemplateRows = tpl.rows;
      gridEl.style.gap = tpl.gap;
    }
  }

  /**
   * Attach transient pointermove/up listeners for a drag gesture.
   * @param {object} startEv - The initiating pointerdown event.
   * @param {function(object): void} onMove - Called on each pointermove.
   * @param {function(): void} [onEnd] - Called once on pointerup (gesture end).
   * @returns {void}
   * @private
   */
  function dragLoop(startEv, onMove, onEnd) {
    var doc = container.ownerDocument || document;
    function move(e) { onMove(e); }
    function up() {
      doc.removeEventListener('pointermove', move);
      doc.removeEventListener('pointerup', up);
      if (typeof onEnd === 'function') onEnd();
    }
    doc.addEventListener('pointermove', move);
    doc.addEventListener('pointerup', up);
  }

  // ---------------------------------------------------------------- helpers
  /**
   * Select a panel: outline it and open the editor drawer (no stage re-render,
   * so live instances and any open customizer are preserved).
   * @param {string} panelId - Panel id.
   * @returns {void}
   */
  function selectPanel(panelId) {
    selectedId = panelId;
    Object.keys(cellEls).forEach(function (id) {
      var c = cellEls[id];
      if (!c) return;
      if (id === panelId) c.classList.add('cxb-selected');
      else c.classList.remove('cxb-selected');
    });
    renderProps();
  }

  /**
   * Stop the edit state: deselect the current panel and clear its properties.
   * @returns {void}
   * @private
   */
  function deselect() {
    if (selectedId == null) return;
    selectedId = null;
    Object.keys(cellEls).forEach(function (id) {
      if (cellEls[id]) cellEls[id].classList.remove('cxb-selected');
    });
    renderProps();
  }

  /**
   * Delete a panel (capturing any customizer edits on the others first).
   * @param {string} panelId - Panel id.
   * @returns {void}
   * @private
   */
  function removePanelById(panelId) {
    commit(removePanel(spec, panelId), false);
    if (selectedId === panelId) selectedId = null;
    // Remove incrementally so the other panels keep their live state.
    if (liveHandle && liveHandle.removePanel && gridEl) {
      liveHandle.removePanel(panelId, spec.layout.items);
      delete cellEls[panelId];
      delete instByPanel[panelId];
      delete baselineConfigs[panelId];
      renderProps();
    } else {
      rebuild();
    }
  }

  /**
   * Open a panel's recipe (data-function code + chart config) as an editor.
   * Applying code rewrites that function source and rebuilds the stage (it may
   * feed several panels); applying the config re-renders just this panel.
   * @param {string} panelId - Panel id.
   * @returns {void}
   * @private
   */
  function openCodeEditor(panelId) {
    functionStatus().then(function () { openCodeDialogFor(panelId); });
  }

  /**
   * Show the code dialog for a panel, editable only for function authors.
   * @param {string} panelId - Panel id.
   * @returns {void}
   * @private
   */
  function openCodeDialogFor(panelId) {
    syncLiveConfigs();                     // show the config with live customizer edits
    var panel = spec.panels[panelId];
    if (!panel) return;
    showCodeDialog(root, panel.title || panelId, panel, sourceLineage(spec.data || {}, panel.dataRef), spec.data, {
      editable: true,
      // Everyone can read how the chart is built; only authors may change it.
      lockedReason: canAuthorFunctions ? null : FUNCTION_AUTHOR_ONLY,
      onApplyCode: function (ref, code) {
        var src = spec.data[ref];
        if (!src) return 'Source "' + ref + '" no longer exists';
        var next = {};
        for (var k in src) {
          if (Object.prototype.hasOwnProperty.call(src, k)) next[k] = src[k];
        }
        next.code = code;
        syncLiveConfigs();
        commit(setDataSource(spec, ref, next), false);
        rebuild();
        return null;
      },
      onApplyConfig: function (config) {
        if (!spec.panels[panelId]) return 'The panel no longer exists';
        commit(updatePanel(spec, panelId, { config: config }), true);
        rerenderPanel(panelId);
        return null;
      },
      // ggplot panels: re-convert the edited R on the server (sandboxed) and
      // replace this panel's isGGPlot spec + source. Async → returns a Promise
      // of the error message, or null on success.
      onApplyGgplot: function (code) {
        var fetchImpl = typeof globalThis !== 'undefined' ? globalThis.fetch : undefined;
        if (typeof fetchImpl !== 'function') return 'No server connection to convert R.';
        return fetchImpl(baseUrl + '/api/ggplot/convert', {
          method: 'POST', credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: code })
        }).then(function (res) {
          return res.json().then(function (b) { return { ok: res.ok, status: res.status, body: b }; });
        }).then(function (r) {
          if (!r.ok || !r.body || !r.body.spec) {
            return (r.body && r.body.detail) || ('Conversion failed (' + r.status + ').');
          }
          if (!spec.panels[panelId]) return 'The panel no longer exists';
          commit(updatePanel(spec, panelId, { spec: r.body.spec, code: code }), false);
          rerenderPanel(panelId);
          return null;
        }, function (err) { return String((err && err.message) || err); });
      },
      // cxcode panels: re-convert the edited R `canvasXpress` code on the server
      // (sandboxed) and replace this panel's native spec + source. Async → returns
      // a Promise of the error message, or null on success.
      onApplyCxCode: function (code) {
        var fetchImpl = typeof globalThis !== 'undefined' ? globalThis.fetch : undefined;
        if (typeof fetchImpl !== 'function') return 'No server connection to convert code.';
        var panelLang = (spec.panels[panelId] && spec.panels[panelId].language) || 'r';
        return fetchImpl(baseUrl + '/api/cx/convert', {
          method: 'POST', credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: code, language: panelLang })
        }).then(function (res) {
          return res.json().then(function (b) { return { ok: res.ok, status: res.status, body: b }; });
        }).then(function (r) {
          if (!r.ok || !r.body || !r.body.spec) {
            return (r.body && r.body.detail) || ('Conversion failed (' + r.status + ').');
          }
          if (!spec.panels[panelId]) return 'The panel no longer exists';
          commit(updatePanel(spec, panelId, { spec: r.body.spec, code: code }), false);
          rerenderPanel(panelId);
          return null;
        }, function (err) { return String((err && err.message) || err); });
      }
    });
  }

  /**
   * Re-render just one panel (used when its data source changes — it needs a new
   * instance, but the other panels must be left intact).
   * @param {string} panelId - Panel id.
   * @returns {void}
   * @private
   */
  function rerenderPanel(panelId) {
    var panel = spec.panels[panelId];
    var ref = panel && panel.dataRef;
    // The fast incremental path binds against sources the live handle already
    // knows; if this panel now points at a source added since the last render,
    // fall back to a full rebuild (folding live edits first so none are lost).
    var handleKnowsRef = !ref || liveRefs[ref];
    if (handleKnowsRef && liveHandle && liveHandle.removePanel && liveHandle.addPanel && gridEl) {
      liveHandle.removePanel(panelId, spec.layout.items);
      delete cellEls[panelId];
      delete instByPanel[panelId];
      delete baselineConfigs[panelId];
      lastRender = liveHandle.addPanel(itemFor(panelId), spec.panels[panelId], spec.layout.items).then(renderProps);
    } else {
      syncLiveConfigs();
      rebuild();
    }
  }

  /**
   * Fold each live instance's current CanvasXpress config back into the spec, so
   * customizer edits survive a re-render / save / export.
   * @returns {void}
   * @private
   */
  /**
   * Snapshot a panel's post-render config (the diff-based save capture's
   * baseline) once CanvasXpress has attached `getConfig()`.
   * @param {string} panelId - The panel id.
   * @param {object} instance - Its CanvasXpress instance.
   * @returns {Promise<void>} Resolves once the baseline is taken (or given up).
   */
  function takeBaseline(panelId, instance) {
    return whenConfigReady(instance).then(function () {
      if (instByPanel[panelId] !== instance || typeof instance.getConfig !== 'function') return;
      try {
        var snap = instance.getConfig() || {};
        var base = {};
        for (var bk in snap) {
          if (Object.prototype.hasOwnProperty.call(snap, bk)) {
            try { base[bk] = JSON.stringify(snap[bk]); } catch (e) { /* skip unserializable */ }
          }
        }
        baselineConfigs[panelId] = base;
      } catch (e) { /* no baseline: fall back to blocklist-only capture */ }
    });
  }

  function syncLiveConfigs() {
    Object.keys(instByPanel).forEach(function (id) {
      var inst = instByPanel[id];
      if (!inst || typeof inst.getConfig !== 'function' || !spec.panels[id]) return;
      try {
        // getConfig() reflects live customizer edits (via this.graphType etc.),
        // but also injects derived render-state — notably the internal
        // "__FACTOR__" sentinel in groupingFactors — which, fed back with fresh
        // data on re-render, makes the graph fall back to bars. Strip any value
        // carrying that sentinel (real user grouping like ["Region"] is kept).
        var live = stripDerived(inst.getConfig() || {});
        // MERGE over the existing (authored) config, skipping undefined
        // values. Authored keys are kept as written — including ones on the
        // transient list, which an author may set on purpose — except the
        // theme-derived colors, which an older save could have polluted and
        // which self-heal here (see SELF_HEALING_KEYS).
        var merged = {};
        var existing = spec.panels[id].config || {};
        var k;
        for (k in existing) {
          if (Object.prototype.hasOwnProperty.call(existing, k) && !SELF_HEALING_KEYS[k]) {
            merged[k] = existing[k];
          }
        }
        // Diff-based capture: a live key is persisted only when its value
        // CHANGED since the post-render baseline (a real customizer edit).
        // Unchanged keys keep their authored form (or stay absent), so loading
        // and saving a dashboard with no edits returns the same spec — even
        // where the engine normalizes a value (e.g. ids stamped on authored
        // decorations). Transient keys are never newly added. Without a
        // baseline (instance never exposed getConfig), everything
        // non-transient is taken, as before.
        var baseline = baselineConfigs[id];
        for (k in live) {
          if (!Object.prototype.hasOwnProperty.call(live, k) || live[k] === undefined) continue;
          var authored = Object.prototype.hasOwnProperty.call(existing, k);
          if (TRANSIENT_CONFIG_KEYS[k] && !authored) continue;
          if (baseline && Object.prototype.hasOwnProperty.call(baseline, k)) {
            var liveJson;
            try { liveJson = JSON.stringify(live[k]); } catch (e) { continue; }
            if (liveJson === baseline[k]) continue;   // unchanged since render
          }
          merged[k] = live[k];
        }
        // A self-contained panel (ggplot / cxcode: its spec travels in `panel.spec`) has no authored
        // config; with nothing captured, writing `{}` back would change a spec that was not edited.
        if (!spec.panels[id].config && !Object.keys(merged).length) return;
        spec = updatePanel(spec, id, { config: merged });
      } catch (e) { /* keep going */ }
    });
  }

  // --- undo / redo -------------------------------------------------------
  // Snapshot history over the spec (the builder is a spec editor, so the spec
  // IS the state). Rapid commits — a drag's per-move previews, typing in the
  // title or a text panel — coalesce into one entry: within the window only
  // the FIRST commit pushes, so undo restores the state before the whole
  // interaction, not one keystroke/pixel back. (State vars are declared with
  // the toolbar button vars near the top — buildToolbar() reads them at init.)

  /**
   * Record the current spec on the undo stack (called before it is replaced).
   * @param {boolean} [force] - Push even inside the coalescing window (used by
   *   discrete edits like the JSON editor, which should undo one step at a time).
   * @returns {void}
   * @private
   */
  function pushHistory(force) {
    if (restoringHistory) return;
    var now = Date.now();
    if (!force && undoStack.length && now - lastHistoryAt < HISTORY_COALESCE_MS) {
      lastHistoryAt = now;
      return;
    }
    lastHistoryAt = now;
    undoStack.push(JSON.stringify(spec));
    if (undoStack.length > HISTORY_LIMIT) undoStack.shift();
    redoStack.length = 0;
    updateHistoryButtons();
  }

  /**
   * Replace the spec from a history snapshot and re-render everything.
   * @param {string} json - A serialized spec snapshot.
   * @returns {void}
   * @private
   */
  function restoreHistory(json) {
    restoringHistory = true;
    try {
      spec = JSON.parse(json);
      selectedId = null;
      updateAddPanelState();
      titleInput.value = spec.title || spec.id;
      if (options.onChange) { try { options.onChange(rawSpec()); } catch (e) { /* noop */ } }
      rebuild();
    } finally {
      restoringHistory = false;
    }
    lastHistoryAt = 0;   // the next edit starts a fresh coalescing window
    updateHistoryButtons();
  }

  /**
   * Undo the last edit (Ctrl/Cmd+Z or the ↶ toolbar button).
   * @returns {void}
   */
  function undo() {
    if (!undoStack.length) return;
    redoStack.push(JSON.stringify(spec));
    restoreHistory(undoStack.pop());
  }

  /**
   * Redo the last undone edit (Ctrl/Cmd+Shift+Z, Ctrl+Y or ↷).
   * @returns {void}
   */
  function redo() {
    if (!redoStack.length) return;
    undoStack.push(JSON.stringify(spec));
    restoreHistory(redoStack.pop());
  }

  /** Reflect stack depths on the toolbar buttons. @returns {void} @private */
  function updateHistoryButtons() {
    if (undoBtn) undoBtn.disabled = !undoStack.length;
    if (redoBtn) redoBtn.disabled = !redoStack.length;
  }

  /**
   * Apply a new spec, notify onChange, and optionally re-render the editor.
   * @param {object} nextSpec - The edited spec.
   * @param {boolean} rerenderEditor - Whether to re-render the editor drawer.
   * @returns {void}
   * @private
   */
  function commit(nextSpec, rerenderEditor) {
    pushHistory();
    spec = nextSpec;
    updateAddPanelState();
    if (options.onChange) { try { options.onChange(getSpec()); } catch (e) { /* noop */ } }
    if (rerenderEditor) renderProps();
  }

  /**
   * With limitDatasetsToSpec, a panel can only bind to a declared source — so
   * "+ Panel" is disabled until the spec has at least one data source.
   * "+ Control" additionally needs a graph panel: an annotation filter selects
   * by broadcasting to bound instances, so without data and a panel it can do
   * nothing.
   * @returns {void}
   */
  function updateAddPanelState() {
    var hasData = Object.keys(spec.data || {}).length > 0;
    if (fieldsBtn) {
      fieldsBtn.disabled = !Object.keys(spec.data || {}).some(function (ref) {
        return spec.data[ref] && spec.data[ref].kind !== 'live';
      });
      fieldsBtn.title = fieldsBtn.disabled
        ? 'Add a data source to define calculated fields on it'
        : 'Calculated fields: computed once on a source, usable by every panel, filter and link on it';
    }
    if (shapeBtn) {
      shapeBtn.disabled = fieldsBtn ? fieldsBtn.disabled : true;
      shapeBtn.title = shapeBtn.disabled
        ? 'Add a data source to shape its rows'
        : 'Filter, keep columns or summarize, sort and limit a source\'s rows';
    }
    if (linksBtn) {
      linksBtn.disabled = Object.keys(spec.data || {}).length < 2;
      linksBtn.title = linksBtn.disabled
        ? 'Add a second data source to link selections across sources'
        : 'Link data sources so a selection in one panel marks related rows in the others';
    }
    if (addFunctionBtn) {
      addFunctionBtn.disabled = !hasData || !canAuthorFunctions;
      addFunctionBtn.title = !canAuthorFunctions ? FUNCTION_AUTHOR_ONLY
        : hasData ? 'Add a panel computed by an R / Python data function'
          : 'Select a dataset first (a function reads the dashboard\'s data)';
    }
    if (addPanelBtn && limitDatasetsToSpec) {
      // The dialog can also start from one of the user's database sources.
      var canPanel = hasData || !!(availableConnectors && availableConnectors.length);
      addPanelBtn.disabled = !canPanel;
      addPanelBtn.title = canPanel ? '' : 'Select a dataset first';
    }
    // Transform and Significance act on a graph panel's data. ggplot and code panels
    // carry their own baked-in data (they have a `type` marker, and no `config`), so
    // they can be neither transformed nor given brackets: these items are enabled only
    // when a panel they can actually target exists — never offered and then ignored.
    var panelDefs = spec.panels || {};
    var panelIds = Object.keys(panelDefs);
    if (addTransformBtn) {
      var canTransform = panelIds.some(function (id) { return !panelDefs[id].type; });
      addTransformBtn.disabled = !canTransform;
      addTransformBtn.title = canTransform
        ? 'Add a transform control (log / z-score / normalize) for a panel'
        : 'Needs a graph panel bound to a data source — ggplot and code panels carry their own data and cannot be transformed';
    }
    // Brackets render only on group charts, and the FDR slider only re-filters panels
    // that carry brackets, so the two share one rule.
    var canBracket = panelIds.some(function (id) { return isGroupChartPanel(panelDefs[id]); });
    // A dashboard with ggplot / code panels is made of self-contained charts: a control
    // or an FDR slider has nothing in them to drive.
    var hasCodePanel = panelIds.some(function (id) { return panelDefs[id].type === 'ggplot' || panelDefs[id].type === 'cxcode'; });
    if (addFdrBtn) {
      addFdrBtn.disabled = !canBracket;
      addFdrBtn.title = canBracket
        ? 'Add an FDR threshold slider that re-filters every significance panel'
        : 'Needs a Boxplot, Violin or Bar panel (the charts that carry significance brackets) — ggplot and code panels cannot';
    }
    if (addSignificanceBtn) {
      addSignificanceBtn.disabled = !canBracket;
      addSignificanceBtn.title = canBracket
        ? 'Add significance brackets (pairwise comparisons + correction) to a graph panel'
        : 'Needs a Boxplot, Violin or Bar panel bound to a data source — ggplot and code panels cannot take significance brackets';
    }
    if (addCodeBtn) {
      addCodeBtn.disabled = codeAvailable === false;
      addCodeBtn.title = codeAvailable === false ? CODE_UNAVAILABLE : 'Add a panel from ggplot2 / canvasXpress (R or Python) code';
    }
    if (addControlBtn) {
      var hasGraphPanel = Object.keys(spec.panels || {}).some(function (id) {
        return !spec.panels[id].type;   // graph panels carry no type marker
      });
      var canFilter = hasData && hasGraphPanel;
      // A query control can also start from the user's database sources (it adds them) —
      // but not into a dashboard of code panels, which has nothing for it to drive.
      var canQuery = !!(availableConnectors && availableConnectors.length) && !hasCodePanel;
      addControlBtn.disabled = !(canFilter || canQuery);
      addControlBtn.title = !addControlBtn.disabled ? ''
        : hasCodePanel ? 'Controls drive data-bound graph panels — ggplot and code panels carry their own data'
          : 'Add a panel with data first';
      if (addFiltersBtn) {
        addFiltersBtn.disabled = !canFilter;
        addFiltersBtn.title = canFilter ? '' : 'Add a panel with data first';
      }
    }
  }

  /** @returns {object} A deep copy of the current spec (raw, no live sync). */
  function rawSpec() { return JSON.parse(JSON.stringify(spec)); }

  /** @returns {object} The current spec with live customizer edits folded in. */
  function getSpec() {
    syncLiveConfigs();
    var out = JSON.parse(JSON.stringify(spec));
    out.schemaVersion = DASHBOARD_SCHEMA_VERSION;   // saved specs are self-describing
    return out;
  }

  /**
   * Replace the current spec and re-render everything.
   * @param {object} nextSpec - The new spec.
   * @returns {void}
   */
  function setSpec(nextSpec) {
    pushHistory(true);   // a discrete step: a JSON-editor apply undoes in one go
    spec = migrateSpec(nextSpec).spec;
    selectedId = null;
    updateAddPanelState();
    if (options.onChange) { try { options.onChange(rawSpec()); } catch (e) { /* noop */ } }
    rebuild();
  }

  /**
   * Find the layout item for a panel.
   * @param {string} panelId - Panel id.
   * @returns {object|undefined} The layout item.
   * @private
   */
  function itemFor(panelId) {
    return (spec.layout.items || []).filter(function (i) { return i.panel === panelId; })[0];
  }

  /**
   * Destroy the live render (instances + observers).
   * @returns {void}
   * @private
   */
  function teardownLive() {
    if (liveHandle) { try { liveHandle.destroy(); } catch (e) { /* noop */ } liveHandle = null; }
  }

  /**
   * Show a message.
   * @param {string} text - Message.
   * @returns {void}
   * @private
   */
  function setMsg(text) { msg.textContent = text; }

  /**
   * Show an error message.
   * @param {(Error|string)} err - Error.
   * @returns {void}
   * @private
   */
  function showError(err) { setMsg('⚠ ' + (err && err.message || err)); }

  return {
    getSpec: getSpec,
    setSpec: setSpec,
    /** Undo the last edit (also Ctrl/Cmd+Z and the ↶ button). @returns {void} */
    undo: undo,
    /** Redo the last undone edit (Ctrl/Cmd+Shift+Z, Ctrl+Y, ↷). @returns {void} */
    redo: redo,
    /** @returns {Promise<void>} Resolves when the current live render settles. */
    whenReady: function () {
      // Settle the render, then the post-render config baselines it queued.
      return Promise.resolve(lastRender).then(function () {
        var pending = pendingBaselines.slice();
        pendingBaselines.length = 0;
        return Promise.all(pending);
      }).then(function () {});
    },
    /**
     * Add a panel programmatically (same incremental path as the toolbar button
     * — existing panels are not re-rendered).
     * @param {object} descriptor - Panel descriptor for {@link addPanel}.
     * @returns {void}
     */
    addPanel: function (descriptor) {
      commit(addPanel(spec, descriptor), false);
      selectedId = descriptor.id;
      if (liveHandle && liveHandle.addPanel && gridEl) {
        lastRender = liveHandle.addPanel(itemFor(descriptor.id), spec.panels[descriptor.id], spec.layout.items).then(function () { renderProps(); });
      } else {
        rebuild();
      }
    },
    /**
     * Create a new panel bound to a stored dataset, chart type auto-picked from
     * the data shape (same path as dropping a dataset on the canvas).
     * @param {object} info - Dataset summary `{id, title?, store?, config?}`.
     * @returns {void}
     */
    createPanelFromDataset: createPanelFromDataset,
    /**
     * Create a new panel bound to a database (connector) source (same path as
     * dropping a database source on the canvas).
     * @param {object} info - Connector descriptor `{name?, url}`.
     * @returns {void}
     */
    createPanelFromConnector: createPanelFromConnector,
    /**
     * Select a panel (opens its editor).
     * @param {string} panelId - Panel id.
     * @returns {void}
     */
    selectPanel: selectPanel,
    /**
     * Open the "+ Control" dialog (as the toolbar button does), optionally
     * prefilled: `{mode, choices, annotation, target, param}` (choices / target
     * are pick keys: `ref:<source>` or `db:<database source>`).
     * @param {object} [prefill] - Initial choices.
     * @returns {Promise<?object>} What was added, or null when cancelled.
     */
    openControlDialog: function (prefill) { return doAddControl(prefill); },
    /**
     * Open the "+ Panel" dialog (as the toolbar button does), optionally
     * prefilled: `{source, graphType, fields: {x, y, group, color}, extra, title}`
     * (source is a pick key: `ref:<source>` or `db:<database source>`).
     * @param {object} [prefill] - Initial choices.
     * @returns {Promise<?object>} The new panel, or null when cancelled.
     */
    openPanelDialog: function (prefill) { return doAddPanel(prefill); },
    container: container,
    /**
     * Tear down the builder and any live render.
     * @returns {void}
     */
    destroy: function () {
      if (typeof window !== 'undefined') window.removeEventListener('resize', onStageResize);
      if (stageFitTimer) { clearTimeout(stageFitTimer); stageFitTimer = null; }
      teardownLive();
      container.innerHTML = '';
      if (externalToolbar) externalToolbar.innerHTML = '';
    }
  };
}

// -------------------------------------------------------------------- utils

/**
 * Live-instance config keys that are TRANSIENT RENDER STATE — a save never
 * adds them from the live chart. filterSmpBy/filterVarBy are the worst
 * offenders: a broadcast filter (e.g. a Region control pick) serialized
 * mid-session crashes CanvasXpress at construction on the next load ("Cannot
 * read properties of null (reading 'length')"), bricking the dashboard. The
 * rest are UI/session chrome that only adds noise. When the AUTHOR wrote one
 * of these keys it is kept, except the SELF_HEALING_KEYS below.
 * @type {Object<string, boolean>}
 */
/** Why a non-author sees the data-function controls disabled. */
var FUNCTION_AUTHOR_ONLY = 'Only administrators can create or edit data functions ' +
  '(you can still view the code and the charts). Contact your administrator to get access.';

var TRANSIENT_CONFIG_KEYS = {
  filterSmpBy: true, filterVarBy: true,
  broadcastGroup: true,            // the renderer re-injects the spec's group
  llmHeader: true, resizable: true, toolbarSize: true,
  fontScaleFontFactor: true, smpTextScaleFontFactor: true,
  smpLabelTimeAuto: true,          // the renderer sets it on crowded date axes
  customizerCloseBackgroundColor: true, dataTablePaginationSelectTextColor: true,
  // Theme-derived label/title colors: the "auto" theme reports these from
  // getConfig() as if authored, so a save folds them into every panel and they
  // then self-perpetuate via the existing-config carry-forward. Block them so
  // the fold never writes them and any already-polluted spec self-heals on its
  // next save. (Sample label/title colors are theme-driven here by design.)
  smpTextColor: true, smpTitleColor: true
};

/**
 * Transient keys that are also dropped from an AUTHORED config on save, so a
 * spec an older save polluted self-heals: the serialized filter state (which
 * bricks a dashboard on load) and the theme-derived label/title colors. Other
 * transient keys are kept when the author wrote them.
 * @type {Object<string, boolean>}
 * @private
 */
var SELF_HEALING_KEYS = { filterSmpBy: true, filterVarBy: true, smpTextColor: true, smpTitleColor: true };

/**
 * Remove config values that carry CanvasXpress's internal "__FACTOR__" sentinel
 * (derived grouping state that breaks a re-render with fresh data). Real,
 * user-set values (e.g. `groupingFactors: ["Region"]`) are preserved.
 * @param {object} config - A config object from `getConfig()`.
 * @returns {object} A cleaned shallow copy.
 * @private
 */
/**
 * Convert tab-delimited (or plain) text to CSV for the server's dataset upload
 * (its parser is comma-only). Cells containing commas, quotes or newlines are
 * quoted per RFC 4180; text without tabs passes through as-is.
 * @param {string} text - Raw delimited file text.
 * @returns {string} CSV text.
 * @private
 */
function delimitedToCsv(text) {
  var body = String(text == null ? '' : text).replace(/^﻿/, '');
  if (body.indexOf('\t') === -1) return body;
  function quoteCell(cell) {
    return /[",\n\r]/.test(cell) ? '"' + cell.replace(/"/g, '""') + '"' : cell;
  }
  return body.split(/\r?\n/).map(function (line) {
    return line.split('\t').map(quoteCell).join(',');
  }).join('\n');
}

function stripDerived(config) {
  var out = {};
  for (var k in config) {
    if (Object.prototype.hasOwnProperty.call(config, k) &&
        !hasFactorSentinel(config[k])) {
      out[k] = config[k];
    }
  }
  return out;
}

/**
 * Whether a value contains the "__FACTOR__" internal sentinel.
 * @param {*} value - Any config value.
 * @returns {boolean} True if the sentinel is present.
 * @private
 */
function hasFactorSentinel(value) {
  if (typeof value === 'string') return value.indexOf('__FACTOR__') !== -1;
  if (Array.isArray(value)) return value.some(hasFactorSentinel);
  return false;
}

/**
 * Escape plain text to HTML (for pasting plain text into a rich editor).
 * @param {string} text - Raw text.
 * @returns {string} HTML-escaped text with newlines as <br>.
 * @private
 */
function escapeTextHtml(text) {
  return String(text == null ? '' : text)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\n/g, '<br>');
}

/**
 * Return a new spec with the dashboard title set.
 * @param {object} spec - Current spec.
 * @param {string} title - New title.
 * @returns {object} A new spec with the title set.
 * @private
 */
function updateTitle(spec, title) {
  var next = {};
  for (var k in spec) { if (Object.prototype.hasOwnProperty.call(spec, k)) next[k] = spec[k]; }
  next.title = title;
  return next;
}

/**
 * Generate a panel id not already used.
 * @param {object} spec - Current spec.
 * @returns {string} A fresh panel id like "p3".
 * @private
 */
function uniquePanelId(spec) {
  var n = 1;
  while (spec.panels && Object.prototype.hasOwnProperty.call(spec.panels, 'p' + n)) n++;
  return 'p' + n;
}

/**
 * Grid columns for a spec.
 * @param {object} spec - Spec.
 * @returns {number} Column count.
 * @private
 */
function gridCols(spec) { return (spec.layout && spec.layout.cols) || DEFAULT_COLS; }

/**
 * Clamp a column index into [0, cols-1].
 * @param {number} x - Column.
 * @param {number} cols - Column count.
 * @returns {number} Clamped column.
 * @private
 */
function clampCol(x, cols) { return Math.max(0, Math.min(cols - 1, x)); }

/**
 * Create an element with an optional class name.
 * @param {string} tag - Tag name.
 * @param {string} [className] - Class attribute.
 * @returns {HTMLElement} The element.
 * @private
 */

/**
 * A builder modal's overlay, in the dashboard's light/dark theme: modals are appended to <body>,
 * outside the dashboard, so they copy the data-cx-ui-theme of the dashboard in the builder stage
 * (the builder follows the dashboard, not the OS). Without one it follows the page's theme.
 * @returns {HTMLElement} The overlay element.
 * @private
 */
function modalOverlay() {
  var overlay = el('div', 'cxb-modal-overlay cX-UI-Controls');
  var doc = typeof document !== 'undefined' ? document : null;
  var themed = doc && doc.querySelector ? doc.querySelector('.cxb-stage [data-cx-ui-theme]') : null;
  if (themed) {
    overlay.setAttribute('data-cx-ui-theme', themed.getAttribute('data-cx-ui-theme'));
  }
  return overlay;
}

function el(tag, className) {
  var node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}

/**
 * Create a toolbar button.
 * @param {string} label - Button text.
 * @param {function} handler - Click handler.
 * @param {string} [extra] - Extra class (e.g. primary).
 * @returns {HTMLElement} The button.
 * @private
 */
function button(label, handler, extra) {
  // The shared UI primitive (.cX-Button, canvasXpress.css); the cxb-btn* hooks stay for tests.
  var primary = extra && /\bcxb-btn-primary\b/.test(extra);
  var b = el('button', 'cxb-btn cX-Button' + (primary ? ' cX-Button--primary' : '') + (extra ? ' ' + extra : ''));
  b.type = 'button';
  b.textContent = label;
  on(b, 'click', handler);
  return b;
}

/**
 * Inline SVG icons for the toolbar menu items (24px grid, stroked with
 * currentColor so each menu can tint them). Static markup, never user input.
 * @private
 */
var TOOLBAR_ICONS = {
  panel: '<rect x="3" y="12" width="4" height="8" rx="1"/><rect x="10" y="4" width="4" height="16" rx="1"/><rect x="17" y="9" width="4" height="11" rx="1"/>',
  text: '<path d="M5 6V4h14v2M12 4v16M9 20h6"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M21 16l-5-5-8 8"/>',
  code: '<path d="M8 7l-5 5 5 5M16 7l5 5-5 5M14 5l-4 14"/>',
  control: '<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>',
  filters: '<path d="M3 5h18l-7 8v6l-4-2v-4z"/>',
  transform: '<path d="M3 12c3-8 6-8 9 0s6 8 9 0"/>',
  percent: '<path d="M19 5L5 19"/><circle cx="7" cy="7" r="2.2"/><circle cx="17" cy="17" r="2.2"/>',
  significance: '<path d="M12 4v10M7.5 6.5l9 5M16.5 6.5l-9 5"/><path d="M5 20v-3h14v3"/>',
  storyboard: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M10 9.5v5l4.5-2.5z"/>',
  insights: '<path d="M9 18h6M10 21h4"/><path d="M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z"/>',
  links: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  fields: '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M8 7h8M8 12h.01M12 12h.01M16 12h.01M8 16h.01M12 16h.01M16 16h.01"/>',
  table: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M3 15h18M9 4v16"/>',
  braces: '<path d="M8 4c-2 0-3 1-3 3v3c0 1-1 2-2 2 1 0 2 1 2 2v3c0 2 1 3 3 3M16 4c2 0 3 1 3 3v3c0 1 1 2 2 2-1 0-2 1-2 2v3c0 2-1 3-3 3"/>',
  database: '<ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/>',
  // History: a curved arrow with a chevron head, mirrored for redo.
  undo: '<path d="M9 14L4 9l5-5"/><path d="M4 9h9.5a6.5 6.5 0 0 1 0 13H10"/>',
  redo: '<path d="M15 14l5-5-5-5"/><path d="M20 9h-9.5a6.5 6.5 0 0 0 0 13H14"/>'
};

/**
 * An icon-only toolbar button (undo / redo): no visible text, so the accessible
 * name comes from the caller's `aria-label` / `title`.
 * @param {string} iconName - A key of TOOLBAR_ICONS.
 * @param {function} handler - Click handler.
 * @returns {HTMLElement} The button.
 * @private
 */
function iconOnlyButton(iconName, handler) {
  var b = button('', handler, 'cxb-icon-btn');
  var icon = el('span', 'cxb-ic');
  icon.setAttribute('aria-hidden', 'true');
  icon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round" focusable="false">' + (TOOLBAR_ICONS[iconName] || '') + '</svg>';
  b.appendChild(icon);
  return b;
}

/**
 * A toolbar action button with a leading icon: the button's own text is the
 * clean label (so its `textContent` stays exactly the label), and the icon is a
 * separate child that CSS orders first.
 * @param {string} iconName - A key of TOOLBAR_ICONS.
 * @param {string} label - The action's label (no "+" prefix, no emoji).
 * @param {function} handler - Click handler.
 * @param {string} [extra] - Extra class names (the `cxb-bt-*` accent).
 * @returns {HTMLElement} The button.
 * @private
 */
function iconButton(iconName, label, handler, extra) {
  var b = button(label, handler, extra);
  var icon = el('span', 'cxb-ic');
  icon.setAttribute('aria-hidden', 'true');
  icon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" ' +
    'stroke-linecap="round" stroke-linejoin="round" focusable="false">' + (TOOLBAR_ICONS[iconName] || '') + '</svg>';
  b.appendChild(icon);
  return b;
}

/** Closes the toolbar menu that is currently open (one at a time), or null. */
var closeOpenToolbarMenu = null;

/**
 * Create a toolbar drop-down: a trigger button that opens a panel of actions.
 * The action buttons are hosted, not owned: they stay the same elements the
 * builder updates elsewhere (disabled state, tooltips, "hidden until available"),
 * so closing the menu never detaches them. The panel closes on an outside click,
 * Escape, or after an action runs.
 * @param {string} label - Trigger text (a caret is appended).
 * @param {string} accentClass - The group's `cxb-bt-*` accent class.
 * @param {HTMLElement[]} items - Action buttons shown in the panel.
 * @param {function} [onOpen] - Called each time the menu opens, so the items'
 *   enabled states are current (they follow the dashboard, which may have changed).
 * @returns {HTMLElement} The menu element (trigger + panel).
 * @private
 */
function toolbarMenu(label, accentClass, items, onOpen) {
  var wrap = el('div', 'cxb-menu cxb-menu-' + accentClass.replace('cxb-bt-', ''));
  var trigger = el('button', 'cxb-btn cX-Button cxb-menu-trigger ' + accentClass);
  trigger.type = 'button';
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.appendChild(document.createTextNode(label));
  // A drawn chevron (not the small ▾ glyph) so its size is under our control.
  var caret = el('span', 'cxb-menu-caret');
  caret.setAttribute('aria-hidden', 'true');
  caret.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" ' +
    'stroke-linecap="round" stroke-linejoin="round" focusable="false"><path d="M6 9l6 6 6-6"/></svg>';
  trigger.appendChild(caret);
  var panel = el('div', 'cxb-menu-panel');
  panel.setAttribute('role', 'menu');
  items.forEach(function (item) {
    item.setAttribute('role', 'menuitem');
    panel.appendChild(item);
  });
  wrap.appendChild(trigger);
  wrap.appendChild(panel);

  function onOutside(ev) { if (!wrap.contains(ev.target)) close(); }
  function onKey(ev) { if (ev.key === 'Escape') { close(); trigger.focus(); } }
  function open() {
    if (closeOpenToolbarMenu) closeOpenToolbarMenu();
    if (onOpen) onOpen();
    wrap.classList.add('cxb-menu-open');
    trigger.setAttribute('aria-expanded', 'true');
    document.addEventListener('mousedown', onOutside, true);
    document.addEventListener('keydown', onKey, true);
    closeOpenToolbarMenu = close;
  }
  function close() {
    wrap.classList.remove('cxb-menu-open');
    trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('mousedown', onOutside, true);
    document.removeEventListener('keydown', onKey, true);
    if (closeOpenToolbarMenu === close) closeOpenToolbarMenu = null;
  }
  on(trigger, 'click', function () { if (wrap.classList.contains('cxb-menu-open')) close(); else open(); });
  // An item's own handler runs first (target phase); this then closes the panel.
  on(panel, 'click', function (ev) {
    if (ev.target && ev.target.closest && ev.target.closest('button')) close();
  });
  return wrap;
}

/**
 * Create a small icon button for a panel title bar.
 * @param {string} symbol - Icon glyph.
 * @param {string} title - Tooltip.
 * @param {function} handler - Click handler.
 * @returns {HTMLElement} The icon button.
 * @private
 */
function iconBtn(symbol, title, handler) {
  var b = el('span', 'cxb-tool');
  b.textContent = symbol;
  b.setAttribute('title', title);
  on(b, 'click', handler);
  return b;
}

/**
 * Create a select wired to an onchange callback.
 * @param {string[]} options - Option values.
 * @param {string} value - Selected value.
 * @param {function(string): void} onValue - Called with the chosen value.
 * @returns {HTMLElement} The select.
 * @private
 */
function selectField(options, value, onValue) {
  var select = el('select');
  options.forEach(function (opt) {
    var o = document.createElement('option');
    o.value = opt;
    o.textContent = opt === '' ? '(none)' : opt;
    if (opt === value) o.setAttribute('selected', 'selected');
    select.appendChild(o);
  });
  select.value = value;
  on(select, 'change', function () { onValue(select.value); });
  return select;
}

/**
 * Replace a select's option labels with human-readable text (values unchanged).
 * @param {HTMLSelectElement} select - The select.
 * @param {object} labels - value -> display label.
 * @returns {void}
 * @private
 */
function labelOptions(select, labels) {
  for (var i = 0; i < select.options.length; i++) {
    var o = select.options[i];
    if (Object.prototype.hasOwnProperty.call(labels, o.value)) o.textContent = labels[o.value];
  }
}

/**
 * Append many children to a parent.
 * @param {HTMLElement} parent - Parent element.
 * @param {HTMLElement[]} children - Children to append.
 * @returns {void}
 * @private
 */
function append(parent, children) {
  children.forEach(function (c) { parent.appendChild(c); });
}

/**
 * Add an event listener (guarded for environments without addEventListener).
 * @param {HTMLElement} node - Target.
 * @param {string} type - Event type.
 * @param {function} handler - Listener.
 * @returns {void}
 * @private
 */
function on(node, type, handler) {
  if (node && typeof node.addEventListener === 'function') node.addEventListener(type, handler);
}

/**
 * Stop propagation + default for an event, if it supports it.
 * @param {object} ev - The event.
 * @returns {void}
 * @private
 */
function stop(ev) {
  if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
  if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
}

/**
 * The dashboard id for a title: lower-case words joined by dashes.
 * @param {string} title - Title.
 * @returns {string} The slug ('' when the title has no letters/digits).
 */
function slugOf(title) {
  return String(title || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/**
 * A readable name for a grant principal.
 * @param {string} principal - `*`, `user:<name>` or `group:<name>`.
 * @returns {string} The label.
 */
function principalName(principal) {
  if (principal === '*') return 'everyone';
  if (principal.indexOf('group:') === 0) return 'group ' + principal.slice(6);
  return principal.replace(/^user:/, '');
}

/**
 * The Save dialog for a dashboard that is not yet the caller's own: a name
 * (checked against the caller's dashboards and those they can see but not
 * change) and who may access it — private, everyone (view / edit) or specific
 * users and groups. For a dashboard the caller cannot change (`foreignOwner`)
 * it is a "Save a copy" dialog prefilled with "<title> (copy)".
 * @param {Document} doc - The owning document.
 * @param {object} opts - `{title, foreignOwner, own: {id: true}, taken: {id: owner}, directory: {users, groups}|null}`.
 * @returns {Promise<{title: string, grants: object[]}|null>} The choice, or null when cancelled.
 * @private
 */
function openSaveDialog(doc, opts) {
  return new Promise(function (resolve) {
    var overlay = modalOverlay();
    var modal = el('div', 'cxb-modal');
    var heading = el('h3', 'cxb-modal-title');
    heading.textContent = opts.foreignOwner ? 'Save a copy' : 'Save dashboard';
    var intro = el('div', 'cxb-save-intro');
    intro.textContent = opts.foreignOwner
      ? '“' + opts.title + '” belongs to ' + opts.foreignOwner + ' and you cannot change it. ' +
        'Save your changes as your own dashboard under a new name.'
      : 'Name your dashboard and choose who can open it. You can change sharing later from the Dashboards page (People).';

    var nameInput = el('input');
    nameInput.type = 'text';
    nameInput.value = opts.foreignOwner ? opts.title + ' (copy)' : opts.title;
    var nameMsg = el('div', 'cxb-modal-err');

    // Access: private, everyone (view / edit), or specific users and groups.
    var access = el('select');
    [['private', 'Private — only you'], ['everyone-view', 'Everyone signed in can view'],
      ['everyone-edit', 'Everyone signed in can edit'], ['people', 'Specific people and groups…']].forEach(function (pair) {
      var o = doc.createElement('option');
      o.value = pair[0];
      o.textContent = pair[1];
      access.appendChild(o);
    });
    var dir = opts.directory || { users: [], groups: [] };
    var peopleWrap = el('div', 'cxb-save-people');
    var who = el('select', 'cxb-save-who');
    (dir.groups || []).forEach(function (g) {
      var o = doc.createElement('option');
      o.value = 'group:' + g;
      o.textContent = '👥 ' + g;
      who.appendChild(o);
    });
    (dir.users || []).forEach(function (u) {
      var o = doc.createElement('option');
      o.value = 'user:' + u;
      o.textContent = '👤 ' + u;
      who.appendChild(o);
    });
    var level = el('select', 'cxb-save-level');
    [['view', 'can view'], ['edit', 'can edit']].forEach(function (pair) {
      var o = doc.createElement('option');
      o.value = pair[0];
      o.textContent = pair[1];
      level.appendChild(o);
    });
    var chosen = [];
    var chips = el('div', 'cxb-save-chips');
    function renderChips() {
      chips.innerHTML = '';
      if (!chosen.length) {
        var none = el('span', 'cxb-save-none');
        none.textContent = 'No one added yet.';
        chips.appendChild(none);
      }
      chosen.forEach(function (g, i) {
        var chip = el('span', 'cxb-save-chip');
        chip.textContent = principalName(g.principal) + ' · ' + g.level + ' ';
        var x = el('button', 'cxb-save-chip-x');
        x.type = 'button';
        x.textContent = '×';
        x.setAttribute('aria-label', 'Remove');
        on(x, 'click', function () { chosen.splice(i, 1); renderChips(); });
        chip.appendChild(x);
        chips.appendChild(chip);
      });
    }
    var addBtn = button('Add', function () {
      if (!who.value) return;
      chosen = chosen.filter(function (g) { return g.principal !== who.value; });
      chosen.push({ principal: who.value, level: level.value });
      renderChips();
    });
    var pickRow = el('div', 'cxb-save-pick');
    append(pickRow, [who, level, addBtn]);
    if (!who.options.length) {
      pickRow.style.display = 'none';
      var unavailable = el('span', 'cxb-save-none');
      unavailable.textContent = 'The user list is not available; share later from the Dashboards page.';
      peopleWrap.appendChild(unavailable);
    }
    append(peopleWrap, [pickRow, chips]);
    renderChips();
    function syncAccess() { peopleWrap.style.display = access.value === 'people' ? '' : 'none'; }
    on(access, 'change', syncAccess);
    syncAccess();

    var saveBtn = button('Save', function () { onSave(); }, 'cxb-btn-primary');
    // The name must give an id that is neither someone else's visible dashboard
    // nor (for a new dashboard) one of yours.
    function checkName() {
      var slug = slugOf(nameInput.value);
      var problem = '';
      if (!slug) problem = 'Enter a name with letters or digits.';
      else if (opts.taken[slug]) problem = 'That name is taken by ' + opts.taken[slug] + '’s dashboard — pick another.';
      else if (opts.own[slug]) problem = 'You already have a dashboard with that name — pick another.';
      nameMsg.textContent = problem;
      nameMsg.style.display = problem ? '' : 'none';   // no reserved gap when the name is fine
      saveBtn.disabled = !!problem;
      return !problem;
    }
    on(nameInput, 'input', checkName);
    checkName();

    function onSave() {
      if (!checkName()) return;
      var grants = access.value === 'everyone-view' ? [{ principal: '*', level: 'view' }]
        : access.value === 'everyone-edit' ? [{ principal: '*', level: 'edit' }]
          : access.value === 'people' ? chosen.slice() : [];
      close({ title: String(nameInput.value).trim(), grants: grants });
    }
    on(nameInput, 'keydown', function (ev) { if (ev.key === 'Enter') onSave(); });

    var footer = el('div', 'cxb-modal-footer');
    append(footer, [button('Cancel', function () { close(null); }), saveBtn]);
    var adminNote = el('div', 'cxb-save-note');
    adminNote.textContent = 'Administrators always have full access (view, change, delete).';
    append(modal, [heading, intro, field('Name', nameInput), nameMsg, field('Access', access), adminNote, peopleWrap, footer]);
    overlay.appendChild(modal);
    on(overlay, 'click', function (ev) { if (ev.target === overlay) close(null); });
    (doc.body || doc.documentElement).appendChild(overlay);
    if (typeof nameInput.focus === 'function') nameInput.focus();
    if (typeof nameInput.select === 'function') nameInput.select();

    function close(result) {
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      resolve(result || null);
    }
  });
}

/**
 * Open a modal "Add data source" dialog. Input modes: paste CanvasXpress JSON,
 * upload a `.json`/`.csv` file as inline data, point at a connector URL, or —
 * when a persistence client + configured dataset stores are available — upload a
 * file **to a store** and bind by id (`{kind:"dataset", id, store}`), keeping the
 * spec path- and credential-free. When the server runs data functions, a
 * "Data function" mode writes an R / Python snippet over existing sources
 * (`{kind:"function", language, code, inputs}`). Resolves with
 * `{ name, source }` or `null`.
 *
 * @param {Document} doc - The owning document.
 * @param {string[]} existingNames - Already-used source names (uniqueness check).
 * @param {object} [opts] - Dialog options.
 * @param {object} [opts.client] - Persistence client (enables the store path).
 * @param {object[]} [opts.stores] - Configured dataset stores `[{name, default}]`.
 * @param {string[]} [opts.functionLanguages] - Data-function languages the
 *   server offers (enables the "Data function" mode).
 * @param {boolean} [opts.onlyFunction] - Offer only the "Data function" mode.
 * @returns {Promise<{name: string, source: object}|null>} The chosen source.
 * @private
 */
function openDataDialog(doc, existingNames, opts) {
  opts = opts || {};
  var client = opts.client;
  var stores = opts.stores || [];
  var datasets = opts.datasets || [];
  var canUseStore = !!(client && typeof client.uploadDataset === 'function' && stores.length);
  var canPickDataset = datasets.length > 0;
  var functionLangs = (opts.functionLanguages || []).filter(function (l) { return l === 'python' || l === 'r'; });
  var canUseFunction = functionLangs.length > 0 && existingNames.length > 0;
  // A join blends two existing sources; it needs the spec for their row axes.
  var canJoin = !!opts.spec && existingNames.length >= 2;

  return new Promise(function (resolve) {
    var overlay = modalOverlay();
    var modal = el('div', 'cxb-modal');

    var heading = el('h3', 'cxb-modal-title');
    heading.textContent = opts.onlyFunction ? 'Add a data function' : 'Add data source';

    var nameInput = el('input');
    nameInput.type = 'text';
    nameInput.value = (opts.onlyFunction ? 'fn' : 'data') + (existingNames.length + 1);
    nameInput.setAttribute('placeholder', 'Name (e.g. sales)');

    // Existing stored datasets come first so binding to seeded/uploaded data is
    // the default, one-click path.
    var modes = [];
    if (canPickDataset) modes.push(['dataset', 'Use an existing dataset']);
    modes.push(['json', 'Paste CanvasXpress JSON'], ['csv', 'Upload CSV / JSON file (inline)']);
    if (canUseStore) modes.push(['store', 'Upload CSV / JSON to a store']);
    modes.push(['connector', 'Connector URL']);
    if (canJoin) modes.push(['join', 'Join two sources']);
    if (canUseFunction) modes.push(['function', 'Data function (R / Python)']);
    if (opts.onlyFunction && canUseFunction) modes = [['function', 'Data function (R / Python)']];
    var typeSel = el('select');
    modes.forEach(function (pair) {
      var o = doc.createElement('option');
      o.value = pair[0];
      o.textContent = pair[1];
      typeSel.appendChild(o);
    });

    // Per-mode input bodies.
    var jsonArea = el('textarea', 'cxb-modal-json');
    jsonArea.value = '{\n  "y": { "vars": ["V1"], "smps": ["A", "B"], "data": [[1, 2]] }\n}';

    var fileInput = el('input');
    fileInput.type = 'file';
    fileInput.accept = '.json,.csv,application/json,text/csv';

    var storeFileInput = el('input');
    storeFileInput.type = 'file';
    storeFileInput.accept = '.json,.csv,application/json,text/csv';
    var storeSel = el('select');
    stores.forEach(function (s) {
      var o = doc.createElement('option');
      o.value = s.name;
      o.textContent = s.name + (s.default ? ' (default)' : '');
      if (s.default) o.selected = true;
      storeSel.appendChild(o);
    });
    var storeWrap = el('div');
    append(storeWrap, [storeFileInput, field('Store', storeSel)]);

    // Existing-dataset picker: choose one of the datasets already in a store.
    var datasetSel = el('select');
    datasets.forEach(function (d, i) {
      var o = doc.createElement('option');
      o.value = String(i);
      var label = (d.title || d.id);
      var bits = [];
      if (d.rows != null) bits.push(d.rows + '×' + (d.cols != null ? d.cols : '?'));
      if (d.store) bits.push(d.store);
      o.textContent = label + (bits.length ? '  (' + bits.join(' · ') + ')' : '');
      datasetSel.appendChild(o);
    });
    var datasetWrap = el('div');
    append(datasetWrap, [field('Dataset', datasetSel)]);

    var urlInput = el('input');
    urlInput.type = 'text';
    urlInput.setAttribute('placeholder', '/api/data?source=sales');

    var fn = buildFunctionBody(doc, existingNames, functionLangs);
    var joinBody = canJoin ? buildJoinBody(doc, existingNames, opts.spec, opts.dataOf) : null;

    var bodies = { dataset: datasetWrap, json: jsonArea, csv: fileInput, store: storeWrap, connector: urlInput, function: fn.root,
      join: joinBody && joinBody.root };
    var bodyWrap = el('div', 'cxb-modal-body');
    Object.keys(bodies).forEach(function (k) { if (bodies[k]) bodyWrap.appendChild(bodies[k]); });
    function showBody() {
      Object.keys(bodies).forEach(function (k) {
        if (bodies[k]) bodies[k].style.display = k === typeSel.value ? '' : 'none';
      });
    }
    on(typeSel, 'change', showBody);
    showBody();

    // Suggest the dataset's id as the source name until the user types their own.
    var nameEdited = false;
    on(nameInput, 'input', function () { nameEdited = true; });
    function syncDatasetName() {
      if (typeSel.value === 'dataset' && !nameEdited) {
        var picked = datasets[parseInt(datasetSel.value, 10)];
        if (picked) nameInput.value = picked.id;
      }
    }
    on(typeSel, 'change', syncDatasetName);
    on(datasetSel, 'change', syncDatasetName);
    syncDatasetName();

    var errEl = el('div', 'cxb-modal-err');

    var cancelBtn = button('Cancel', function () { close(null); });
    var addBtn = button('Add', function () { onAdd(); }, 'cxb-btn-primary');
    var footer = el('div', 'cxb-modal-footer');
    append(footer, [cancelBtn, addBtn]);

    append(modal, [heading, field('Name', nameInput), field('Source', typeSel), bodyWrap, errEl, footer]);
    overlay.appendChild(modal);
    // Floating + draggable (drag the title), with a click-through overlay, so
    // the chart stays visible while writing a data function / adding a source.
    overlay.classList.add('cxb-modal-float');
    makeDialogDraggable(modal, heading);
    on(overlay, 'click', function (ev) { if (ev.target === overlay) close(null); });
    (doc.body || doc.documentElement).appendChild(overlay);
    if (typeof nameInput.focus === 'function') nameInput.focus();

    /**
     * Validate + build the source, then resolve.
     * @returns {void}
     */
    function onAdd() {
      var name = (nameInput.value || '').trim();
      if (!name) return fail('Name is required');
      if (existingNames.indexOf(name) !== -1) return fail('A source named "' + name + '" already exists');
      var mode = typeSel.value;

      if (mode === 'dataset') {
        var picked = datasets[parseInt(datasetSel.value, 10)];
        if (!picked) return fail('Choose a dataset');
        var dsrc = { kind: 'dataset', id: picked.id };
        if (picked.store) dsrc.store = picked.store;
        return close({ name: name, source: dsrc });
      }

      if (mode === 'function') {
        var fsrc = fn.source();
        if (typeof fsrc === 'string') return fail(fsrc);
        return close({ name: name, source: fsrc });
      }

      if (mode === 'join') {
        try {
          return close({ name: name, source: joinBody.source() });
        } catch (e) { return fail(e.message); }
      }

      if (mode === 'store') {
        var sf = storeFileInput.files && storeFileInput.files[0];
        if (!sf) return fail('Choose a file to upload');
        var storeName = storeSel.value;
        setBusy('Uploading…');
        client.uploadDataset(sf, { store: storeName, title: name }).then(function (summary) {
          var src = { kind: 'dataset', id: summary.id };
          if (summary.store) src.store = summary.store;
          close({ name: name, source: src });
        }, function (e) { setBusy(null); fail('Upload failed: ' + (e && e.message || e)); });
        return;
      }

      if (mode === 'csv') {
        var f = fileInput.files && fileInput.files[0];
        if (!f) return fail('Choose a file');
        f.text().then(function (text) {
          try {
            var isCsv = /\.csv$/i.test(f.name);
            close({ name: name, source: buildDataSource(isCsv ? 'csv' : 'json', text) });
          } catch (e) { fail(e.message); }
        }, function (e) { fail('Could not read file: ' + (e && e.message || e)); });
        return;
      }
      try {
        var text = mode === 'connector' ? urlInput.value : jsonArea.value;
        close({ name: name, source: buildDataSource(mode, text) });
      } catch (e) { fail(e.message); }
    }

    /**
     * Toggle a busy state on the Add button during an async upload.
     * @param {?string} label - Busy label, or null to restore.
     * @returns {void}
     */
    function setBusy(label) {
      addBtn.disabled = !!label;
      addBtn.textContent = label || 'Add';
      if (label) errEl.textContent = '';
    }

    /**
     * Show an error inside the dialog.
     * @param {string} m - Message.
     * @returns {void}
     */
    function fail(m) { errEl.textContent = m; }

    /**
     * Close the dialog with a result.
     * @param {*} result - Resolution value.
     * @returns {void}
     */
    function close(result) {
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      resolve(result || null);
    }
  });
}

/**
 * The "Data function" body of the Add-data dialog: a language picker, one
 * checkbox per existing source (checked sources become the code's input
 * tables, named after the source — non-identifier names are sanitized), and a
 * code box seeded with a starter snippet for the chosen language.
 * @param {Document} doc - The owning document.
 * @param {string[]} refs - Existing source names.
 * @param {string[]} languages - Offered languages (`python` / `r`).
 * @returns {{root: HTMLElement, source: function}} The body, and a builder that
 *   returns the `kind:"function"` source (or an error message string).
 * @private
 */
function buildFunctionBody(doc, refs, languages) {
  var root = el('div', 'cxb-modal-fn');
  var langSel = el('select');
  languages.forEach(function (l) {
    var o = doc.createElement('option');
    o.value = l;
    o.textContent = l === 'r' ? 'R' : 'Python';
    langSel.appendChild(o);
  });
  var inputsWrap = el('div', 'cxb-modal-fn-inputs');
  var boxes = refs.map(function (ref, i) {
    var row = el('label', 'cxb-check');
    var box = el('input');
    box.type = 'checkbox';
    box.value = ref;
    box.checked = i === 0;
    var text = el('span');
    text.textContent = identifierFor(ref) + (identifierFor(ref) === ref ? '' : '  (' + ref + ')');
    row.appendChild(box);
    row.appendChild(text);
    inputsWrap.appendChild(row);
    return box;
  });
  var code = el('textarea', 'cxb-modal-json');
  var edited = false;
  on(code, 'input', function () { edited = true; });

  /**
   * A starter snippet for the chosen language over the first checked input.
   * @returns {string} The snippet.
   */
  function starter() {
    var first = boxes.filter(function (b) { return b.checked; })[0];
    var input = first ? identifierFor(first.value) : 'data';
    return langSel.value === 'r'
      ? '# Inputs are data.frames named after their sources (row names = row ids).\n' +
        '# Assign the output table to `result`.\nresult <- ' + input + '\n'
      : '# Inputs are pandas DataFrames named after their sources (index = row ids).\n' +
        '# Assign the output table to `result`.\nresult = ' + input + '\n';
  }
  function reseed() { if (!edited) code.value = starter(); }
  on(langSel, 'change', reseed);
  boxes.forEach(function (b) { on(b, 'change', reseed); });
  reseed();
  append(root, [field('Language', langSel), field('Inputs', inputsWrap), field('Code', code)]);

  return {
    root: root,
    source: function () {
      var picked = boxes.filter(function (b) { return b.checked; }).map(function (b) { return b.value; });
      if (!String(code.value || '').trim()) return 'Write the code (assign `result`)';
      var inputs = {};
      picked.forEach(function (ref) { inputs[identifierFor(ref)] = ref; });
      return { kind: 'function', language: langSel.value, code: code.value, inputs: inputs };
    }
  };
}

/**
 * A code-safe variable name for a source ref (letters, digits, `_`).
 * @param {string} ref - Source ref.
 * @returns {string} An identifier.
 * @private
 */
function identifierFor(ref) {
  var id = String(ref).replace(/[^A-Za-z0-9_]/g, '_');
  return /^[A-Za-z_]/.test(id) ? id : '_' + id;
}

/**
 * A data-source select paired with a key select listing that source's key
 * columns — its row id, then its row annotations and columns (the names a
 * join or relationship `on` accepts along the source's row axis). The key
 * list fills asynchronously once the source's data resolves; until then, or
 * when it can't resolve, only the row id is offered.
 * @param {string[]} refs - Source names to offer.
 * @param {string} initialRef - The initially selected source.
 * @param {object} sources - The spec's `data` map (for each source's row axis).
 * @param {function(string): Promise<?object>} [dataOf] - Resolves a source's data.
 * @returns {{sourceSel: HTMLElement, keySel: HTMLElement, value: function}} The
 *   two selects, and `value()` -> `{ref, key}` (`key` '' = the row id).
 * @private
 */
function sourceKeyPicker(refs, initialRef, sources, dataOf) {
  var keySel = el('select');
  keySel.setAttribute('title', 'Key: the row id, an annotation, or a column');
  var token = 0;   // ignores a slow resolve that a newer source pick superseded
  var sourceSel = selectField(refs, initialRef, function () { fillKeys(); });
  sourceSel.setAttribute('title', 'Data source');

  /**
   * Append an option.
   * @param {HTMLElement} host - A select or optgroup.
   * @param {string} value - Option value.
   * @param {string} label - Option text.
   * @returns {void}
   */
  function addOption(host, value, label) {
    var o = el('option');
    o.value = value;
    o.textContent = label;
    host.appendChild(o);
  }

  /**
   * Refill the key list for the selected source.
   * @returns {void}
   */
  function fillKeys() {
    var ref = sourceSel.value;
    var mine = ++token;
    keySel.innerHTML = '';
    addOption(keySel, '', 'Row id');
    keySel.value = '';
    Promise.resolve(dataOf ? dataOf(ref) : null).then(function (data) {
      if (mine !== token || !data) return;
      var fields;
      try {
        fields = tableFields(data, sourceAxis(ref, sources));
      } catch (e) {
        return;
      }
      [['Annotations', fields.annotations], ['Columns', fields.columns]].forEach(function (pair) {
        if (!pair[1].length) return;
        var group = el('optgroup');
        group.label = pair[0];
        pair[1].forEach(function (name) { addOption(group, name, name); });
        keySel.appendChild(group);
      });
      keySel.value = '';
    });
  }
  fillKeys();

  return {
    sourceSel: sourceSel,
    keySel: keySel,
    value: function () { return { ref: sourceSel.value, key: keySel.value || '' }; }
  };
}

/**
 * The "Join two sources" body of the Add-data dialog: a source + key picker
 * for each side and the join type.
 * @param {Document} doc - The owning document.
 * @param {string[]} refs - Existing source names (at least two).
 * @param {object} spec - The current spec (for each source's row axis).
 * @param {function(string): Promise<?object>} [dataOf] - Resolves a source's data.
 * @returns {{root: HTMLElement, source: function}} The body, and a builder that
 *   returns the `kind:"join"` source (throws with a message when incomplete).
 * @private
 */
function buildJoinBody(doc, refs, spec, dataOf) {
  var root = el('div', 'cxb-modal-join');
  var leftPick = sourceKeyPicker(refs, refs[0], spec.data || {}, dataOf);
  var rightPick = sourceKeyPicker(refs, refs[1], spec.data || {}, dataOf);
  var leftRow = el('div', 'cxb-links-pick');
  append(leftRow, [leftPick.sourceSel, leftPick.keySel]);
  var rightRow = el('div', 'cxb-links-pick');
  append(rightRow, [rightPick.sourceSel, rightPick.keySel]);
  var howSel = selectField(JOIN_TYPES, 'inner', function () { /* read on Add */ });
  labelOptions(howSel, {
    inner: 'Only rows that match on both sides',
    left: 'Every left row (blank where unmatched)',
    right: 'Every right row (blank where unmatched)',
    outer: 'Every row from both sides'
  });
  append(root, [field('Left source and key', leftRow), field('Right source and key', rightRow), field('Keep', howSel)]);
  return {
    root: root,
    source: function () {
      var left = leftPick.value();
      var right = rightPick.value();
      return buildJoinSource(spec, { left: left.ref, right: right.ref, leftKey: left.key, rightKey: right.key, how: howSel.value });
    }
  };
}

/**
 * The "Links" dialog: how a selection shows in related panels (the marking
 * mode), the declared cross-source links (each removable), and pickers to
 * link two more sources on a key. Edits apply to a working copy; nothing
 * changes until Apply.
 * @param {Document} doc - The owning document.
 * @param {object} spec - The current spec (not modified).
 * @param {function(string): Promise<?object>} [dataOf] - Resolves a source's data.
 * @returns {Promise<?{relationships: (Array|undefined), markingMode: (string|undefined)}>}
 *   The edited links, or null when cancelled.
 * @private
 */
function openLinksDialog(doc, spec, dataOf) {
  var refs = Object.keys(spec.data || {});
  var working = spec;
  return new Promise(function (resolve) {
    var overlay = modalOverlay();
    var modal = el('div', 'cxb-modal');

    var heading = el('h3', 'cxb-modal-title');
    heading.textContent = 'Linked selection';
    var intro = el('p', 'cxb-links-intro');
    intro.textContent = 'Link two data sources on a key: selecting marks in a panel on one source then marks ' +
      'the related rows in panels on the other. Sources combined with “+ Data → Join two sources” are linked already.';

    var modeSel = selectField(MARKING_MODES, working.markingMode || 'focus', function (value) {
      working = setMarkingMode(working, value);
    });
    labelOptions(modeSel, {
      focus: 'Focus: grey out everything else',
      highlight: 'Highlight: outline the related rows',
      ghost: 'Ghost: fade everything else',
      filter: 'Filter: narrow related panels to the selection (cross-filter)'
    });

    var errEl = el('div', 'cxb-modal-err');
    var list = el('div', 'cxb-links-list');

    /**
     * Redraw the list of declared links.
     * @returns {void}
     */
    function renderList() {
      list.innerHTML = '';
      var rels = working.relationships || [];
      if (!rels.length) {
        var none = el('div', 'cxb-links-none');
        none.textContent = 'No links yet.';
        list.appendChild(none);
      }
      rels.forEach(function (rel, i) {
        var row = el('div', 'cxb-links-row');
        var text = el('span');
        text.textContent = describeLink(working, rel);
        var remove = button('×', function () {
          working = removeRelationship(working, i);
          renderList();
        });
        remove.setAttribute('title', 'Remove this link');
        remove.setAttribute('aria-label', 'Remove link ' + text.textContent);
        append(row, [text, remove]);
        list.appendChild(row);
      });
    }
    renderList();

    var leftPick = sourceKeyPicker(refs, refs[0], spec.data || {}, dataOf);
    var rightPick = sourceKeyPicker(refs, refs[1], spec.data || {}, dataOf);
    var leftRow = el('div', 'cxb-links-pick');
    append(leftRow, [leftPick.sourceSel, leftPick.keySel]);
    var rightRow = el('div', 'cxb-links-pick');
    append(rightRow, [rightPick.sourceSel, rightPick.keySel]);
    var linkBtn = button('+ Link', function () {
      var left = leftPick.value();
      var right = rightPick.value();
      try {
        working = addRelationship(working, { left: left.ref, right: right.ref, leftKey: left.key, rightKey: right.key });
      } catch (e) {
        errEl.textContent = e.message;
        return;
      }
      errEl.textContent = '';
      renderList();
    });

    var cancelBtn = button('Cancel', function () { close(null); });
    var applyBtn = button('Apply', function () {
      close({ relationships: working.relationships, markingMode: working.markingMode });
    }, 'cxb-btn-primary');
    var footer = el('div', 'cxb-modal-footer');
    append(footer, [cancelBtn, applyBtn]);

    append(modal, [heading, intro, field('When you select marks', modeSel), field('Links', list),
      field('Link this source and key', leftRow), field('to this source and key', rightRow), linkBtn, errEl, footer]);
    overlay.appendChild(modal);
    on(overlay, 'click', function (ev) { if (ev.target === overlay) close(null); });
    (doc.body || doc.documentElement).appendChild(overlay);

    /**
     * Close the dialog with a result.
     * @param {*} result - Resolution value.
     * @returns {void}
     */
    function close(result) {
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      resolve(result || null);
    }
  });
}

/** The plain-words names of a limit's comparison, in the order they are offered. */
var INSIGHT_COMPARISONS = [
  { op: 'lt', label: 'is below' },
  { op: 'le', label: 'is at most' },
  { op: 'gt', label: 'is above' },
  { op: 'ge', label: 'is at least' }
];

/**
 * The "Insights" dialog: a switch for the findings strip above the dashboard, the limits to watch in
 * plain words ("IL6 is above 25"), how many findings to show and, with several data sets, which to
 * check. Edits apply to a working copy; nothing is written until Apply.
 * @param {Document} doc - The owning document.
 * @param {object} spec - The current spec (not modified).
 * @param {string[]} refs - The data sources the checks run on (narrowed copies left out).
 * @param {{source: string, field: string}[]} measures - The numeric fields a limit can watch.
 * @returns {Promise<?{insights: ?object}>} The new `insights` block (null to switch insights off),
 *   or null when cancelled.
 * @private
 */
function openInsightsDialog(doc, spec, refs, measures) {
  var existing = spec.insights && typeof spec.insights === 'object' ? spec.insights : null;
  var DEFAULT_MAX = 6;
  var options = measures.slice();
  // Limits already in the spec keep working even when their field is not (or no longer) in the data.
  var limits = ((existing && existing.thresholds) || []).map(function (t) {
    var index = -1;
    options.forEach(function (m, i) {
      if (index === -1 && m.field === t.field && (!t.source || m.source === t.source)) index = i;
    });
    if (index === -1) {
      options.push({ source: t.source || refs[0] || '', field: t.field, missing: true });
      index = options.length - 1;
    }
    return { measure: index, op: t.op || 'gt', value: t.value == null ? '' : String(t.value), label: t.label || '' };
  });
  var enabled = !!existing;
  var checked = {};
  refs.forEach(function (ref) { checked[ref] = !(existing && existing.sources) || existing.sources.indexOf(ref) !== -1; });
  return new Promise(function (resolve) {
    var overlay = modalOverlay();
    var modal = el('div', 'cxb-modal cxb-ins-modal');
    var heading = el('h3', 'cxb-modal-title');
    heading.textContent = 'Insights';
    var intro = el('p', 'cxb-links-intro');
    intro.textContent = 'Show a short list of findings above the dashboard: what stands out in your data. They come ' +
      'from fixed checks on your numbers (no AI), and every finding shows the figures behind it.';

    var switchRow = el('label', 'cxb-ins-switch');
    var switchBox = el('input');
    switchBox.type = 'checkbox';
    switchBox.checked = enabled;
    var switchText = el('span');
    switchText.textContent = 'Show insights above this dashboard';
    append(switchRow, [switchBox, switchText]);

    var scroller = el('div', 'cxb-ins-scroll');

    var looks = el('div', 'cxb-ins-section');
    var looksTitle = el('h4');
    looksTitle.textContent = 'What it looks for';
    var looksList = el('ul');
    ['Groups that differ: a measure that is clearly different between the groups of a category, such as between treatment arms.',
     'Unusual values: values far outside the rest of the data.',
     'Your limits: records that break a limit you set below.'].forEach(function (text) {
      var li = el('li');
      li.textContent = text;
      looksList.appendChild(li);
    });
    append(looks, [looksTitle, looksList]);

    var limitsSection = el('div', 'cxb-ins-section');
    var limitsTitle = el('h4');
    limitsTitle.textContent = 'Your limits (optional)';
    var limitsHelp = el('p', 'cxb-links-none');
    limitsHelp.textContent = 'Flag the records that break a limit, such as a quality score that is too low.';
    var limitsList = el('div', 'cxb-ins-limits');
    var addLimit = button('+ Add a limit', function () {
      limits.push({ measure: 0, op: 'gt', value: '', label: '' });
      renderLimits();
    });
    var errEl = el('div', 'cxb-modal-err');
    append(limitsSection, [limitsTitle, limitsHelp, limitsList, addLimit]);

    var optionsSection = el('div', 'cxb-ins-section');
    var optionsTitle = el('h4');
    optionsTitle.textContent = 'How many findings to show';
    var maxRow = el('label', 'cxb-ins-max');
    var maxText = el('span');
    maxText.textContent = 'Show at most';
    var maxInput = el('input');
    maxInput.type = 'number';
    maxInput.min = '1';
    maxInput.max = '50';
    maxInput.value = String(existing && existing.max ? existing.max : DEFAULT_MAX);
    var maxTail = el('span');
    maxTail.textContent = 'findings';
    append(maxRow, [maxText, maxInput, maxTail]);
    append(optionsSection, [optionsTitle, maxRow]);

    var sourceBoxes = {};
    var sourcesSection = null;
    if (refs.length > 1) {
      sourcesSection = el('div', 'cxb-ins-section');
      var sourcesTitle = el('h4');
      sourcesTitle.textContent = 'Which data to check';
      sourcesSection.appendChild(sourcesTitle);
      refs.forEach(function (ref) {
        var row = el('label', 'cxb-ins-source');
        var box = el('input');
        box.type = 'checkbox';
        box.checked = checked[ref];
        on(box, 'change', function () { checked[ref] = box.checked; });
        var text = el('span');
        text.textContent = ref;
        append(row, [box, text]);
        sourcesSection.appendChild(row);
        sourceBoxes[ref] = box;
      });
    }

    /**
     * Redraw the rows of limits.
     * @returns {void}
     */
    function renderLimits() {
      limitsList.innerHTML = '';
      if (!limits.length) {
        var none = el('div', 'cxb-links-none');
        none.textContent = 'No limits yet.';
        limitsList.appendChild(none);
      }
      limits.forEach(function (limit, i) {
        var row = el('div', 'cxb-ins-limit');
        var measure = el('select');
        measure.setAttribute('aria-label', 'Measure to watch');
        options.forEach(function (m, k) {
          var o = doc.createElement('option');
          o.value = String(k);
          o.textContent = m.field + (refs.length > 1 ? ' — ' + m.source : '') + (m.missing ? ' (not in the data)' : '');
          measure.appendChild(o);
        });
        measure.value = String(limit.measure);
        on(measure, 'change', function () { limit.measure = Number(measure.value); });
        var comparison = el('select');
        comparison.setAttribute('aria-label', 'Comparison');
        INSIGHT_COMPARISONS.forEach(function (c) {
          var o = doc.createElement('option');
          o.value = c.op;
          o.textContent = c.label;
          comparison.appendChild(o);
        });
        comparison.value = limit.op;
        on(comparison, 'change', function () { limit.op = comparison.value; });
        var value = el('input');
        value.type = 'number';
        value.step = 'any';
        value.placeholder = 'a number';
        value.setAttribute('aria-label', 'The limit');
        value.value = limit.value;
        on(value, 'input', function () { limit.value = value.value; });
        var label = el('input');
        label.type = 'text';
        label.placeholder = 'Name it (optional), e.g. Quality too low';
        label.setAttribute('aria-label', 'Name');
        label.value = limit.label;
        on(label, 'input', function () { limit.label = label.value; });
        var remove = button('×', function () { limits.splice(i, 1); renderLimits(); });
        remove.setAttribute('title', 'Remove this limit');
        remove.setAttribute('aria-label', 'Remove limit ' + (i + 1));
        var first = el('div', 'cxb-ins-limit-top');
        append(first, [measure, comparison, value, remove]);
        append(row, [first, label]);
        limitsList.appendChild(row);
      });
      addLimit.disabled = !options.length;
      addLimit.title = options.length ? '' : 'This dashboard has no numeric data to set a limit on.';
    }
    renderLimits();

    function syncEnabled() {
      enabled = switchBox.checked;
      scroller.className = 'cxb-ins-scroll' + (enabled ? '' : ' cxb-ins-off');
    }
    on(switchBox, 'change', syncEnabled);
    syncEnabled();

    var cancelBtn = button('Cancel', function () { close(null); });
    var applyBtn = button('Apply', function () {
      if (!enabled) { close({ insights: null }); return; }
      var thresholds = [];
      for (var i = 0; i < limits.length; i++) {
        var number = parseFloat(limits[i].value);
        if (limits[i].value === '' || !isFinite(number)) {
          errEl.textContent = 'Type a number for each limit, or remove the ones you don’t need.';
          return;
        }
        var m = options[limits[i].measure];
        var threshold = { field: m.field, op: limits[i].op, value: number, source: m.source };
        if (limits[i].label.trim()) threshold.label = limits[i].label.trim();
        thresholds.push(threshold);
      }
      var insights = {};
      if (thresholds.length) insights.thresholds = thresholds;
      var picked = refs.filter(function (ref) { return checked[ref]; });
      if (refs.length > 1 && picked.length && picked.length < refs.length) insights.sources = picked;
      var max = parseInt(maxInput.value, 10);
      if (isFinite(max) && max >= 1 && max !== DEFAULT_MAX) insights.max = Math.min(max, 50);
      close({ insights: insights });
    }, 'cxb-btn-primary');
    var footer = el('div', 'cxb-modal-footer');
    append(footer, [cancelBtn, applyBtn]);

    append(scroller, [looks, limitsSection, optionsSection].concat(sourcesSection ? [sourcesSection] : []));
    append(modal, [heading, intro, switchRow, scroller, errEl, footer]);
    overlay.appendChild(modal);
    on(overlay, 'click', function (ev) { if (ev.target === overlay) close(null); });
    (doc.body || doc.documentElement).appendChild(overlay);
    var unfreeze = freezePageScroll(doc);

    /**
     * Close the dialog with a result.
     * @param {*} result - Resolution value.
     * @returns {void}
     */
    function close(result) {
      unfreeze();
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      resolve(result || null);
    }
  });
}

/**
 * Stop the page behind a dialog from scrolling while the dialog is open.
 * @param {Document} doc - The owning document.
 * @returns {function(): void} Restores the page's scrolling.
 * @private
 */
function freezePageScroll(doc) {
  var scrollers = [doc.documentElement, doc.body].filter(function (node) { return node && node.style; });
  var frozen = scrollers.map(function (node) { return node.style.overflow; });
  scrollers.forEach(function (node) { node.style.overflow = 'hidden'; });
  return function () { scrollers.forEach(function (node, i) { node.style.overflow = frozen[i]; }); };
}

/**
 * What a storyboard step applies, as one line ("filters: 2 · case = P007 · focus: case").
 * @param {object} step - A storyboard step.
 * @returns {string} The summary.
 * @private
 */
function describeStoryStep(step) {
  var parts = [];
  if (step.scheme) parts.push('filters: scheme "' + step.scheme + '"');
  else if (step.filters && step.filters.length) parts.push('filters: ' + step.filters.length);
  else parts.push('no filters');
  Object.keys(step.params || {}).forEach(function (name) { parts.push(name + ' = ' + step.params[name]); });
  if (step.focus) parts.push('focus: ' + step.focus);
  return parts.join(' · ');
}

/**
 * The "Storyboard" dialog: the steps of a guided tour (title, narration, what each applies), each
 * reorderable and removable, and "+ Step from the current view" to snapshot the live filters and
 * parameters. Edits apply to a working copy.
 * @param {Document} doc - The owning document.
 * @param {object} spec - The current spec (not modified).
 * @param {{filters: object[], params: object}} live - The live view to snapshot.
 * @returns {Promise<?{title: string, steps: object[]}>} The new storyboard, or null when cancelled.
 * @private
 */
function openStoryboardDialog(doc, spec, live) {
  var board = spec.storyboard || {};
  var steps = JSON.parse(JSON.stringify(board.steps || []));
  var changed = null;
  return new Promise(function (resolve) {
    var overlay = modalOverlay();
    var modal = el('div', 'cxb-modal cxb-story-modal');
    var heading = el('h3', 'cxb-modal-title');
    heading.textContent = 'Storyboard';
    var intro = el('p', 'cxb-links-intro');
    intro.textContent = 'A guided tour of this dashboard. Set the filters and parameters you want to show, then ' +
      'add a step from the current view and write what it shows. Every step is the whole view, so going back works.';
    var titleInput = el('input');
    titleInput.type = 'text';
    titleInput.value = board.title || '';
    titleInput.setAttribute('placeholder', 'Tour title (optional)');
    var list = el('div', 'cxb-links-list cxb-story-list');
    var focusSel = selectField([''].concat(Object.keys(spec.panels || {})), '', function () {});
    var errEl = el('div', 'cxb-modal-err');

    /**
     * Redraw the steps.
     * @returns {void}
     */
    function renderList() {
      list.innerHTML = '';
      if (!steps.length) {
        var none = el('div', 'cxb-links-none');
        none.textContent = 'No steps yet.';
        list.appendChild(none);
      }
      steps.forEach(function (step, i) {
        var row = el('div', 'cxb-links-row cxb-story-row');
        var body = el('span');
        var title = el('input');
        title.type = 'text';
        title.value = step.title || '';
        title.setAttribute('placeholder', 'Step ' + (i + 1) + ' title');
        on(title, 'input', function () { if (title.value) step.title = title.value; else delete step.title; });
        var text = el('textarea');
        text.value = step.narration || '';
        text.setAttribute('rows', '4');
        text.setAttribute('placeholder', 'What this step shows');
        on(text, 'input', function () { if (text.value) step.narration = text.value; else delete step.narration; });
        var what = el('span', 'cxb-links-none');
        what.textContent = describeStoryStep(step);
        append(body, [title, text, what]);
        var up = button('↑', function () { if (i > 0) { steps.splice(i - 1, 0, steps.splice(i, 1)[0]); renderList(); } });
        var down = button('↓', function () { if (i < steps.length - 1) { steps.splice(i + 1, 0, steps.splice(i, 1)[0]); renderList(); } });
        var remove = button('×', function () { steps.splice(i, 1); renderList(); });
        up.setAttribute('title', 'Move up');
        down.setAttribute('title', 'Move down');
        remove.setAttribute('title', 'Remove this step');
        remove.setAttribute('aria-label', 'Remove step ' + (i + 1));
        append(row, [body, up, down, remove]);
        list.appendChild(row);
      });
    }
    renderList();

    var addBtn = button('+ Step from the current view', function () {
      var step = { title: 'Step ' + (steps.length + 1) };
      var given = {};
      Object.keys(live.params || {}).forEach(function (name) {
        var def = (spec.params || {})[name];
        var dflt = def && typeof def === 'object' ? def.value : def;
        if (live.params[name] !== dflt) given[name] = live.params[name];
      });
      if (Object.keys(given).length) step.params = given;
      if (live.filters && live.filters.length) step.filters = JSON.parse(JSON.stringify(live.filters));
      if (focusSel.value) step.focus = focusSel.value;
      steps.push(step);
      renderList();
    });

    var cancelBtn = button('Cancel', function () { close(null); });
    var applyBtn = button('Apply', function () {
      changed = { title: titleInput.value.trim(), steps: steps };
      close(changed);
    }, 'cxb-btn-primary');
    var footer = el('div', 'cxb-modal-footer');
    append(footer, [cancelBtn, applyBtn]);
    var stepsField = field('Steps', list);
    stepsField.className += ' cxb-story-steps';
    append(modal, [heading, intro, field('Title', titleInput), stepsField,
      field('Bring this panel into view (for the next step)', focusSel), addBtn, errEl, footer]);
    overlay.appendChild(modal);
    on(overlay, 'click', function (ev) { if (ev.target === overlay) close(null); });
    (doc.body || doc.documentElement).appendChild(overlay);
    // The page behind must not scroll while the steps do: freeze it for as long as the dialog is open.
    var unfreeze = freezePageScroll(doc);

    /**
     * Close the dialog with a result.
     * @param {*} result - Resolution value.
     * @returns {void}
     */
    function close(result) {
      unfreeze();
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      resolve(result || null);
    }
  });
}

/**
 * The "ƒx Fields" dialog: per data source, list its calculated fields (each
 * removable) and add one — a formula over the source's fields, or bins of a
 * numeric column — with live validation and a preview computed by the engine's
 * own static API (`CanvasXpress.validateCalculatedField` /
 * `applyCalculatedFields`). Without that API (an older CanvasXpress) the
 * dialog explains why fields can't be added. Edits apply to a working copy.
 * @param {Document} doc - The owning document.
 * @param {object} spec - The current spec (not modified).
 * @param {function(string): Promise<?object>} rawDataOf - A source's data
 *   without its calculated fields.
 * @param {function} [CX] - The CanvasXpress library.
 * @returns {Promise<?object>} ref -> the source's new `calculatedFields`
 *   (empty to remove) for every source touched, or null when cancelled.
 * @private
 */
function openFieldsDialog(doc, spec, rawDataOf, CX) {
  var refs = Object.keys(spec.data || {}).filter(function (ref) {
    return spec.data[ref] && spec.data[ref].kind !== 'live';
  });
  var engineReady = !!(CX && typeof CX.applyCalculatedFields === 'function' &&
    typeof CX.validateCalculatedField === 'function');
  var working = spec;
  var touched = {};
  var raw = null;          // the selected source's data without fields
  var token = 0;           // ignores a slow resolve superseded by a newer pick
  return new Promise(function (resolve) {
    var overlay = modalOverlay();
    var modal = el('div', 'cxb-modal');
    var heading = el('h3', 'cxb-modal-title');
    heading.textContent = 'Calculated fields';
    var intro = el('p', 'cxb-links-intro');
    intro.textContent = 'A field is computed once on a data source, so every panel, Filters panel, join and ' +
      'link on that source can use it, like a column in the source itself.';

    var sourceSel = selectField(refs, refs[0], function () { loadSource(); });
    var list = el('div', 'cxb-links-list');
    var nameInput = el('input');
    nameInput.type = 'text';
    nameInput.setAttribute('placeholder', 'Field name (e.g. PerUnit)');
    var targetSel = selectField(['variable', 'sampleAnnotation'], 'variable', function () { check(); });
    labelOptions(targetSel, { variable: 'A number column', sampleAnnotation: 'A category (annotation)' });
    var modeSel = selectField(['formula', 'bin'], 'formula', function () { showMode(); check(); });
    labelOptions(modeSel, { formula: 'A formula', bin: 'Bins of a number column' });
    var formula = el('textarea', 'cxb-modal-json');
    formula.setAttribute('placeholder', 'e.g. Revenue / Units   ·   Revenue / sum(Revenue)   ·   Age >= 50 ? "50+" : "<50"');
    on(formula, 'input', function () { check(); });
    var palette = el('div', 'cxb-links-none');
    var binField = el('select');
    var binMethod = selectField(['equalWidth', 'quantile', 'percentile'], 'equalWidth', function () { check(); });
    labelOptions(binMethod, { equalWidth: 'Equal width', quantile: 'Quantiles (equal counts)', percentile: 'Percent of range' });
    var binCount = el('input');
    binCount.type = 'number';
    binCount.min = '1';
    binCount.value = '4';
    on(binField, 'change', function () { check(); });
    on(binCount, 'input', function () { check(); });
    var formulaWrap = el('div');
    append(formulaWrap, [field('Formula', formula), palette]);
    var binWrap = el('div', 'cxb-links-pick');
    append(binWrap, [binField, binMethod, binCount]);
    var status = el('div', 'cxb-links-none');
    var errEl = el('div', 'cxb-modal-err');
    var addBtn = button('+ Add field', function () { onAdd(); });

    /**
     * The definition described by the inputs.
     * @returns {object} A calculated-field definition.
     */
    function candidate() {
      var name = (nameInput.value || '').trim();
      if (modeSel.value === 'bin') {
        var bins = parseInt(binCount.value, 10);
        return { name: name, target: 'sampleAnnotation',
          bin: { field: binField.value, method: binMethod.value, bins: bins > 0 ? bins : 4 } };
      }
      var def = { name: name, formula: formula.value || '' };
      if (targetSel.value !== 'variable') def.target = targetSel.value;
      return def;
    }

    /**
     * The selected source's fields as saved in the working copy.
     * @returns {Array} Its calculated-field definitions.
     */
    function currentDefs() {
      return (working.data[sourceSel.value] && working.data[sourceSel.value].calculatedFields) || [];
    }

    /**
     * The field names a formula can use: the source's variables and sample
     * annotations, including the fields already defined on it.
     * @returns {string[]} Names.
     */
    function fieldNames() {
      if (!raw || !engineReady) return [];
      var data = CX.applyCalculatedFields(raw, currentDefs()).data;
      return data.y.vars.concat(Object.keys(data.x || {}));
    }

    /**
     * Show the formula or the bin inputs.
     * @returns {void}
     */
    function showMode() {
      var bin = modeSel.value === 'bin';
      formulaWrap.style.display = bin ? 'none' : '';
      binWrap.style.display = bin ? '' : 'none';
      targetSel.disabled = bin;   // bins are categories
    }

    /**
     * Validate the inputs and show a preview of the first values.
     * @returns {boolean} True when the field can be added.
     */
    function check() {
      errEl.textContent = '';
      if (!engineReady) {
        status.textContent = 'This CanvasXpress version cannot compute dashboard fields ' +
          '(it needs CanvasXpress.applyCalculatedFields). Update CanvasXpress to add them.';
        addBtn.disabled = true;
        return false;
      }
      if (!raw) {
        status.textContent = 'Loading the source’s data…';
        addBtn.disabled = true;
        return false;
      }
      var def = candidate();
      if (modeSel.value !== 'bin') {
        if (!def.formula.trim()) { status.textContent = ''; addBtn.disabled = true; return false; }
        var verdict = CX.validateCalculatedField(def.formula, fieldNames());
        if (!verdict.ok) { status.textContent = '✗ ' + verdict.error; addBtn.disabled = true; return false; }
      } else if (!def.bin.field) {
        status.textContent = 'Choose a number column to bin.';
        addBtn.disabled = true;
        return false;
      }
      var probe = Object.assign({}, def, { name: def.name || '__preview__' });
      var result = CX.applyCalculatedFields(raw, currentDefs().concat([probe]));
      if (result.errors.length) {
        status.textContent = '✗ ' + result.errors[result.errors.length - 1].message;
        addBtn.disabled = true;
        return false;
      }
      var data = result.data;
      var values = (def.target === 'sampleAnnotation' || def.bin)
        ? data.x[probe.name] : data.y.data[data.y.vars.indexOf(probe.name)];
      status.textContent = '✓ ' + data.y.smps.slice(0, 4).map(function (s, i) {
        var v = values[i];
        return s + ': ' + (typeof v === 'number' ? Math.round(v * 1000) / 1000 : v);
      }).join(' · ') + (data.y.smps.length > 4 ? ' …' : '');
      addBtn.disabled = false;
      return true;
    }

    /**
     * Redraw the selected source's field list.
     * @returns {void}
     */
    function renderList() {
      list.innerHTML = '';
      var defs = currentDefs();
      if (!defs.length) {
        var none = el('div', 'cxb-links-none');
        none.textContent = 'No calculated fields on this source yet.';
        list.appendChild(none);
      }
      defs.forEach(function (def) {
        var row = el('div', 'cxb-links-row');
        var text = el('span');
        text.textContent = describeCalculatedField(def);
        var remove = button('×', function () {
          working = removeCalculatedField(working, sourceSel.value, def.name);
          touched[sourceSel.value] = true;
          renderList();
          check();
        });
        remove.setAttribute('title', 'Remove this field');
        remove.setAttribute('aria-label', 'Remove field ' + def.name);
        append(row, [text, remove]);
        list.appendChild(row);
      });
    }

    /**
     * Load the selected source's data, then refresh the list, palette and bins.
     * @returns {void}
     */
    function loadSource() {
      var ref = sourceSel.value;
      var mine = ++token;
      raw = null;
      renderList();
      check();
      Promise.resolve(rawDataOf ? rawDataOf(ref) : null).then(function (data) {
        if (mine !== token) return;
        raw = data;
        var names = fieldNames();
        palette.textContent = names.length ? 'Fields: ' + names.join(', ') +
          '. Functions: sum, mean, median, sd, count, min, max (over the column), log2, sqrt, abs, round…' : '';
        binField.innerHTML = '';
        var numeric = raw && engineReady ? CX.applyCalculatedFields(raw, currentDefs()).data.y.vars : [];
        numeric.forEach(function (n) {
          var o = el('option');
          o.value = n;
          o.textContent = n;
          binField.appendChild(o);
        });
        binField.value = numeric[0] || '';
        check();
      });
    }

    /**
     * Add (or replace) the described field in the working copy.
     * @returns {void}
     */
    function onAdd() {
      if (!check()) return;
      var def = candidate();
      if (!def.name) { errEl.textContent = 'Give the field a name'; return; }
      try {
        working = setCalculatedField(working, sourceSel.value, def);
      } catch (e) {
        errEl.textContent = e.message;
        return;
      }
      touched[sourceSel.value] = true;
      nameInput.value = '';
      formula.value = '';
      renderList();
      loadSource();
    }

    var cancelBtn = button('Cancel', function () { close(null); });
    var applyBtn = button('Apply', function () {
      var out = {};
      Object.keys(touched).forEach(function (ref) {
        out[ref] = (working.data[ref] && working.data[ref].calculatedFields) || [];
      });
      close(out);
    }, 'cxb-btn-primary');
    var footer = el('div', 'cxb-modal-footer');
    append(footer, [cancelBtn, applyBtn]);

    append(modal, [heading, intro, field('Data source', sourceSel), field('Fields', list),
      field('New field', nameInput), field('Makes', targetSel), field('From', modeSel),
      formulaWrap, binWrap, status, addBtn, errEl, footer]);
    overlay.appendChild(modal);
    on(overlay, 'click', function (ev) { if (ev.target === overlay) close(null); });
    (doc.body || doc.documentElement).appendChild(overlay);
    showMode();
    loadSource();

    /**
     * Close the dialog with a result.
     * @param {*} result - Resolution value.
     * @returns {void}
     */
    function close(result) {
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      resolve(result || null);
    }
  });
}

/**
 * The significance-brackets picker (stat-inference). Lets the author add pairwise
 * comparison rows (group A vs group B + a p-value computed upstream), choose a
 * multiple-testing correction and what each bracket prints, then returns a
 * statInference config block (via buildPanelStatInference) plus a suggested
 * setMaxX headroom. Bracket heights are auto-stacked above the data.
 *
 * @param {Document} doc - The owning document.
 * @param {object} ctx - {groups:[names], minValue, maxValue, prefill:config}.
 * @returns {Promise<?{statInference:object, setMaxX:number}>} The block, or null.
 */
function openSignificanceDialog(doc, ctx) {
  var groups = ctx.groups || [];
  var prefill = ctx.prefill || {};
  var prior = prefill.statInference || {};
  // Seed rows from an existing statInference block, else one default comparison.
  var rows = Array.isArray(prior.comparisons) && prior.comparisons.length
    ? prior.comparisons.map(function (c) {
        return { a: (c.groups || [])[0], b: (c.groups || [])[1], p: c.p != null ? c.p : 0.01 };
      })
    : [{ a: groups[0], b: groups[1], p: 0.01 }];
  return new Promise(function (resolve) {
    var overlay = modalOverlay();
    var modal = el('div', 'cxb-modal');
    var heading = el('h3', 'cxb-modal-title');
    heading.textContent = 'Significance brackets';
    var intro = el('p', 'cxb-links-intro');
    intro.textContent = 'Compare pairs of groups. Each p-value is computed upstream (R / Python / your ' +
      'server); the dashboard draws the bracket and applies the correction. Stars reflect the adjusted p.';

    var methodSel = selectField(['BH', 'bonferroni', 'BY', 'holm', 'hochberg', 'none'],
      (prior.correction && prior.correction.method) || 'BH', function () {});
    labelOptions(methodSel, { BH: 'Benjamini-Hochberg (FDR)', bonferroni: 'Bonferroni', BY: 'Benjamini-Yekutieli',
      holm: 'Holm', hochberg: 'Hochberg', none: 'No correction' });
    var annotateSel = selectField(['stars', 'padj', 'p'], prior.annotate || 'stars', function () {});
    labelOptions(annotateSel, { stars: 'Stars (**)', padj: 'Adjusted p', p: 'Raw p' });

    var list = el('div', 'cxb-links-list');
    var errEl = el('div', 'cxb-modal-err');

    function groupSelect(selected) {
      var sel = selectField(groups, groups.indexOf(selected) >= 0 ? selected : groups[0], function () {});
      return sel;
    }
    function renderRows() {
      list.innerHTML = '';
      rows.forEach(function (rowDef, i) {
        var row = el('div', 'cxb-links-row');
        var aSel = groupSelect(rowDef.a);
        on(aSel, 'change', function () { rows[i].a = aSel.value; });
        var vs = el('span'); vs.textContent = 'vs';
        var bSel = groupSelect(rowDef.b);
        on(bSel, 'change', function () { rows[i].b = bSel.value; });
        var pIn = el('input');
        pIn.type = 'number'; pIn.step = 'any'; pIn.min = '0'; pIn.max = '1';
        pIn.value = String(rowDef.p);
        pIn.setAttribute('placeholder', 'p-value');
        on(pIn, 'input', function () { rows[i].p = parseFloat(pIn.value); });
        var remove = button('×', function () { rows.splice(i, 1); renderRows(); });
        remove.setAttribute('title', 'Remove this comparison');
        append(row, [aSel, vs, bSel, pIn, remove]);
        list.appendChild(row);
      });
      if (!rows.length) {
        var none = el('div', 'cxb-links-none');
        none.textContent = 'No comparisons yet — add one.';
        list.appendChild(none);
      }
    }
    var addBtn = button('+ Add comparison', function () {
      rows.push({ a: groups[0], b: groups[1], p: 0.01 });
      renderRows();
    });

    var cancelBtn = button('Cancel', function () { close(null); });
    // Offered only when the panel already carries significance brackets, so the
    // author can take them off entirely (the Apply path always keeps ≥1 bracket).
    var hasExisting = Array.isArray(prior.comparisons) && prior.comparisons.length > 0;
    var removeBtn = hasExisting ? button('Remove brackets', function () { close({ remove: true }); }) : null;
    if (removeBtn) removeBtn.setAttribute('title', 'Remove all significance brackets from this panel');
    var applyBtn = button('Apply', function () {
      var comparisons = [];
      for (var i = 0; i < rows.length; i++) {
        var r = rows[i];
        if (r.a == null || r.b == null || r.a === r.b) { errEl.textContent = 'Each comparison needs two different groups.'; return; }
        if (!(typeof r.p === 'number' && isFinite(r.p) && r.p >= 0 && r.p <= 1)) { errEl.textContent = 'Each comparison needs a p-value between 0 and 1.'; return; }
        comparisons.push({ groups: [r.a, r.b], p: r.p });
      }
      if (!comparisons.length) { errEl.textContent = 'Add at least one comparison.'; return; }
      // Auto-stack bracket heights above the data and reserve headroom.
      var span = (ctx.maxValue - ctx.minValue) || Math.abs(ctx.maxValue) || 1;
      var step = span * 0.08;
      for (var j = 0; j < comparisons.length; j++) {
        comparisons[j].value = ctx.maxValue + step * (j + 1);
      }
      var block = buildPanelStatInference({
        comparisons: comparisons, method: methodSel.value, scope: 'dashboard', annotate: annotateSel.value
      });
      close({ statInference: block, setMaxX: ctx.maxValue + step * (comparisons.length + 1) });
    }, 'cxb-btn-primary');
    var footer = el('div', 'cxb-modal-footer');
    append(footer, removeBtn ? [removeBtn, cancelBtn, applyBtn] : [cancelBtn, applyBtn]);

    append(modal, [heading, intro, field('Correction', methodSel), field('Show', annotateSel),
      field('Comparisons', list), addBtn, errEl, footer]);
    overlay.appendChild(modal);
    on(overlay, 'click', function (ev) { if (ev.target === overlay) close(null); });
    (doc.body || doc.documentElement).appendChild(overlay);
    renderRows();

    function close(result) {
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      resolve(result || null);
    }
  });
}

/** @type {Object<string, string>} Readable labels for the pushdown filter operators. */
var SHAPE_OPS = {
  '=': 'is', '!=': 'is not', '<': 'is less than', '<=': 'is at most', '>': 'is more than', '>=': 'is at least',
  'in': 'is one of', 'not_in': 'is none of', 'between': 'is between', 'is_null': 'is missing', 'not_null': 'is present'
};

/**
 * The "▦ Shape data" dialog: build a source's `pushdown` query without JSON —
 * keep only rows matching filters, then either keep some columns or summarize
 * (group by + measures), sort and keep the top N. The preview runs the same
 * query in the browser on the source's rows (a connector's query runs in its
 * database, so it has no preview here).
 * @param {Document} doc - The owning document.
 * @param {object} spec - The current spec (not modified).
 * @param {function(string): Promise<?object>} dataOf - A source's rows before its query.
 * @returns {Promise<?{ref: string, query: ?object}>} The source and its new
 *   query (null removes the shaping), or null when cancelled.
 * @private
 */
function openShapeDialog(doc, spec, dataOf) {
  var refs = Object.keys(spec.data || {}).filter(function (ref) {
    return spec.data[ref] && spec.data[ref].kind !== 'live';
  });
  var raw = null;          // the selected source's rows before its query
  var token = 0;           // ignores a slow resolve superseded by a newer pick
  var state = null;        // {where, columns, groupBy, measures, sort, desc, limit, mode}
  return new Promise(function (resolve) {
    var overlay = modalOverlay();
    var modal = el('div', 'cxb-modal cxb-modal-wide');
    var heading = el('h3', 'cxb-modal-title');
    heading.textContent = 'Shape data';
    var intro = el('p', 'cxb-links-intro');
    intro.textContent = 'Keep only the rows you need, then keep some columns or summarize them, sort, and keep ' +
      'the top rows. A database source runs this in its database; other sources run it in the browser.';

    var sourceSel = selectField(refs, refs[0], function () { load(); });
    var whereList = el('div', 'cxb-links-list');
    var whereCol = el('select');
    var whereOp = selectField(Object.keys(SHAPE_OPS), '=', function () { syncValue(); });
    labelOptions(whereOp, SHAPE_OPS);
    var whereValue = el('input');
    whereValue.type = 'text';
    whereValue.setAttribute('placeholder', 'value  ·  a, b, c for "one of"  ·  lo, hi for "between"  ·  $param');
    var whereRow = el('div', 'cxb-links-pick');
    append(whereRow, [whereCol, whereOp, whereValue]);
    var addWhere = button('+ Filter', function () { onAddWhere(); });

    var modeSel = selectField(['rows', 'summary'], 'rows', function () { state.mode = modeSel.value; draw(); });
    labelOptions(modeSel, { rows: 'Rows: keep some columns', summary: 'Summary: group and measure' });
    var columnsBox = el('div', 'cxb-modal-fn-inputs');
    var groupBox = el('div', 'cxb-modal-fn-inputs');
    var measureList = el('div', 'cxb-links-list');
    var measureFn = selectField(PUSHDOWN_FUNCTIONS.filter(function (f) { return f !== 'mean'; }), 'sum', function () { syncMeasureCol(); });
    labelOptions(measureFn, { count: 'Count', count_distinct: 'Count distinct', sum: 'Sum', avg: 'Average', min: 'Min', max: 'Max' });
    var measureCol = el('select');
    var measureAs = el('input');
    measureAs.type = 'text';
    measureAs.setAttribute('placeholder', 'name (optional)');
    var measureRow = el('div', 'cxb-links-pick');
    append(measureRow, [measureFn, measureCol, measureAs]);
    var addMeasure = button('+ Measure', function () { onAddMeasure(); });
    var rowsWrap = el('div');
    append(rowsWrap, [field('Columns to keep', columnsBox)]);
    var summaryWrap = el('div');
    append(summaryWrap, [field('Group by', groupBox), field('Measures', measureList), measureRow, addMeasure]);

    var sortSel = el('select');
    var descBox = el('label', 'cxb-check');
    var desc = el('input');
    desc.type = 'checkbox';
    var descText = el('span');
    descText.textContent = 'Descending';
    append(descBox, [desc, descText]);
    var limitInput = el('input');
    limitInput.type = 'number';
    limitInput.min = '1';
    limitInput.setAttribute('placeholder', 'all rows');
    var sortRow = el('div', 'cxb-links-pick');
    append(sortRow, [sortSel, descBox, limitInput]);
    on(sortSel, 'change', function () { state.sort = sortSel.value; preview(); });
    on(desc, 'change', function () { state.desc = !!desc.checked; preview(); });
    on(limitInput, 'input', function () { state.limit = parseInt(limitInput.value, 10) || null; preview(); });
    var status = el('div', 'cxb-links-none');
    var errEl = el('div', 'cxb-modal-err');

    /**
     * The field names of the selected source's rows: the row id, numeric
     * columns and annotations along its axis.
     * @returns {{axis: string, numeric: string[], all: string[]}} Names.
     */
    function fields() {
      var src = spec.data[sourceSel.value] || {};
      var axis = src.kind === 'join' ? sourceAxis(sourceSel.value, spec.data) : (src.axis || 'smps');
      if (!raw) return { axis: axis, numeric: [], all: [] };
      var f;
      try { f = tableFields(raw, axis); } catch (e) { f = { columns: [], annotations: [] }; }
      return { axis: axis, numeric: f.columns, all: f.columns.concat(f.annotations) };
    }

    /**
     * The query the form describes (null when it asks for nothing).
     * @returns {?object} The pushdown query.
     */
    function query() {
      var q = {};
      if (state.where.length) q.where = state.where;
      if (state.mode === 'summary') {
        if (state.groupBy.length) q.groupBy = state.groupBy;
        if (state.measures.length) q.measures = state.measures;
      } else if (state.columns && state.columns.length < fields().all.length) {
        q.columns = state.columns;
      }
      if (state.sort) q.orderBy = [{ column: state.sort, desc: !!state.desc }];
      if (state.limit > 0) q.limit = state.limit;
      return Object.keys(q).length ? q : null;
    }

    /**
     * The output column names of the current query (what the sort can use).
     * @returns {string[]} Names.
     */
    function outputs() {
      var f = fields();
      if (state.mode === 'summary') {
        var names = state.groupBy.length ? state.groupBy.slice() : ['group'];
        return names.concat(state.measures.map(function (m) {
          return m.as || (m.fn === 'count' && !m.column ? 'count' : m.fn + '_' + m.column);
        }));
      }
      return [f.axis].concat(state.columns || f.all);
    }

    /**
     * A checkbox list over names, calling onToggle with the checked subset.
     * @param {HTMLElement} box - The host.
     * @param {string[]} names - Options.
     * @param {string[]} checked - Initially checked.
     * @param {function(string[]): void} onToggle - Receives the checked names.
     * @returns {void}
     */
    function checklist(box, names, checked, onToggle) {
      box.innerHTML = '';
      var inputs = names.map(function (name) {
        var row = el('label', 'cxb-check');
        var input = el('input');
        input.type = 'checkbox';
        input.value = name;
        input.checked = checked.indexOf(name) > -1;
        on(input, 'change', function () {
          onToggle(inputs.filter(function (i) { return i.checked; }).map(function (i) { return i.value; }));
        });
        var text = el('span');
        text.textContent = name;
        append(row, [input, text]);
        box.appendChild(row);
        return input;
      });
      if (!names.length) {
        var none = el('div', 'cxb-links-none');
        none.textContent = raw ? 'No fields.' : 'Loading the source’s rows…';
        box.appendChild(none);
      }
    }

    /**
     * Fill a select with names (keeping the choice when it is still offered).
     * @param {HTMLElement} select - The select.
     * @param {Array<Array<string>>} options - [value, label] pairs.
     * @returns {void}
     */
    function fill(select, options) {
      var keep = select.value;
      select.innerHTML = '';
      options.forEach(function (pair) {
        var o = el('option');
        o.value = pair[0];
        o.textContent = pair[1];
        select.appendChild(o);
      });
      var values = options.map(function (pair) { return pair[0]; });
      select.value = values.indexOf(keep) > -1 ? keep : (values[0] != null ? values[0] : '');
    }

    /**
     * Redraw every part of the form from `state`, then preview.
     * @returns {void}
     */
    function draw() {
      var f = fields();
      whereList.innerHTML = '';
      if (!state.where.length) {
        var none = el('div', 'cxb-links-none');
        none.textContent = 'All rows.';
        whereList.appendChild(none);
      }
      state.where.forEach(function (w, i) {
        var row = el('div', 'cxb-links-row');
        var text = el('span');
        text.textContent = w.column + ' ' + SHAPE_OPS[w.op || '='] + (w.value === undefined ? '' : ' ' + formatValue(w.value));
        var remove = button('×', function () { state.where.splice(i, 1); draw(); });
        remove.setAttribute('title', 'Remove this filter');
        append(row, [text, remove]);
        whereList.appendChild(row);
      });
      fill(whereCol, [f.axis].concat(f.all).map(function (n) { return [n, n === f.axis ? n + ' (row id)' : n]; }));
      modeSel.value = state.mode;
      rowsWrap.style.display = state.mode === 'rows' ? '' : 'none';
      summaryWrap.style.display = state.mode === 'summary' ? '' : 'none';
      checklist(columnsBox, f.all, state.columns || f.all, function (checked) { state.columns = checked; draw(); });
      checklist(groupBox, f.all, state.groupBy, function (checked) { state.groupBy = checked; draw(); });
      measureList.innerHTML = '';
      if (!state.measures.length) {
        var noM = el('div', 'cxb-links-none');
        noM.textContent = 'No measures (a summary with only groups lists the distinct values).';
        measureList.appendChild(noM);
      }
      state.measures.forEach(function (m, i) {
        var row = el('div', 'cxb-links-row');
        var text = el('span');
        text.textContent = (m.fn === 'count' && !m.column ? 'count of rows' : m.fn + ' of ' + m.column) + (m.as ? ' as ' + m.as : '');
        var remove = button('×', function () { state.measures.splice(i, 1); draw(); });
        remove.setAttribute('title', 'Remove this measure');
        append(row, [text, remove]);
        measureList.appendChild(row);
      });
      syncMeasureCol();
      fill(sortSel, [['', '(no sort)']].concat(outputs().map(function (n) { return [n, n]; })));
      sortSel.value = outputs().indexOf(state.sort) > -1 ? state.sort : '';
      state.sort = sortSel.value;
      desc.checked = !!state.desc;
      limitInput.value = state.limit ? String(state.limit) : '';
      syncValue();
      preview();
    }

    /** Hide the value box for operators that take none. @returns {void} */
    function syncValue() {
      whereValue.style.display = whereOp.value === 'is_null' || whereOp.value === 'not_null' ? 'none' : '';
    }

    /** Offer "(rows)" for count, numeric columns for the rest. @returns {void} */
    function syncMeasureCol() {
      var f = fields();
      var fn = measureFn.value;
      var names = fn === 'count' || fn === 'count_distinct' ? f.all : f.numeric;
      fill(measureCol, (fn === 'count' ? [['', '(rows)']] : []).concat(names.map(function (n) { return [n, n]; })));
    }

    /**
     * Run the query on the source's rows and summarize the result.
     * @returns {void}
     */
    function preview() {
      errEl.textContent = '';
      var src = spec.data[sourceSel.value] || {};
      if (src.kind === 'connector') {
        status.textContent = 'Runs in the database when the dashboard loads.';
        return;
      }
      if (!raw) { status.textContent = 'Loading the source’s rows…'; return; }
      var q = query();
      if (!q) { status.textContent = 'No shaping: every row and column.'; return; }
      try {
        var out = runPushdown(raw, JSON.parse(JSON.stringify(q)), fields().axis);
        var cols = out.y.vars.concat(Object.keys(out.x || {}));
        status.textContent = '✓ ' + out.y.smps.length + ' row' + (out.y.smps.length === 1 ? '' : 's') +
          ' · ' + (cols.length ? cols.join(', ') : 'no columns') +
          (out.y.smps.length ? ' · first: ' + out.y.smps.slice(0, 3).join(', ') + (out.y.smps.length > 3 ? '…' : '') : '');
      } catch (e) {
        status.textContent = '✗ ' + e.message;
      }
    }

    /** Add the filter described by the inputs. @returns {void} */
    function onAddWhere() {
      var op = whereOp.value;
      var clause = { column: whereCol.value, op: op };
      if (op !== 'is_null' && op !== 'not_null') {
        var text = String(whereValue.value || '').trim();
        if (!text) { errEl.textContent = 'Type a value to filter by'; return; }
        clause.value = parseValue(text, op);
      }
      state.where.push(clause);
      whereValue.value = '';
      draw();
    }

    /** Add the measure described by the inputs. @returns {void} */
    function onAddMeasure() {
      var m = { fn: measureFn.value };
      if (measureCol.value) m.column = measureCol.value;
      if (m.fn !== 'count' && !m.column) { errEl.textContent = 'Choose a column to measure'; return; }
      var name = String(measureAs.value || '').trim();
      if (name) m.as = name;
      state.measures.push(m);
      measureAs.value = '';
      draw();
    }

    /**
     * Load the selected source's rows and its current query into the form.
     * @returns {void}
     */
    function load() {
      var ref = sourceSel.value;
      var mine = ++token;
      var p = (spec.data[ref] && spec.data[ref].pushdown) || {};
      if (typeof p !== 'object') p = {};
      state = {
        where: (p.where || []).slice(),
        columns: p.columns ? p.columns.slice() : null,
        groupBy: (p.groupBy || []).slice(),
        measures: (p.measures || []).slice(),
        sort: p.orderBy && p.orderBy[0] ? (typeof p.orderBy[0] === 'string' ? p.orderBy[0] : p.orderBy[0].column) : '',
        desc: !!(p.orderBy && p.orderBy[0] && p.orderBy[0].desc),
        limit: typeof p.limit === 'number' ? p.limit : null,
        mode: (p.groupBy && p.groupBy.length) || (p.measures && p.measures.length) ? 'summary' : 'rows'
      };
      raw = null;
      draw();
      Promise.resolve(dataOf ? dataOf(ref) : null).then(function (data) {
        if (mine !== token) return;
        raw = data;
        draw();
      });
    }

    var cancelBtn = button('Cancel', function () { close(null); });
    var clearBtn = button('Remove shaping', function () { close({ ref: sourceSel.value, query: null }); });
    var applyBtn = button('Apply', function () { close({ ref: sourceSel.value, query: query() }); }, 'cxb-btn-primary');
    var footer = el('div', 'cxb-modal-footer');
    append(footer, [clearBtn, cancelBtn, applyBtn]);

    append(modal, [heading, intro, field('Data source', sourceSel),
      field('Keep only rows where', whereList), whereRow, addWhere,
      field('Result', modeSel), rowsWrap, summaryWrap,
      field('Sort by, then keep the first', sortRow), status, errEl, footer]);
    overlay.appendChild(modal);
    on(overlay, 'click', function (ev) { if (ev.target === overlay) close(null); });
    (doc.body || doc.documentElement).appendChild(overlay);
    load();

    /**
     * Close the dialog with a result.
     * @param {*} result - Resolution value.
     * @returns {void}
     */
    function close(result) {
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      resolve(result || null);
    }
  });
}

/**
 * The database source name a connector URL reads (`…/api/data?source=<name>`),
 * or '' when it is not a database source.
 * @param {string} url - A connector URL.
 * @returns {string} The source name.
 * @private
 */
function connectorSourceName(url) {
  var m = /[?&]source=([^&#]+)/.exec(String(url || ''));
  if (!m) return '';
  try { return decodeURIComponent(m[1].replace(/\+/g, ' ')); } catch (e) { return m[1]; }
}

/**
 * The "+ Control" dialog: a page filter (the plain control, set up in the
 * properties bar) or a control that QUERIES a source — its values come from a
 * column of one source, and picking one sets a parameter that another source's
 * query reads (a database source's `:param`, read from its SQL). The caller
 * wires it with {@link addQueryControl}.
 * @param {Document} doc - The owning document.
 * @param {object} ctx - `{sources: [{key, label, ref?, url?}], dataOf(pick),
 *   sqlOf(pick), prefill?: {mode, choices, annotation, target, param}}`.
 * @returns {Promise<?object>} `{mode:'filter'}`, `{mode:'param', choices, target,
 *   annotation, param, field, value, title, style}` (choices / target are
 *   picks), or null when cancelled.
 * @private
 */
function openControlDialog(doc, ctx) {
  var sources = ctx.sources || [];
  var pre = ctx.prefill || {};
  var byKey = {};
  sources.forEach(function (s) { byKey[s.key] = s; });
  var keys = sources.map(function (s) { return s.key; });
  var choiceData = null;       // the choices source's data
  var choiceToken = 0;
  var targetToken = 0;
  return new Promise(function (resolve) {
    var overlay = modalOverlay();
    var modal = el('div', 'cxb-modal cxb-modal-wide');
    var heading = el('h3', 'cxb-modal-title');
    heading.textContent = 'Add a control';
    var modeSel = selectField(['param', 'filter'], pre.mode === 'filter' ? 'filter' : 'param', function () { draw(); });
    labelOptions(modeSel, { param: 'Query a source — picking a value re-runs it', filter: 'Filter this page — by one column' });
    var filterNote = el('p', 'cxb-links-intro');
    filterNote.textContent = 'Adds a control that filters the panels on this page by one column of a source, in the browser. ' +
      'Pick its source and column in the properties bar.';

    var choicesSel = selectField(keys, pre.choices && byKey[pre.choices] ? pre.choices : keys[0] || '', function () { loadChoices(); });
    labelOptions(choicesSel, sources.reduce(function (m, s) { m[s.key] = s.label; return m; }, {}));
    var columnSel = el('select');
    on(columnSel, 'change', function () { syncValues(); });
    var valuesNote = el('div', 'cxb-links-none');
    var targetSel = selectField(keys, pre.target && byKey[pre.target] ? pre.target : (keys[1] || keys[0] || ''), function () { loadTarget(); });
    labelOptions(targetSel, sources.reduce(function (m, s) { m[s.key] = s.label; return m; }, {}));
    var paramSel = el('select');
    var paramInput = el('input');
    paramInput.type = 'text';
    paramInput.setAttribute('placeholder', 'parameter, e.g. region');
    var fieldInput = el('input');
    fieldInput.type = 'text';
    fieldInput.setAttribute('placeholder', 'query field it fills (default: the parameter)');
    var sqlView = el('pre', 'cxb-flow-sqltext');
    var titleInput = el('input');
    titleInput.type = 'text';
    titleInput.setAttribute('placeholder', 'Control title (default: the column)');
    // The value the dashboard opens with (the re-run source needs one to have rows).
    var startInput = el('input');
    startInput.type = 'text';
    startInput.setAttribute('placeholder', 'type to search the values');
    var startList = el('datalist');
    startList.id = 'cxb-ctl-values-' + Date.now();
    startInput.setAttribute('list', startList.id);
    on(startInput, 'input', function () { startInput.setAttribute('data-touched', '1'); syncSummary(); });
    var styleSel = selectField(['auto', 'dropdown', 'radio', 'buttons', 'search'], 'auto', function () {});
    labelOptions(styleSel, { auto: 'Automatic (dropdown, or type-ahead search past 50 values)' });
    var summary = el('p', 'cxb-links-intro');
    var errEl = el('div', 'cxb-modal-err');
    var paramWrap = el('div');
    var queryWrap = el('div');
    append(queryWrap, [field('Values from', choicesSel), field('Column', columnSel), valuesNote,
      field('Re-runs', targetSel), paramWrap, field('Starting value', startInput), startList,
      field('Title', titleInput), field('Style', styleSel), summary]);

    /** Distinct values of the picked column. @returns {string[]} Values. */
    function values() {
      if (!choiceData || !columnSel.value) return [];
      var v = annotationValues(choiceData, 'x', columnSel.value);
      return v.length ? v : annotationValues(choiceData, 'z', columnSel.value);
    }
    function syncValues() {
      var v = values();
      valuesNote.textContent = !choiceData ? 'Loading…' : !columnSel.value ? 'This source has no text column to list.'
        : v.length + ' value' + (v.length === 1 ? '' : 's') + ': ' + v.slice(0, 10).join(', ') + (v.length > 10 ? ', …' : '');
      if (!paramInput.value.trim() && !paramSel.options.length) paramInput.value = paramNameFrom(columnSel.value);
      startList.innerHTML = '';
      v.slice(0, 2000).forEach(function (value) {
        var o = document.createElement('option');
        o.value = value;
        startList.appendChild(o);
      });
      if (!startInput.getAttribute('data-touched')) startInput.value = v.length ? v[0] : '';
      syncSummary();
    }
    function loadChoices() {
      var mine = ++choiceToken;
      choiceData = null;
      columnSel.innerHTML = '';
      syncValues();
      Promise.resolve(ctx.dataOf(byKey[choicesSel.value])).then(function (data) {
        if (mine !== choiceToken) return;
        choiceData = data;
        var names = data ? annotationNames(data, 'x') : [];
        if (!names.length && data) names = annotationNames(data, 'z');
        names.forEach(function (n) {
          var o = document.createElement('option');
          o.value = n; o.textContent = n;
          columnSel.appendChild(o);
        });
        if (pre.annotation && names.indexOf(pre.annotation) !== -1) columnSel.value = pre.annotation;
        syncValues();
      });
    }
    function loadTarget() {
      var mine = ++targetToken;
      paramWrap.innerHTML = '';
      sqlView.textContent = '';
      Promise.resolve(ctx.sqlOf(byKey[targetSel.value])).then(function (sql) {
        if (mine !== targetToken) return;
        var params = sql ? sqlParamNames(sql) : [];
        if (params.length) {
          // A database source: its SQL names the parameters it takes.
          paramSel.innerHTML = '';
          params.forEach(function (p) {
            var o = document.createElement('option');
            o.value = p; o.textContent = ':' + p;
            paramSel.appendChild(o);
          });
          if (pre.param && params.indexOf(pre.param) !== -1) paramSel.value = pre.param;
          sqlView.innerHTML = String(sql).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/(^|[^:\w]):([A-Za-z_]\w*)/g, '$1<mark>:$2</mark>');
          append(paramWrap, [field('Parameter', paramSel), field('Its SQL', sqlView)]);
          on(paramSel, 'change', syncSummary);
        } else {
          paramSel.innerHTML = '';
          if (pre.param && !paramInput.value) paramInput.value = pre.param;
          var hint = el('div', 'cxb-links-none');
          hint.textContent = sql === null || sql === undefined
            ? 'Not a database source: name the parameter and the query field it fills.'
            : 'Its SQL has no :parameter — add one (e.g. WHERE column = :value) in Data → Database sources.';
          append(paramWrap, [field('Parameter', paramInput), field('Query field', fieldInput), hint]);
          on(paramInput, 'input', syncSummary);
        }
        syncSummary();
      });
    }
    function currentParam() { return paramSel.options.length ? paramSel.value : paramInput.value.trim(); }
    function syncSummary() {
      var p = currentParam();
      var c = byKey[choicesSel.value], t = byKey[targetSel.value];
      summary.textContent = columnSel.value && p && c && t
        ? 'Lists the values of “' + columnSel.value + '” from ' + c.label + '; picking one sets $' + p +
          ' and re-runs ' + t.label + ', so every panel on it refreshes' +
          (startInput.value.trim() ? ' (it opens on “' + startInput.value.trim() + '”).' : '.') : '';
    }
    function draw() {
      var query = modeSel.value === 'param';
      queryWrap.style.display = query ? '' : 'none';
      filterNote.style.display = query ? 'none' : '';
    }

    var cancelBtn = button('Cancel', function () { close(null); });
    var addBtn = button('Add control', function () {
      errEl.textContent = '';
      if (modeSel.value === 'filter') { close({ mode: 'filter' }); return; }
      var p = currentParam();
      if (!columnSel.value) { errEl.textContent = 'Pick the column whose values the control lists.'; return; }
      if (!/^[A-Za-z_]\w*$/.test(p)) { errEl.textContent = 'Name the parameter (letters, digits and _).'; return; }
      var v = values();
      var style = styleSel.value === 'auto' ? (v.length > 50 ? 'search' : 'dropdown') : styleSel.value;
      close({ mode: 'param', choices: byKey[choicesSel.value], target: byKey[targetSel.value],
        annotation: columnSel.value, param: p, field: paramSel.options.length ? p : (fieldInput.value.trim() || p),
        value: startInput.value.trim() || (v.length ? v[0] : null), title: titleInput.value.trim() || columnSel.value, style: style });
    }, 'cxb-btn-primary');
    var footer = el('div', 'cxb-modal-footer');
    append(footer, [cancelBtn, addBtn]);
    append(modal, [heading, field('Kind', modeSel), filterNote, queryWrap, errEl, footer]);
    overlay.appendChild(modal);
    on(overlay, 'click', function (ev) { if (ev.target === overlay) close(null); });
    (doc.body || doc.documentElement).appendChild(overlay);
    if (!keys.length) {
      modeSel.value = 'filter';
      modeSel.disabled = true;
      filterNote.textContent = 'Add a data source first (Data dropdown on a panel, or + Data).';
    }
    draw();
    if (keys.length) { loadChoices(); loadTarget(); }

    function close(result) {
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      resolve(result || null);
    }
  });
}

/**
 * A parameter name from a column name (`Gene Name` → `gene_name`).
 * @param {string} column - Column name.
 * @returns {string} A bind-parameter name.
 * @private
 */
function paramNameFrom(column) {
  var name = String(column || '').toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^[^a-z]+|_+$/g, '');
  return name || 'value';
}

/**
 * The "+ Panel" dialog: pick a data source and a chart type, then its fields —
 * X + Y + Color by for a scatter plot, X (the measure) + Group by + Color by
 * for the others — plus any extra CanvasXpress config (JSON, applied last),
 * with a live preview on the source's data. ⚙ keeps editing it afterwards.
 * @param {Document} doc - The owning document.
 * @param {object} ctx - `{sources: picks, dataOf(pick), CanvasXpress,
 *   prefill?: {source, graphType, fields, extra, title}}`.
 * @returns {Promise<?{pick: object, config: object, title: string}>} The panel
 *   to add, or null when cancelled.
 * @private
 */
function openPanelDialog(doc, ctx) {
  var sources = ctx.sources || [];
  var pre = ctx.prefill || {};
  var byKey = {};
  sources.forEach(function (s) { byKey[s.key] = s; });
  var keys = sources.map(function (s) { return s.key; });
  var data = null;
  var token = 0;
  var instance = null;
  var fields = pre.fields || {};
  return new Promise(function (resolve) {
    var overlay = modalOverlay();
    var modal = el('div', 'cxb-modal cxb-modal-wide cxb-modal-xl');
    var heading = el('h3', 'cxb-modal-title');
    heading.textContent = 'Add a panel';
    // Default: the source a query control re-runs (its rows are what the
    // dashboard is about), else the first.
    var queried = sources.filter(function (s) { return s.queried; })[0];
    var first = pre.source && byKey[pre.source] ? pre.source : (queried ? queried.key : keys[0] || '');
    var sourceSel = selectField(keys, first, function () { fields = {}; load(); });
    labelOptions(sourceSel, sources.reduce(function (m, s) { m[s.key] = s.label; return m; }, {}));
    // The generic charts plus the scientific presets (Kaplan-Meier, Oncoprint,
    // Heatmap, Manhattan, Volcano) — these carry their own field maps + defaults.
    var SCIENCE_LABELS = { KaplanMeier: 'Kaplan–Meier (survival)', Oncoprint: 'Oncoprint (mutations)',
      Heatmap: 'Heatmap + dendrogram', Manhattan: 'Manhattan (GWAS)', Volcano: 'Volcano (differential)' };
    var allTypes = WIZARD_CHART_TYPES.concat(WIZARD_SCIENCE_TYPES);
    function isScience(type) { return WIZARD_SCIENCE_TYPES.indexOf(type) !== -1; }
    var typeSel = selectField(allTypes, allTypes.indexOf(pre.graphType) !== -1 ? pre.graphType : 'Boxplot',
      function () { drawFields(); refresh(); });
    var typeLabels = { Scatter2D: 'Scatter plot' };
    for (var sk in SCIENCE_LABELS) { if (Object.prototype.hasOwnProperty.call(SCIENCE_LABELS, sk)) typeLabels[sk] = SCIENCE_LABELS[sk]; }
    labelOptions(typeSel, typeLabels);
    // Auto-detect suggestion: a clickable hint that sets the chart type to the
    // scientific panel the bound data looks like.
    var suggestEl = el('div', 'cxb-links-none');
    suggestEl.style.display = 'none';
    var titleInput = el('input');
    titleInput.type = 'text';
    titleInput.value = pre.title || '';
    titleInput.setAttribute('placeholder', 'Panel title');
    var fieldsBox = el('div');
    var extra = el('textarea', 'cxb-modal-json');
    extra.value = pre.extra || '';
    extra.setAttribute('placeholder', '{ "theme": "GGPlot", "showLegend": false }');
    extra.style.minHeight = '90px';
    var extraHelp = el('div', 'cxb-links-none');
    extraHelp.textContent = 'Any CanvasXpress option, applied over the fields. Keep editing with ⚙ after adding.';
    var errEl = el('div', 'cxb-modal-err');
    var left = el('div', 'cxb-panel-fields');
    append(left, [field('Data source', sourceSel), field('Chart type', typeSel), suggestEl, fieldsBox,
      field('Extra config (JSON)', extra), extraHelp, field('Title', titleInput)]);
    var previewHost = el('div', 'cxb-panel-preview');
    var status = el('div', 'cxb-links-none');
    var right = el('div', 'cxb-panel-right');
    append(right, [previewHost, status]);
    var cols = el('div', 'cxb-panel-cols');
    append(cols, [left, right]);

    var selects = {};
    /** One column dropdown. */
    function columnSelect(name, list, allowNone) {
      var opts = (allowNone ? [''] : []).concat(list);
      var value = fields[name] != null && opts.indexOf(fields[name]) !== -1 ? fields[name] : (allowNone ? '' : opts[0] || '');
      var sel = selectField(opts, value, function () { fields[name] = sel.value; refresh(); });
      fields[name] = value;
      selects[name] = sel;
      return sel;
    }
    function drawFields() {
      fieldsBox.innerHTML = '';
      selects = {};
      var columns = data ? chartColumns(data) : { numbers: [], texts: [] };
      if (!data) { fieldsBox.appendChild(el('div', 'cxb-links-none')).textContent = 'Loading the data…'; return; }
      // Scientific presets map their own fields (matrix panels take none).
      if (isScience(typeSel.value)) {
        var sciFields = scientificFieldsFor(typeSel.value);
        if (!sciFields.length) {
          fieldsBox.appendChild(el('div', 'cxb-links-none')).textContent =
            'This panel draws the whole matrix — no field mapping needed.';
          return;
        }
        sciFields.forEach(function (sf) {
          var optional = /optional/i.test(sf.label);
          var list = sf.numeric ? columns.numbers : columns.texts.concat(columns.numbers);
          if (fields[sf.key] == null && !optional) fields[sf.key] = list[0] || '';
          fieldsBox.appendChild(field(sf.label, columnSelect(sf.key, list, optional)));
        });
        return;
      }
      var which = chartFieldsFor(typeSel.value);
      fieldsBox.appendChild(field(which.y ? 'X axis' : 'X axis (measure)', columnSelect('x', columns.numbers, false)));
      if (which.y) {
        if (fields.y == null && columns.numbers[1]) fields.y = columns.numbers[1];
        fieldsBox.appendChild(field('Y axis', columnSelect('y', columns.numbers, false)));
      }
      if (!columns.numbers.length) {
        fieldsBox.appendChild(el('div', 'cxb-links-none')).textContent =
          'This source has no number column to chart: pick another source.';
        return;
      }
      // Default groups: a text column with a manageable number of values (≤ 100).
      var groupable = columns.texts.filter(function (t) {
        return annotationValues(data, 'x', t).length + annotationValues(data, 'z', t).length <= 100;
      });
      if (fields.group == null) fields.group = groupable[0] || '';
      if (which.groupKey) fieldsBox.appendChild(field('Group by', columnSelect('group', columns.texts, true)));
      if (fields.color == null) fields.color = fields.group || '';
      fieldsBox.appendChild(field('Color by', columnSelect('color', columns.texts.concat(columns.numbers), true)));
    }
    /** The config the form describes, or null (an error is shown). */
    function config() {
      errEl.textContent = '';
      var more = {};
      var text = extra.value.trim();
      if (text) {
        try { more = JSON.parse(text); } catch (e) { errEl.textContent = 'Extra config is not valid JSON: ' + e.message; return null; }
        if (!more || typeof more !== 'object' || Array.isArray(more)) { errEl.textContent = 'Extra config must be a JSON object: { … }'; return null; }
      }
      if (isScience(typeSel.value)) return buildScientificConfig(typeSel.value, fields, more, data);
      return buildChartConfig(typeSel.value, fields, more, data);
    }
    function refresh() {
      if (instance) { try { instance.destroy(); } catch (e) { /* gone */ } instance = null; }
      previewHost.innerHTML = '';
      if (!data || (!chartColumns(data).numbers.length && !isScience(typeSel.value))) return;
      var c = config();
      if (!c) return;
      var CXlib = ctx.CanvasXpress;
      if (typeof CXlib !== 'function') { status.textContent = 'Preview needs CanvasXpress on the page.'; return; }
      var canvas = el('canvas');
      canvas.id = 'cxb-panel-preview-' + Date.now() + '-' + Math.floor(Math.random() * 1e6);
      canvas.setAttribute('width', Math.max(320, previewHost.clientWidth || 560));
      canvas.setAttribute('height', 400);
      previewHost.appendChild(canvas);
      try {
        instance = new CXlib(canvas.id, data, Object.assign(JSON.parse(JSON.stringify(c)), { resizable: false }), {});
      } catch (e) { previewHost.textContent = 'Preview unavailable: ' + (e && e.message || e); }
    }
    /** Show a clickable "this looks like …" hint from the data shape, if any. */
    function showSuggestion() {
      suggestEl.innerHTML = '';
      var hit = data ? suggestPanelType(data) : null;
      if (!hit || hit.graphType === typeSel.value) { suggestEl.style.display = 'none'; return; }
      suggestEl.style.display = '';
      suggestEl.appendChild(doc.createTextNode(hit.reason + ' '));
      var link = el('a', 'cxb-link');
      link.href = '#';
      link.textContent = 'Use ' + (SCIENCE_LABELS[hit.graphType] || hit.graphType);
      on(link, 'click', function (ev) {
        ev.preventDefault();
        typeSel.value = hit.graphType;
        fields = {};
        showSuggestion();
        drawFields();
        refresh();
      });
      suggestEl.appendChild(link);
    }
    function load() {
      var mine = ++token;
      data = null;
      status.textContent = '';
      suggestEl.style.display = 'none';
      drawFields();
      refresh();
      var pick = byKey[sourceSel.value];
      if (!titleInput.value.trim() || titleInput.getAttribute('data-auto')) {
        titleInput.value = pick ? pick.label.replace(/^🗄 /, '') : '';
        titleInput.setAttribute('data-auto', '1');
      }
      Promise.resolve(ctx.dataOf(pick)).then(function (d) {
        if (mine !== token) return;
        data = d;
        var rows = d && d.y ? Math.max((d.y.smps || []).length, (d.y.vars || []).length) : 0;
        status.textContent = d ? 'Preview on ' + rows + ' rows of ' + (pick ? pick.label : '') + '.' : 'This source returned no data.';
        showSuggestion();
        drawFields();
        refresh();
      });
    }
    on(titleInput, 'input', function () { titleInput.removeAttribute('data-auto'); });
    var extraTimer = null;
    on(extra, 'input', function () { clearTimeout(extraTimer); extraTimer = setTimeout(refresh, 400); });

    var cancelBtn = button('Cancel', function () { close(null); });
    var addBtn = button('Add panel', function () {
      if (!data || (!chartColumns(data).numbers.length && !isScience(typeSel.value))) { errEl.textContent = 'Pick a source with a number column (or wait for its data).'; return; }
      var c = config();
      if (!c) return;
      close({ pick: byKey[sourceSel.value], config: c, title: titleInput.value.trim() });
    }, 'cxb-btn-primary');
    var footer = el('div', 'cxb-modal-footer');
    append(footer, [cancelBtn, addBtn]);
    append(modal, [heading, cols, errEl, footer]);
    overlay.appendChild(modal);
    on(overlay, 'click', function (ev) { if (ev.target === overlay) close(null); });
    (doc.body || doc.documentElement).appendChild(overlay);
    if (!keys.length) {
      status.textContent = 'Add a data source first (Data → + Database, or + Data).';
      addBtn.disabled = true;
    } else {
      load();
    }

    function close(result) {
      if (instance) { try { instance.destroy(); } catch (e) { /* gone */ } instance = null; }
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      resolve(result || null);
    }
  });
}

/**
 * A typed filter value from text: `$name` stays a param token; a number reads
 * as a number; "one of" / "between" split on commas.
 * @param {string} text - What was typed.
 * @param {string} op - The operator.
 * @returns {*} The value.
 * @private
 */
function parseValue(text, op) {
  /** @param {string} s - One item. @returns {*} Number or string. */
  function one(s) {
    s = s.trim();
    if (s.charAt(0) === '$') return s;
    return s !== '' && !isNaN(Number(s)) ? Number(s) : s;
  }
  if (op === 'in' || op === 'not_in' || op === 'between') {
    if (text.charAt(0) === '$') return text;
    return text.split(',').map(one);
  }
  return one(text);
}

/**
 * A filter value for display.
 * @param {*} value - The value.
 * @returns {string} Text.
 * @private
 */
function formatValue(value) {
  return Array.isArray(value) ? value.join(', ') : String(value);
}

/**
 * A status line summarizing a spec's cross-source links.
 * @param {object} spec - The spec.
 * @returns {string} e.g. "2 links · selections show as focus".
 * @private
 */
function describeLinkCount(spec) {
  var n = (spec.relationships || []).length;
  if (!n) return 'No cross-source links.';
  var mode = spec.markingMode || 'focus';
  var effect = mode === 'filter' ? 'selections filter related panels' : 'selections show as ' + mode;
  return (n === 1 ? '1 link' : n + ' links') + ' · ' + effect + '.';
}

/**
 * Resolve once a CanvasXpress instance exposes `getConfig()` (attached
 * asynchronously after construction), polling briefly; resolves anyway after
 * ~5s so a chart that never gets one does not stall the builder.
 * @param {object} instance - CanvasXpress instance.
 * @returns {Promise<void>} Settles when ready (or timed out).
 * @private
 */
function whenConfigReady(instance) {
  return new Promise(function (resolve) {
    var tries = 0;
    (function poll() {
      if (typeof instance.getConfig === 'function' || tries++ >= 100) return resolve();
      setTimeout(poll, 50);
    })();
  });
}

/**
 * Wrap a labeled field for the dialog.
 * @param {string} labelText - Field label.
 * @param {HTMLElement} control - The input control.
 * @returns {HTMLElement} A labeled field group.
 * @private
 */
function field(labelText, control) {
  var wrap = el('div', 'cxb-modal-field');
  var l = el('label');
  l.textContent = labelText;
  wrap.appendChild(l);
  wrap.appendChild(control);
  return wrap;
}

/**
 * A live stream's identity: its URL without the query (the query carries
 * per-dashboard settings such as the interval).
 * @param {string} url - Stream URL.
 * @returns {string} The URL up to (not including) `?`.
 * @private
 */
function liveStreamPath(url) {
  var s = String(url || '');
  var q = s.indexOf('?');
  return q >= 0 ? s.slice(0, q) : s;
}

/**
 * Read one query parameter from a URL (absolute or relative).
 * @param {string} url - The URL.
 * @param {string} key - Parameter name.
 * @returns {(string|null)} The decoded value, or null when absent.
 * @private
 */
function queryParam(url, key) {
  var s = String(url || '');
  var q = s.indexOf('?');
  if (q < 0) return null;
  var pairs = s.slice(q + 1).split('&');
  for (var i = 0; i < pairs.length; i++) {
    var eq = pairs[i].indexOf('=');
    var name = decodeURIComponent(eq >= 0 ? pairs[i].slice(0, eq) : pairs[i]);
    if (name === key) return eq >= 0 ? decodeURIComponent(pairs[i].slice(eq + 1)) : '';
  }
  return null;
}

/**
 * Set (or, with a null value, remove) one query parameter, leaving the others
 * exactly as written.
 * @param {string} url - The URL (absolute or relative).
 * @param {string} key - Parameter name.
 * @param {(string|null)} value - New value; null removes the parameter.
 * @returns {string} The updated URL.
 * @private
 */
function withQueryParam(url, key, value) {
  var s = String(url || '');
  var q = s.indexOf('?');
  var base = q >= 0 ? s.slice(0, q) : s;
  var pairs = q >= 0 ? s.slice(q + 1).split('&').filter(function (p) { return p; }) : [];
  pairs = pairs.filter(function (p) {
    var eq = p.indexOf('=');
    return decodeURIComponent(eq >= 0 ? p.slice(0, eq) : p) !== key;
  });
  if (value != null) pairs.push(encodeURIComponent(key) + '=' + encodeURIComponent(value));
  return base + (pairs.length ? '?' + pairs.join('&') : '');
}
