"""Column roles: what each column of a dataset is *for*.

A dataset is a table, and a chart needs to know more than a column's name: is
it something to add up, something to group by, the time axis, or an identifier?
This module gives every column a **role** and a small **profile** (type, how
many distinct values, a few of them, the numeric range), inferred from the data
and overridable by the dataset's owner. The natural-language builder reads the
profile to decide what to aggregate, what to group or pivot by, what to put on
a time axis, which values a filter may name, and which columns link two tables.

Roles:

* ``measure``   -- a number to aggregate or plot (amount, score, share).
* ``dimension`` -- a category to group, colour, pivot or filter by.
* ``time``      -- an ordered period (a date, or a year), the axis of a trend.
* ``key``       -- an identifier: it names a row or links tables; never aggregated.
* ``text``      -- free text or a link; not chartable.

The inference is deterministic and looks only at the column's name and values.
It is a default, not a judgement: ``overrides`` (the owner's choices, stored
with the dataset) always win.
"""
from __future__ import annotations

import re
from typing import Any, Dict, List, Optional

ROLES = ("measure", "dimension", "time", "key", "text")

#: Most columns a profile describes, and most sample values per column.
MAX_COLUMNS = 40
MAX_VALUES = 8
#: A column with at most this many distinct values lists all of them, so a filter can name any.
MAX_ALL_VALUES = 20
_MAX_VALUE_CHARS = 40

_TIME_NAME = re.compile(r"(^|[^a-z])(year|yr|date|day|week|month|quarter|period|time|timestamp)([^a-z]|$)", re.I)
_KEY_NAME = re.compile(r"(^|[^a-z])(id|uuid|guid|key|code|iso|alpha-?[23]|zip|postal|sku|accession)([^a-z]|$)", re.I)
_ISO_DATE = re.compile(r"^\d{4}-\d{1,2}(-\d{1,2})?([T ]\d{1,2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$")
_SLASH_DATE = re.compile(r"^\d{1,2}/\d{1,2}/\d{2,4}$")
_URL = re.compile(r"^(https?://|data:)", re.I)


def _is_blank(value: Any) -> bool:
    return value is None or (isinstance(value, float) and value != value) or str(value).strip() == ""


def _as_number(value: Any) -> Optional[float]:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value) if value == value and value not in (float("inf"), float("-inf")) else None
    try:
        number = float(str(value).strip())
    except (TypeError, ValueError):
        return None
    return number if number == number and number not in (float("inf"), float("-inf")) else None


def _short(value: Any) -> Any:
    """A sample value as the catalogue shows it: numbers as they are, text clipped."""
    if isinstance(value, bool) or isinstance(value, (int, float)):
        if isinstance(value, float) and value == int(value) and abs(value) < 1e15:
            return int(value)
        return value
    text = str(value)
    return text if len(text) <= _MAX_VALUE_CHARS else text[:_MAX_VALUE_CHARS - 1] + "\u2026"


def infer_role(name: str, values: List[Any]) -> Dict[str, Any]:
    """Profile one column and infer its role.

    :param name: The column name.
    :param values: Its cells, one per row (blanks allowed).
    :returns: ``{name, role, type, distinct, missing, values?, min?, max?}`` where ``type`` is
        ``number``, ``date`` or ``string``; ``values`` holds every distinct value when there are
        at most :data:`MAX_ALL_VALUES`, else the first :data:`MAX_VALUES` (then ``more`` is true).
    """
    present = [v for v in values if not _is_blank(v)]
    numbers = [_as_number(v) for v in present]
    numeric = bool(present) and all(n is not None for n in numbers)
    seen: Dict[str, Any] = {}
    for value in present:
        key = str(int(value)) if isinstance(value, float) and value == int(value) else str(value)
        if key not in seen:
            seen[key] = value
    distinct = len(seen)
    profile: Dict[str, Any] = {"name": name, "distinct": distinct, "missing": len(values) - len(present)}

    if numeric:
        whole = all(n == int(n) for n in numbers)  # type: ignore[arg-type]
        low, high = min(numbers), max(numbers)     # type: ignore[type-var]
        profile["type"] = "number"
        profile["min"], profile["max"] = _short(low), _short(high)
        if whole and _TIME_NAME.search(name):
            # Whole numbers in a column named for a period (Year, week): the axis
            # of a trend, not something to add up. The name decides; a column of
            # amounts that happen to fall between 1900 and 2100 stays a measure.
            role = "time"
        elif whole and _KEY_NAME.search(name):
            role = "key"
        else:
            role = "measure"
    else:
        texts = [str(v).strip() for v in present]
        if texts and all(_ISO_DATE.match(t) or _SLASH_DATE.match(t) for t in texts):
            profile["type"] = "date"
            role = "time"
            ordered = sorted(texts) if all(_ISO_DATE.match(t) for t in texts) else texts
            profile["min"], profile["max"] = ordered[0], ordered[-1]
        else:
            profile["type"] = "string"
            unique = bool(present) and distinct == len(present)
            long_text = bool(texts) and sum(len(t) for t in texts) / len(texts) > 60
            if texts and all(_URL.match(t) for t in texts) or long_text:
                role = "text"
            elif _KEY_NAME.search(name) and (unique or distinct > 50):
                role = "key"
            elif unique and len(present) > 50:
                role = "key"
            else:
                role = "dimension"
    profile["role"] = role

    if role != "measure":
        ordered_values = list(seen.values())
        if profile["type"] == "number":
            ordered_values.sort(key=lambda v: _as_number(v) or 0.0)
        elif distinct <= MAX_ALL_VALUES:
            ordered_values.sort(key=lambda v: str(v))
        shown = ordered_values if distinct <= MAX_ALL_VALUES else ordered_values[:MAX_VALUES]
        profile["values"] = [_short(v) for v in shown]
        if distinct > len(shown):
            profile["more"] = True
    return profile


