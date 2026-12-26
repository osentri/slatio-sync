# verify-py: independent vector verifier

Checks `../vectors/v1.json` (format 1.0 items) and, with a second argument, `../vectors/v1.1.json` (format 1.1: checkpoint subkey, parts, signed checkpoint, negatives) against `../../../docs/FORMAT.md` with Python and `cryptography` only.

## Independence rule
The author read only `docs/FORMAT.md` and the vector files. Never read, grep or list `src/`, `test/`, `scripts/` or `spikes/` while editing this verifier. Where the spec is ambiguous, report the ambiguity and test the reading the text supports. Do not copy behaviour from the TypeScript.

## Run
    python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
    .venv/bin/python -I verify_vectors.py [path/to/v1.json [path/to/v1.1.json]]
    # full run: .venv/bin/python -I verify_vectors.py ../vectors/v1.json ../vectors/v1.1.json

Without the second argument only the 1.0 checks run. The 1.1 file reuses the inputs (vault id, keys, authority key) of `v1.json`.

`verify_header_floor.py` checks `../vectors/header-floor-v1.json`: a remembered header floor may lack its digest; a checkpoint floor may not.

One PASS/FAIL line per check; exit code 1 on any FAIL.
