# External benchmark qualification, 2026-12-31

This document records the bounded official-benchmark triage performed for the AFOL agent evaluation branch. It is a qualification record, not a claim that the full external benchmarks were executed.

The machine was Ubuntu Linux x86_64 with 2 CPUs, 8 GiB RAM, Docker 29.10.0, no GPU, and approximately 100 GiB free disk. Full datasets, reference solutions, model weights, and benchmark container images were not downloaded. The machine-readable source record is `evidence/external-qualification-20261231.json`.

## RepoQA Search Needle Function

Status: **small selection qualified; zero-cost oracle and negative controls verified; live execution deferred**.

- Source: <https://github.com/evalplus/repoqa>
- Harness commit: `ae876deb1365dbf5a15b0533723c8ed123eee586`
- License: Apache-2.0
- Dataset release: `2024-06-23`
- Asset: `repoqa-2024-06-23.json.gz`, 12,525,636 compressed bytes
- Download boundary: only HTTP range `bytes=0-1048575`; the full dataset was not downloaded
- Compressed range SHA-256: `2bc7043cd080b6f7ef52d594fbd9504f3427e93986c19e9453c7ea93f34046d0`
- Decompressed prefix SHA-256: `8493822311a80da2bb49d00403312a07f7e345c4fa127f542d68edbe51482380`

Selected tasks:

1. `python::psf/black::_merge_string_group`
   - Repository commit `f03ee113c9f3dfeb477f2d4247bfb7de2e5f465c`
   - Needle metadata SHA-256 `fe31e1e980c54d27e7026904b4027eea863b79367e9c67e8d62790031ecb6ccc`
   - Oracle positive: best target correct, similarity 1.0, pass at threshold 0.8
   - Negative control: swapped needle selected the wrong function and failed
2. `python::psf/black::convert_unchanged_lines`
   - Repository commit `f03ee113c9f3dfeb477f2d4247bfb7de2e5f465c`
   - Needle metadata SHA-256 `aeb44c2577262d365abf551041a67d87a151e6d769bd73316242013eeb27651d`
   - Oracle positive: best target correct, similarity 1.0, pass at threshold 0.8
   - Negative control: swapped needle selected the wrong function and failed

Caveats: the official construction defaults to a 16k-token code context and normally requires Python dependencies including `transformers` and tree-sitter. Reference function bytes were used only inside the temporary qualification check and were not committed or exposed as agent-visible inputs.

## SWE-bench Lite

Status: **metadata-qualified small selection; execution disqualified under the no-large-download constraint**.

- Source: <https://huggingface.co/datasets/princeton-nlp/SWE-bench_Lite>
- Dataset revision: `6ec7bb89b9342f664a54a6e0a6ea6501d3437cc2`
- API last modified: `2025-03-03T05:29:31.000Z`
- Format: Parquet, 300 test examples; documented download size 1,239,091 bytes
- Pinned test Parquet content length: 1,119,540 bytes
- License: not declared in the inspected dataset card; verify before redistribution
- Download boundary: datasets-server rows API `offset=0&length=2`; the full dataset was not downloaded

Selected metadata rows:

1. `astropy__astropy-12907`, base commit `d16bfe05a744909de4b27f5875fe0d4ed41ce607`, row SHA-256 `4976f6de9539757d3e04625bad9dafb09c7dc058673fbb88901fddb30aa462da`
2. `astropy__astropy-14182`, base commit `a5917978be39d13cd90b517e1de4e7a539ffaa48`, row SHA-256 `270872e883dc54d072b5db31f3e152e7fa8346239fddf0f71d3206df0ea88621`

Execution caveat: official evaluation requires repository checkouts, environment setup, test infrastructure, and harness/container artifacts beyond the small metadata selection. Gold patches and test patches are reference material and must remain outside the agent-visible environment.

## Terminal-Bench 4.1

Status: **one CPU-only candidate qualified metadata-only; execution deferred because Harbor setup and image size were not verified**.

- Source: <https://github.com/harbor-framework/terminal-bench>
- Tag: `v4.1.0`
- Commit: `4070d6cef56a7d20cb5dc98d5e10ada88a6b9440`
- License: Apache-2.0
- Selected task: `terminal-bench/interleaved-vigenere` version `2.2.1`
- Dataset digest: `sha256:83a4f0074137ab36629d33f3f4045d62b63b0feb83295ff7cb6636cbedd31bc0`
- Task tree SHA: `e5c0e92a3cee48364c402a3f90393ab40285d603`
- `task.toml` SHA-256: `88e5b8bfc43b01560b6476bdff6b04ecc63ddaa9fa849571531a21c09bffa139`
- Instruction SHA-256: `d9a28686a9f18d5f76ef876f7b035d90bdede6d0625056e581fc65fba0e2f3cd`
- Declared resources: 4 CPUs, 4096 MiB memory, 10240 MiB storage, 0 GPUs
- Agent timeout 28,800 seconds; verifier timeout 900 seconds

Rejected examples: `terminal-bench/math-eval-grader` declares an H100 GPU and 16 GiB memory; `terminal-bench/html-js-filter` declares 8 GiB memory and a browser verifier, so it is not a small first CPU-only selection on this 2-core/8 GiB host.

Execution caveat: the host has Docker, but the task requests more CPUs than the VM has and the Harbor/container image pull size was not established. Reference solution files exist upstream and must not be mounted or exposed to the agent. Process disclosure: a shallow source checkout of about 444 MiB (405.53 MiB git pack) was created during qualification, included upstream reference files, was never used for agent execution or mounted/exposed to an agent, and was deleted. This exceeded the intended small-download budget; future qualification should use sparse metadata-only retrieval.
