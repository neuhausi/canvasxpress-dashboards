"""Server-side join (port of src/join.js), used so view-time Q&A can span joined sources."""

import pytest

from cxd_server.join import join_data

EXPRESSION = {"y": {"vars": ["MYC"], "smps": ["S1", "S2", "S3"], "data": [[5.0, 7.0, 9.0]]},
              "x": {"patient_id": ["P1", "P2", "P9"]}}
CLINICAL = {"y": {"vars": ["age"], "smps": ["P1", "P2", "P3"], "data": [[50, 60, 70]]},
            "x": {"stage": ["I", "II", "III"]}}
ON = {"left": "patient_id", "right": "smps"}


def test_inner_join_carries_right_annotations_and_columns():
    out = join_data(EXPRESSION, CLINICAL, {"on": ON, "how": "inner"})
    assert out["y"]["smps"] == ["S1", "S2"]
    assert out["y"]["vars"] == ["MYC", "age"]
    assert out["y"]["data"] == [[5.0, 7.0], [50, 60]]
    assert out["x"]["stage"] == ["I", "II"]


def test_left_join_keeps_unmatched_left_rows_with_nulls():
    out = join_data(EXPRESSION, CLINICAL, {"on": ON, "how": "left"})
    assert out["y"]["smps"] == ["S1", "S2", "S3"]
    assert out["x"]["stage"] == ["I", "II", None]


def test_one_to_many_qualifies_the_row_id():
    right = {"y": {"vars": ["v"], "smps": ["a", "b"], "data": [[1, 2]]}, "x": {"k": ["P1", "P1"]}}
    out = join_data(EXPRESSION, right, {"on": {"left": "patient_id", "right": "k"}})
    assert out["y"]["smps"] == ["S1|a", "S1|b"]


def test_missing_key_is_an_error():
    with pytest.raises(ValueError):
        join_data(EXPRESSION, CLINICAL, {"on": {"left": "nope", "right": "smps"}})


# Stored CSV datasets arrive as a header row plus data rows, not a {y} object.
SATISFACTION_ROWS = [["Country", "Year", "Life satisfaction"],
                     ["Belgium", 2022.0, 7.6], ["Bulgaria", 2022.0, 5.6], ["Belgium", 2023.0, 7.7]]
COUNTRY_ROWS = [["Country", "sub-region"], ["Belgium", "Western Europe"],
                ["Bulgaria", "Eastern Europe"], ["Malta", "Southern Europe"]]
RENEWABLE_ROWS = [["Year", "Country", "Renewable %"],
                  [2022.0, "Belgium", 13.8], [2022.0, "Bulgaria", ""], [2023.0, "Belgium", 14.7]]
BY_COUNTRY_YEAR = [{"left": "Country", "right": "Country"}, {"left": "Year", "right": "Year"}]


def test_tabular_arrays_join_on_a_named_column():
    out = join_data(SATISFACTION_ROWS, COUNTRY_ROWS, {"on": "Country"})
    assert out["y"]["smps"] == ["R1", "R2", "R3"]
    assert out["y"]["vars"] == ["Year", "Life satisfaction"]
    assert out["y"]["data"] == [[2022.0, 2022.0, 2023.0], [7.6, 5.6, 7.7]]
    assert out["x"] == {"Country": ["Belgium", "Bulgaria", "Belgium"],
                        "sub-region": ["Western Europe", "Eastern Europe", "Western Europe"]}


def test_tabular_arrays_join_on_a_composite_key_with_a_numeric_column():
    out = join_data(SATISFACTION_ROWS, RENEWABLE_ROWS, {"on": BY_COUNTRY_YEAR})
    assert out["y"]["vars"] == ["Year", "Life satisfaction", "Renewable %"]
    assert out["y"]["data"][2] == [13.8, None, 14.7]   # a blank cell is missing, not zero


def test_tabular_array_along_the_vars_axis_puts_rows_on_vars():
    out = join_data(SATISFACTION_ROWS, RENEWABLE_ROWS, {"on": BY_COUNTRY_YEAR, "axis": "vars"})
    assert out["y"]["vars"] == ["R1", "R2", "R3"]
    assert out["y"]["smps"] == ["Year", "Life satisfaction", "Renewable %"]
    assert out["y"]["data"] == [[2022.0, 7.6, 13.8], [2022.0, 5.6, None], [2023.0, 7.7, 14.7]]
    assert out["z"]["Country"] == ["Belgium", "Bulgaria", "Belgium"]


def test_a_non_table_input_is_still_rejected():
    with pytest.raises(ValueError):
        join_data([], COUNTRY_ROWS, {"on": "Country"})
    with pytest.raises(ValueError):
        join_data("rows", COUNTRY_ROWS, {"on": "Country"})
