"""Checks a generated dashboard spec against the data it will draw.

A spec can be valid -- every dataset and column exists -- and still draw an empty
chart, because the filters of a source match no row (the EU total was not
published for 2022). The author of the spec cannot see that; this module runs
each panel's query and describes the problem, so the natural-language builder can
correct the spec before anybody opens it. It also catches a category axis titled
with the measure's name.

Only sources whose rows are at hand are checked: stored datasets and joins of
them. The query rules follow ``src/pushdown.js``; row order is ignored, since it
does not decide whether a chart is empty.
"""
from __future__ import annotations

import math
import re
from typing import Any, Callable, Dict, List, Optional, Tuple

#: Graph types whose ``smpTitle`` names the category or period axis.
_CATEGORY_AXIS_GRAPHS = ("Bar", "Line", "Area", "Boxplot", "Violin", "Dotplot")
_MAX_LISTED = 12


class _Unchecked(Exception):
    """The source cannot be evaluated here (a connector, a function, a bad column)."""


class _Rows:
    """A small table: column names and rows. ``smps`` is the row id."""

    def __init__(self, header: List[str], rows: List[list], measures: Optional[List[str]] = None):
        self.header = header
        self.rows = rows
        self.index = {name: i for i, name in enumerate(header)}
        #: The columns a grouped source computes; None for plain rows.
        self.measures = measures

    def at(self, name: str) -> int:
        if name not in self.index:
            raise _Unchecked(name)
        return self.index[name]


def _missing(value: Any) -> bool:
    return value is None or (isinstance(value, float) and math.isnan(value))


def _number(value: Any) -> Optional[float]:
    if isinstance(value, bool):
        return float(value)
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return None if math.isnan(number) else number


def _text(value: Any) -> str:
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


def _compare(a: Any, b: Any) -> int:
    """Numbers compare as numbers, whether typed or written as text; else as text."""
    na, nb = _number(a), _number(b)
    if na is not None and nb is not None:
        return (na > nb) - (na < nb)
    sa, sb = _text(a), _text(b)
    return (sa > sb) - (sa < sb)


def _predicate(op: str, value: Any) -> Callable[[Any], bool]:
    many = value if isinstance(value, list) else [value]
    if op == "is_null" or (op == "=" and value is None):
        return _missing
    if op == "not_null" or (op == "!=" and value is None):
        return lambda v: not _missing(v)
    tests: Dict[str, Callable[[Any], bool]] = {
        "=": lambda v: _compare(v, value) == 0,
        "!=": lambda v: _compare(v, value) != 0,
        "<": lambda v: _compare(v, value) < 0,
        "<=": lambda v: _compare(v, value) <= 0,
        ">": lambda v: _compare(v, value) > 0,
        ">=": lambda v: _compare(v, value) >= 0,
        "in": lambda v: any(_compare(v, x) == 0 for x in many),
        "not_in": lambda v: all(_compare(v, x) != 0 for x in many),
        "between": lambda v: len(many) == 2 and _compare(v, many[0]) >= 0 and _compare(v, many[1]) <= 0,
    }
    if op not in tests:
        raise _Unchecked(op)
    test = tests[op]
    return lambda v: not _missing(v) and test(v)


def _aggregate(fn: str, values: list) -> Any:
    present = [v for v in values if not _missing(v)]
    if fn == "count":
        return len(present)
    if fn == "count_distinct":
        return len({_text(v) for v in present})
    if not present:
        return None
    if fn in ("min", "max"):
        best = present[0]
        for v in present[1:]:
            if (_compare(v, best) < 0) == (fn == "min") and _compare(v, best) != 0:
                best = v
        return best
    numbers = [n for n in (_number(v) for v in present) if n is not None]
    if not numbers:
        return None
    return sum(numbers) if fn == "sum" else sum(numbers) / len(numbers)


