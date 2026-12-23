"""The data check of a generated spec: empty charts, missing series, a mislabelled axis."""

import json
import types

import pytest

from cxd_server.spec_checks import data_issues
from test_llm_catalog import _FakeAnthropic, _signup, client  # noqa: F401 - the stubbed LLM app

CULTURE = [["geo", "year", "edu", "pct"],
           ["EU27", 2015.0, "low", 40.0], ["EU27", 2015.0, "high", 80.0],
           ["BE", 2022.0, "low", 34.0], ["BE", 2022.0, "high", 77.0],
           ["DE", 2022.0, "low", None], ["DE", 2022.0, "high", ""]]
NAMES = [["code", "region"], ["BE", "West"], ["DE", "West"]]
DATA = {"cul": CULTURE, "names": NAMES}


def _spec(sources, config=None, params=None):
    return {"id": "s", "params": params or {}, "data": sources,
            "panels": {"p": {"dataRef": "a", "config": config or {"graphType": "Bar"}},
                       "t": {"type": "text", "text": "x"}}}


def _grouped(where, **more):
    query = {"where": where, "groupBy": ["geo"], "measures": [{"fn": "avg", "column": "pct", "as": "Participation"}]}
    query.update(more)
    return {"kind": "dataset", "id": "cul", "pushdown": query}


def test_an_empty_chart_says_which_filter_and_what_there_is():
    issues = data_issues(_spec({"a": _grouped([{"column": "geo", "value": "EU27"},
                                              {"column": "year", "op": "=", "value": "$y"}])},
                               params={"y": {"value": 2022}}), DATA)
    assert issues == ['panel "p" (source "a") draws nothing: year = 2022 matches nothing once '
                      'geo = EU27 is applied; the values there are 2015']


def test_charts_with_data_and_partly_missing_groups_pass():
    assert data_issues(_spec({"a": _grouped([{"column": "year", "op": ">=", "value": "2022"}])}), DATA) == []
    # An unset parameter does not filter, as in the browser.
    assert data_issues(_spec({"a": _grouped([{"column": "geo", "value": "$g"}])}, params={"g": {"value": None}}), DATA) == []


def test_all_missing_values_and_missing_pivot_values():
    issues = data_issues(_spec({"a": _grouped([{"column": "geo", "op": "in", "value": ["DE"]}])}), DATA)
    assert issues == ['panel "p" (source "a") draws nothing: every value of Participation is missing for the rows it selects']
    pivot = _grouped([{"column": "year", "value": 2022}], groupBy=["geo", "edu"],
                     pivot={"column": "edu", "values": ["low", "medium", "high"]})
    assert data_issues(_spec({"a": pivot}), DATA) == ['panel "p" (source "a"): the pivot values medium have no rows']


def test_joins():
    grouped = _grouped([{"column": "year", "value": 2022}])
    named = {"kind": "dataset", "id": "names"}
    ok = {"kind": "join", "left": "l", "right": "n", "on": {"left": "smps", "right": "code"}}
    assert data_issues(_spec({"a": ok, "l": grouped, "n": named}), DATA) == []
    none = _grouped([{"column": "year", "value": 2015}])
    assert "no key of" in data_issues(_spec({"a": ok, "l": none, "n": named}), DATA)[0]
    empty = _grouped([{"column": "year", "value": 1999}])
    assert 'its input "l" is empty: year = 1999' in data_issues(_spec({"a": ok, "l": empty, "n": named}), DATA)[0]


def test_what_cannot_be_evaluated_is_not_reported():
    for source in ({"kind": "connector", "url": "/x"}, {"kind": "dataset", "id": "other"},
                   {"kind": "function", "code": "result = 1"}, _grouped([{"column": "nope", "value": 1}]),
                   {"kind": "join", "left": "a", "right": "a"}):
        assert data_issues(_spec({"a": source}), DATA) == []
    assert data_issues(None, DATA) == [] and data_issues({"panels": []}, DATA) == []


def test_a_category_axis_titled_with_the_measure():
    raw = {"a": {"kind": "dataset", "id": "cul"}}
    box = {"graphType": "Boxplot", "xAxis": ["pct_x"], "groupingFactors": ["year"], "smpTitle": "PCT_X (0-100)"}
    assert "names the category or period axis (year)" in data_issues(_spec(raw, box), DATA)[0]
    assert data_issues(_spec(raw, dict(box, smpTitle="Survey year")), DATA) == []
    bar = _spec({"a": _grouped([])}, {"graphType": "Bar", "smpTitle": "Country", "xAxisTitle": "Participation"})
    assert data_issues(bar, DATA) == []


@pytest.mark.parametrize("fixed", [True, False])
def test_the_builder_is_told_and_a_valid_spec_is_never_withheld(client, monkeypatch, fixed):  # noqa: F811
    _signup(client, "alice")
    made = client.post("/api/datasets", json={"format": "json", "data": DATA["cul"], "title": "Culture"})
    dataset = made.json()["dataset"]["id"]

    def reply(year):
        source = _grouped([{"column": "geo", "value": "EU27"}, {"column": "year", "value": year}])
        spec = _spec({"a": dict(source, id=dataset)})
        spec.update({"title": "S", "version": 1, "layout": {"cols": 12, "items": [
            {"panel": "p", "x": 0, "y": 0, "w": 6, "h": 3}, {"panel": "t", "x": 6, "y": 0, "w": 6, "h": 1}]}})
        block = types.SimpleNamespace(type="text", text=json.dumps({"reply": "ok", "spec": spec}))
        block.model_dump = lambda: {"type": "text", "text": block.text}
        return types.SimpleNamespace(stop_reason="end_turn", content=[block],
                                     usage=types.SimpleNamespace(input_tokens=0, output_tokens=0))

    sent = []

    def create(self, **kwargs):
        sent.append(json.dumps(kwargs["messages"], default=str))
        return reply(2015 if fixed and len(sent) > 1 else 2022)

    monkeypatch.setattr("test_llm_catalog._FakeMessages.create", create)
    out = client.post("/api/llm/dashboard", json={"message": "culture in the EU"}).json()
    assert out["spec"]["id"] == "s" and out["validation"]["ok"] is True
    assert "year = 2022 matches nothing once geo = EU27 is applied" in sent[1]
    if fixed:
        assert len(sent) == 2 and out["validation"]["warnings"] == []
    else:
        assert len(sent) == 3 and len(out["validation"]["warnings"]) == 1
