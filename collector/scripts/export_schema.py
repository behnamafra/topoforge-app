"""Write facts/v1 JSON schema for the backend validator.

Usage (from collector/):  python -m scripts.export_schema [output_path]
"""
import json
import sys
from pathlib import Path

from topoforge_collector.normalize.schema import json_schema

DEFAULT_OUT = Path(__file__).resolve().parents[2] / "backend" / "modules" / "discovery" / "facts.v1.schema.json"


def render() -> str:
    return json.dumps(json_schema(), indent=2, sort_keys=True) + "\n"


if __name__ == "__main__":
    out = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_OUT
    out.write_text(render())
    print(f"wrote {out}")