class _Evaluator:
    """Evaluates a spec's sources and remembers why one came out empty."""

    def __init__(self, spec: dict, data_by_id: Dict[str, Any]):
        self.sources = spec.get("data") if isinstance(spec.get("data"), dict) else {}
        self.params = {}
        for name, definition in (spec.get("params") or {}).items():
            self.params[name] = definition.get("value") if isinstance(definition, dict) else definition
        self.data_by_id = data_by_id
        self.done: Dict[str, _Rows] = {}
        self.why: Dict[str, str] = {}
        self.gaps: Dict[str, List[str]] = {}
        self._tables: Dict[str, _Rows] = {}

    def rows(self, ref: Any, trail: Tuple[str, ...] = ()) -> _Rows:
        if ref in self.done:
            return self.done[ref]
        source = self.sources.get(ref) if isinstance(ref, str) else None
        if not isinstance(source, dict) or ref in trail or source.get("calculatedFields"):
            raise _Unchecked(ref)
        if source.get("axis") == "vars" or source.get("leftAxis") == "vars" or source.get("rightAxis") == "vars":
            raise _Unchecked(ref)
        kind = source.get("kind")
        if kind == "dataset":
            table = self._dataset(source.get("id"))
        elif kind == "join":
            table = self._join(ref, source, trail + (ref,))
        else:
            raise _Unchecked(ref)
        query = source.get("pushdown")
        if isinstance(query, dict):
            table = self._query(ref, table, query)
        self.done[ref] = table
        return table

    def _dataset(self, dataset_id: Any) -> _Rows:
        if dataset_id in self._tables:
            return self._tables[dataset_id]
        data = self.data_by_id.get(dataset_id)
        if isinstance(data, list) and data and isinstance(data[0], list):
            header = ["smps"] + [str(name) for name in data[0]]
            width = len(header) - 1
            rows = [["R%d" % (i + 1)] + (list(row) + [None] * (width - len(row)))[:width]
                    for i, row in enumerate(data[1:])]
        elif isinstance(data, dict) and isinstance(data.get("y"), dict) and isinstance(data["y"].get("smps"), list):
            y, x = data["y"], data.get("x") or {}
            columns = [y["smps"]] + list(y.get("data") or []) + list(x.values())
            header = ["smps"] + [str(v) for v in (y.get("vars") or [])] + list(x)
            if len(columns) != len(header) or any(len(c) != len(y["smps"]) for c in columns):
                raise _Unchecked(dataset_id)
            rows = [list(row) for row in zip(*columns)]
        else:
            raise _Unchecked(dataset_id)
        table = self._tables[dataset_id] = _Rows(header, rows)
        return table

    def _join(self, ref: str, source: dict, trail: Tuple[str, ...]) -> _Rows:
        left, right = self.rows(source.get("left"), trail), self.rows(source.get("right"), trail)
        on = source.get("on")
        keys = on if isinstance(on, list) else ["smps" if on is None else on]
        pairs = [(k.get("left"), k.get("right")) if isinstance(k, dict) else (k, k) for k in keys]
        left_at = [left.at(a) for a, _ in pairs]
        right_at = [right.at(b) for _, b in pairs]
        suffix = str(source["suffix"]) if source.get("suffix") is not None else "." + str(source.get("right"))
        shared = {b for a, b in pairs if a == b}
        header, kept = list(left.header), []
        for i, name in enumerate(right.header):
            if name == "smps" or name in shared:
                continue
            while name in header:
                name += suffix
            header.append(name)
            kept.append(i)

        def key(row: list, at: List[int]) -> Optional[tuple]:
            parts = tuple(None if _missing(row[i]) or row[i] == "" else _text(row[i]) for i in at)
            return None if None in parts else parts

        matches: Dict[tuple, List[list]] = {}
        for row in right.rows:
            k = key(row, right_at)
            if k is not None:
                matches.setdefault(k, []).append(row)
        how, rows, used = source.get("how") or "inner", [], set()
        for row in left.rows:
            k = key(row, left_at)
            hits = matches.get(k, []) if k is not None else []
            if hits:
                used.add(k)
            for hit in hits:
                rows.append(row + [hit[i] for i in kept])
            if not hits and how in ("left", "outer"):
                rows.append(row + [None] * len(kept))
        if how in ("right", "outer"):
            for k, hits in matches.items():
                if k not in used:
                    for hit in hits:
                        rows.append([None] * len(left.header) + [hit[i] for i in kept])
        if not rows:
            for side in ("left", "right"):
                if source.get(side) in self.why:
                    self.why[ref] = 'its input "%s" is empty: %s' % (source[side], self.why[source[side]])
                    break
            else:
                self.why[ref] = "no key of \"%s\" matches one of \"%s\"" % (source.get("left"), source.get("right"))
        measures = None
        if left.measures is not None and right.measures is not None:
            measures = left.measures + [m for m in right.measures if m in header and m not in left.measures]
        return _Rows(header, rows, measures)

    def _query(self, ref: str, table: _Rows, query: dict) -> _Rows:
        rows, applied = table.rows, []
        for clause in query.get("where") or []:
            op, value = clause.get("op") or "=", clause.get("value")
            if isinstance(value, str) and value.startswith("$"):
                value = self.params.get(value[1:])
                if value is None:
                    continue   # an unset parameter does not filter
            at = table.at(clause.get("column"))
            test = _predicate(op, value)
            verdict: Dict[Any, bool] = {}
            kept = []
            for row in rows:
                cell = row[at]
                if cell not in verdict:
                    verdict[cell] = test(cell)
                if verdict[cell]:
                    kept.append(row)
            shown = "%s %s %s" % (clause.get("column"), op, value)
            if rows and not kept:
                seen = sorted({_text(row[at]) for row in rows if not _missing(row[at])})
                self.why[ref] = "%s matches nothing%s; the values there are %s%s" % (
                    shown, " once " + " and ".join(applied) + " is applied" if applied else "",
                    ", ".join(seen[:_MAX_LISTED]) or "all missing", ", ..." if len(seen) > _MAX_LISTED else "")
            applied.append(shown)
            rows = kept
        group_by, specs = query.get("groupBy") or [], query.get("measures") or []
        if not group_by and not specs:
            limit = query.get("limit")
            return _Rows(table.header, rows[:limit] if isinstance(limit, int) else rows, table.measures)

        group_at = [table.at(name) for name in group_by]
        groups: Dict[tuple, Tuple[list, List[list]]] = {}
        if not group_by:
            groups[()] = (["all"], rows)
        for row in rows if group_by else []:
            values = [row[i] for i in group_at]
            groups.setdefault(tuple(_text(v) for v in values), (values, []))[1].append(row)
        names, columns = [], []
        for spec in specs:
            fn = "avg" if spec.get("fn") == "mean" else spec.get("fn")
            column = spec.get("column")
            names.append(spec.get("as") or ("%s_%s" % (fn, column) if column else fn))
            columns.append((fn, table.at(column) if column else None))
        out = []
        for values, members in groups.values():
            out.append(values + [len(members) if at is None else _aggregate(fn, [m[at] for m in members])
                                 for fn, at in columns])
        header = ["smps"] + list(group_by[1:]) + names
        pivot = query.get("pivot")
        if isinstance(pivot, dict) and pivot.get("column") in group_by:
            return self._pivot(ref, group_by, names, out, pivot)
        limit = query.get("limit")
        return _Rows(header, out[:limit] if isinstance(limit, int) else out, names)

    def _pivot(self, ref: str, group_by: List[str], names: List[str], rows: List[list], pivot: dict) -> _Rows:
        at = group_by.index(pivot["column"])
        keys = [i for i in range(len(group_by)) if i != at]
        found = {_text(row[at]) for row in rows}
        labels = [_text(v) for v in pivot.get("values") or []] or sorted(found)
        outputs = [label if len(names) == 1 else "%s_%s" % (name, label) for name in names for label in labels]
        table: Dict[tuple, list] = {}
        for row in rows:
            values = [row[i] for i in keys] or ["all"]
            line = table.setdefault(tuple(_text(v) for v in values), values + [None] * len(outputs))
            label = _text(row[at])
            if label in labels:
                for n in range(len(names)):
                    line[len(values) + n * len(labels) + labels.index(label)] = row[len(group_by) + n]
        if rows:
            self.gaps[ref] = [label for label in labels if label not in found]
        header = ["smps"] + [group_by[i] for i in keys[1:]] + outputs
        return _Rows(header, list(table.values()), outputs)


