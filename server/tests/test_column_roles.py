"""Column roles: the inferred profile of a dataset's columns, the owner's overrides, and the API."""

import pytest
from fastapi.testclient import TestClient

from cxd_server.app import create_dashboards_app
from cxd_server.column_roles import ROLES, check_roles, infer_role, profile_columns
from cxd_server.store import DashboardStore

# One row per country and year, a long table with a "total" breakdown value, and a lookup table.
LIFE = [["Country", "Year", "Life satisfaction", "sex"],
        ["Belgium", 2022.0, 7.6, "T"], ["Belgium", 2023.0, 7.7, "T"],
        ["Bulgaria", 2022.0, 5.6, "F"], ["Bulgaria", 2023.0, None, "M"]]


def _by_name(profile):
    return {c["name"]: c for c in profile}


def test_roles_are_inferred_from_names_and_values():
    cols = _by_name(profile_columns(LIFE))
    assert [cols[n]["role"] for n in ("Country", "Year", "Life satisfaction", "sex")] == \
        ["dimension", "time", "measure", "dimension"]
    # A year is a period, not a number to add up, and it lists its values in order.
    assert cols["Year"] == {"name": "Year", "distinct": 2, "missing": 0, "type": "number",
                            "min": 2022, "max": 2023, "role": "time", "values": [2022, 2023]}
    # A measure carries its range and counts its blanks; it lists no values.
    assert cols["Life satisfaction"] == {"name": "Life satisfaction", "distinct": 3, "missing": 1,
                                         "type": "number", "min": 5.6, "max": 7.7, "role": "measure"}
    # A small dimension lists every value, so a filter can name the total.
    assert cols["sex"]["values"] == ["F", "M", "T"] and "more" not in cols["sex"]


def test_numbers_that_look_like_years_are_measures_unless_the_name_says_time():
    assert infer_role("amount", [1990, 2005, 2010])["role"] == "measure"
    assert infer_role("fiscal year", [1990, 2005, 2010])["role"] == "time"
    assert infer_role("week", [0, 4, 8])["role"] == "time"
    assert infer_role("score", [1.5, 2.5])["role"] == "measure"


def test_dates_keys_text_and_wide_dimensions():
    assert infer_role("when", ["2024-01-01", "2024-02-01"])["role"] == "time"
    assert infer_role("when", ["2024-01", "2024-02"])["type"] == "date"
    assert infer_role("sample_id", list(range(100, 160)))["role"] == "key"
    assert infer_role("alpha-3", ["BEL", "BGR", "FRA"])["role"] == "key"
    assert infer_role("Flag", ["https://x/be.png", "https://x/bg.png"])["role"] == "text"
    many = infer_role("city", ["c%d" % (i % 70) for i in range(210)])
    assert many["role"] == "dimension" and many["distinct"] == 70
    assert len(many["values"]) == 8 and many["more"] is True
    assert infer_role("empty", [None, ""])["role"] == "dimension"


def test_a_data_object_reads_one_row_per_sample():
    data = {"y": {"vars": ["Dose", "Response"], "smps": ["s1", "s2", "s3"], "data": [[1, 2, 3], [0.1, 0.4, 0.9]]},
            "x": {"Arm": ["A", "B", "A"]}}
    cols = _by_name(profile_columns(data))
    assert list(cols) == ["smps", "Arm", "Dose", "Response"]
    assert cols["smps"]["role"] == "key" and cols["Arm"]["role"] == "dimension"
    assert cols["Dose"]["role"] == "measure" and cols["Response"]["max"] == 0.9


def test_owner_overrides_win_and_are_marked():
    cols = _by_name(profile_columns(LIFE, {"Country": "key", "Year": "time"}))
    assert cols["Country"]["role"] == "key" and cols["Country"]["set"] is True
    assert cols["Year"]["role"] == "time" and cols["Year"]["set"] is True
    assert "set" not in cols["sex"]


def test_check_roles_rejects_unknown_columns_and_roles():
    assert check_roles({"Country": "key", "Year": None}, LIFE) == {"Country": "key"}
    with pytest.raises(ValueError, match='No column named "Nope"'):
        check_roles({"Nope": "key"}, LIFE)
    with pytest.raises(ValueError, match="must be one of: " + ", ".join(ROLES)):
        check_roles({"Country": "category"}, LIFE)
    with pytest.raises(ValueError, match="roles must be an object"):
        check_roles(["Country"], LIFE)


@pytest.fixture
def app(tmp_path):
    return create_dashboards_app(store=DashboardStore(str(tmp_path / "dash.db")),
                                 session_secret="s", serve_static=False,
                                 dataset_store_uri="file://" + str(tmp_path / "datasets"))


def _user(app, name):
    client = TestClient(app)
    assert client.post("/auth/signup", json={"username": name, "password": "secret1"}).status_code == 200
    return client


def test_profile_and_roles_endpoints(app):
    owner, other = _user(app, "owner"), _user(app, "other")
    assert owner.post("/api/datasets", json={"id": "life", "title": "Life", "format": "json", "data": LIFE}).status_code == 200

    r = owner.get("/api/datasets/life/profile")
    assert r.status_code == 200
    assert r.json()["roles"] == list(ROLES)
    assert _by_name(r.json()["columns"])["Country"]["role"] == "dimension"

    # The owner sets a role; it is stored with the dataset and comes back marked.
    r = owner.put("/api/datasets/life/roles", json={"roles": {"Country": "key"}})
    assert r.status_code == 200, r.text
    assert _by_name(owner.get("/api/datasets/life/profile").json()["columns"])["Country"] == dict(
        _by_name(r.json()["columns"])["Country"], role="key", set=True)
    # The dataset itself and its summary are otherwise untouched.
    assert owner.get("/api/datasets/life").json() == LIFE
    summary = [d for d in owner.get("/api/datasets").json()["datasets"] if d["id"] == "life"][0]
    assert summary["rows"] == 4 and summary["roles"] == {"Country": "key"}

    # Bad input is refused; clearing returns the column to its inferred role.
    assert owner.put("/api/datasets/life/roles", json={"roles": {"Nope": "key"}}).status_code == 400
    assert owner.put("/api/datasets/life/roles", json={"roles": {"Country": "category"}}).status_code == 400
    assert owner.put("/api/datasets/life/roles", json={}).status_code == 400
    assert owner.put("/api/datasets/life/roles", json={"roles": {}}).status_code == 200
    assert _by_name(owner.get("/api/datasets/life/profile").json()["columns"])["Country"]["role"] == "dimension"

    # Someone else can neither read the profile nor set roles.
    assert other.get("/api/datasets/life/profile").status_code == 404
    assert other.put("/api/datasets/life/roles", json={"roles": {"Country": "key"}}).status_code in (403, 404)
    assert TestClient(app).get("/api/datasets/life/profile").status_code == 401
