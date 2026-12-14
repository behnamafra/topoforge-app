"""The backend validates collector output with facts.v1.schema.json.
If the pydantic model changes, that file must be regenerated - this test enforces it."""
from pathlib import Path

import pytest

from scripts.export_schema import render

SCHEMA_FILE = Path(__file__).resolve().parents[2] / "backend" / "modules" / "discovery" / "facts.v1.schema.json"


@pytest.mark.skipif(not SCHEMA_FILE.exists(), reason="backend not next to collector")
def test_backend_schema_is_up_to_date():
    assert SCHEMA_FILE.read_text() == render(), "run: python -m scripts.export_schema"