def _names(value: Any) -> List[str]:
    return [v for v in (value if isinstance(value, list) else [value]) if isinstance(v, str) and v]


def _axis_title_issue(panel_id: str, config: dict, table: Optional[_Rows]) -> Optional[str]:
    """A category axis titled with the measure ("Life satisfaction (0-10)" under the years)."""
    title = config.get("smpTitle")
    if not isinstance(title, str) or config.get("graphType") not in _CATEGORY_AXIS_GRAPHS:
        return None
    measures = _names(config.get("xAxis")) + (list(table.measures or []) if table is not None else [])
    categories = _names(config.get("groupingFactors"))
    wrong = title == config.get("xAxisTitle")
    for measure in measures:
        if len(measure) >= 4 and measure not in categories and \
                re.search(r"(?<!\w)" + re.escape(measure) + r"(?!\w)", title, re.I):
            wrong = True
    if not wrong:
        return None
    return ('panel "%s": "smpTitle" is "%s", but it names the category or period axis%s; put the '
            'measure\'s name in "xAxisTitle"' % (
                panel_id, title, " (%s)" % ", ".join(categories) if categories else ""))


def data_issues(spec: Any, data_by_id: Dict[str, Any]) -> List[str]:
    """The panels of a valid spec that would draw nothing, or a mislabelled axis.

    :param spec: A dashboard spec that passed validation.
    :param data_by_id: The rows of the datasets it may name, by dataset id.
    :returns: One message per problem, written for the author of the spec. A
        source that cannot be evaluated here is skipped, never reported.
    """
    if not isinstance(spec, dict) or not isinstance(spec.get("panels"), dict):
        return []
    evaluator = _Evaluator(spec, data_by_id)
    issues: List[str] = []
    for panel_id, panel in spec["panels"].items():
        if not isinstance(panel, dict) or panel.get("type") or not panel.get("dataRef"):
            continue
        ref, config = panel["dataRef"], panel.get("config") if isinstance(panel.get("config"), dict) else {}
        table: Optional[_Rows] = None
        try:
            table = evaluator.rows(ref)
        except (_Unchecked, TypeError, ValueError, AttributeError, KeyError, IndexError):
            pass   # not evaluable here: the browser reports what it finds
        if table is not None:
            where = 'panel "%s" (source "%s")' % (panel_id, ref)
            measures = [m for m in table.measures or [] if m in table.index]
            empty = [m for m in measures if all(_missing(row[table.index[m]]) for row in table.rows)]
            gaps = evaluator.gaps.get(ref) or []
            if not table.rows:
                issues.append("%s draws nothing: %s" % (where, evaluator.why.get(ref, "its query returns no rows")))
            elif measures and len(empty) == len(measures):
                issues.append("%s draws nothing: every value of %s is missing for the rows it selects" % (
                    where, ", ".join(empty[:_MAX_LISTED])))
            elif gaps:
                issues.append("%s: the pivot values %s have no rows" % (where, ", ".join(gaps[:_MAX_LISTED])))
        # Pivoted columns are group values (2015, Iceland), not measure names.
        title = _axis_title_issue(panel_id, config, None if ref in evaluator.gaps else table)
        if title:
            issues.append(title)
    return issues
