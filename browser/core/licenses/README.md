# Licence texts copied from upstream

Each file is copied unchanged from the upstream source and version below, for code the build ships
that carries no licence file of its own. Refetch a file when its component's version changes.

| File | Upstream source | Version | Covers |
|---|---|---|---|
| `pyodide-LICENSE` | github.com/pyodide/pyodide `LICENSE` | 0.29.5 | Pyodide; also pyodide/hiwire (MPL-2.0, commit `6a1e672`) linked into it |
| `cpython-license.rst` | github.com/python/cpython `Doc/license.rst` | v3.13.2 | CPython in Pyodide, with the software incorporated in it (expat, libmpdec, mimalloc, zlib, Mersenne Twister, SipHash, dtoa and others) |
| `hacl-star-NOTICE` | github.com/python/cpython `Modules/_hacl/Hacl_Hash_SHA2.c` header | v3.13.2 | HACL* hash code in CPython |
| `bzip2-LICENSE` | sourceware.org/git/bzip2.git `LICENSE` | 1.0.8 | bzip2 in Pyodide |
| `libffi-LICENSE` | github.com/libffi/libffi `LICENSE` | `f08493d` (Pyodide's pin) | libffi in Pyodide |
| `emscripten-LICENSE` | github.com/emscripten-core/emscripten `LICENSE` | 4.0.9 | Emscripten runtime in Pyodide and sqlite-wasm |
| `musl-COPYRIGHT` | github.com/emscripten-core/emscripten `system/lib/libc/musl/COPYRIGHT` | 4.0.9 (same in 5.0.5) | musl libc in Pyodide and sqlite-wasm; also pandas' musl-derived code (its `LICENSES/MUSL_LICENSE` is the same text) |
| `numpy-lapack-lite-LICENSE` | github.com/numpy/numpy `numpy/linalg/lapack_lite/LICENSE.txt` | v2.2.5 | lapack-lite in the numpy wheel |
| `numpy-dragon4-NOTICE` | github.com/numpy/numpy `numpy/_core/src/multiarray/dragon4.c` header | v2.2.5 | dragon4 in the numpy wheel |
| `numpy-pocketfft-LICENSE.md` | github.com/mreineck/pocketfft `LICENSE.md` | `33ae5dc` (numpy v2.2.5 submodule) | pocketfft in the numpy wheel |
| `pandas-*` | github.com/pandas-dev/pandas `LICENSES/` | v2.3.3 | code vendored into the pandas wheel |
| `pi-LICENSE` | github.com/earendil-works/pi `LICENSE` | main | pi-ai, pi-durable, pi-schema, pi-telemetry, chord |
| `galaxy-mcp-LICENSE` | github.com/galaxyproject/galaxy-mcp `LICENSE` | main | galaxy-ops |
| `foundry-LICENSE` | github.com/galaxyproject/foundry `LICENSE` | `5aac370` (Orbit's vendored skills pin) | the Foundry casts in Orbit's vendored skills, shipped beside the worker |
| `sqlite-wasm-LICENSE.md` | github.com/sqlite/sqlite-wasm `LICENSE.md` | main | sqlite-wasm |
| `standard-webhooks-LICENSE` | github.com/standard-webhooks/standard-webhooks `libraries/LICENSE` | `b4d2c14` (npm 1.1.1) | standardwebhooks |
| `fastdom-LICENSE` | fastdom 1.0.12 `README.md`, License section | 1.0.12 | fastdom |