def table_columns(data: Any) -> List[tuple]:
    """The columns of a dataset as ``(name, values)`` pairs, one value per row.

    A tabular 2D array gives its header columns. A CanvasXpress ``{y, x}`` object gives its
    row ids (named ``smps``), its ``x`` annotations and its variables, read one row per sample.
    """
    if isinstance(data, list):
        if not data or not isinstance(data[0], list):
            return []
        header = [str(name) for name in data[0]]
        rows = data[1:]
        return [(name, [row[c] if c < len(row) else None for row in rows]) for c, name in enumerate(header)]
    if not isinstance(data, dict) or not isinstance(data.get("y"), dict):
        return []
    y = data["y"]
    smps = y.get("smps") if isinstance(y.get("smps"), list) else []
    columns: List[tuple] = [("smps", list(smps))]
    x = data.get("x") if isinstance(data.get("x"), dict) else {}
    for name, values in x.items():
        if isinstance(values, list):
            columns.append((str(name), values))
    variables = y.get("vars") if isinstance(y.get("vars"), list) else []
    matrix = y.get("data") if isinstance(y.get("data"), list) else []
    for i, name in enumerate(variables):
        if i < len(matrix) and isinstance(matrix[i], list):
            columns.append((str(name), matrix[i]))
    return columns


def profile_columns(data: Any, overrides: Optional[Dict[str, str]] = None,
                    limit: int = MAX_COLUMNS) -> List[Dict[str, Any]]:
    """Profile a dataset's columns, the owner's ``overrides`` winning over the inferred role.

    :param data: A tabular 2D array or a CanvasXpress data object.
    :param overrides: ``{column: role}`` chosen by the dataset's owner.
    :param limit: Describe at most this many columns.
    :returns: One profile per column (see :func:`infer_role`); an overridden column also
        carries ``"set": true``.
    """
    overrides = overrides or {}
    out = []
    for name, values in table_columns(data)[:limit]:
        profile = infer_role(name, values)
        if name == "smps" and not isinstance(data, list):
            profile["role"] = "key"            # a data object's row ids name its rows
        chosen = overrides.get(name)
        if chosen in ROLES and chosen != profile["role"]:
            profile["role"] = chosen
            profile["set"] = True
        elif chosen in ROLES:
            profile["set"] = True
        out.append(profile)
    return out


def check_roles(roles: Any, data: Any) -> Dict[str, str]:
    """Validate an owner's ``{column: role}`` choices against a dataset.

    :param roles: The choices; a ``null`` role clears that column's override.
    :param data: The dataset, for its column names.
    :returns: The cleaned overrides (cleared columns left out).
    :raises ValueError: When ``roles`` is not an object, a column does not exist, or a role is
        not one of :data:`ROLES`.
    """
    if not isinstance(roles, dict):
        raise ValueError("roles must be an object of {column: role}")
    known = [name for name, _ in table_columns(data)]
    cleaned: Dict[str, str] = {}
    for column, role in roles.items():
        if column not in known:
            raise ValueError('No column named "%s" in this dataset (it has: %s)' % (column, ", ".join(known[:MAX_COLUMNS])))
        if role is None:
            continue
        if role not in ROLES:
            raise ValueError('role of "%s" must be one of: %s' % (column, ", ".join(ROLES)))
        cleaned[column] = role
    return cleaned
