# Recorded device outputs

One folder per device case. Each file is the raw output of one command
(`show version` -> `show_version.txt`, API calls -> `*.json`), and `expected.json`
lists the facts the parser must produce.

The serials and hostnames are invented. To add a real device: paste its outputs here
(remove secrets, change serials if you like), write `expected.json`, run `pytest tests/test_parsers.py`.
