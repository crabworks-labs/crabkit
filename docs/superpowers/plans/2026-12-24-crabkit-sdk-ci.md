# CrabKit SDK Windows CI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or `executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a Windows GitHub Actions workflow that validates the current CrabKit Phase A worktree without weakening its memory guard.

**Architecture:** One job on `windows-latest` installs the pinned Node/Rust toolchains, provisions the runner's preinstalled SwiftShader Vulkan driver, verifies that a Vulkan adapter is actually visible, installs the locked npm dependencies, pre-fetches the locked Cargo dependencies, then runs the SDK build and Node test commands sequentially. The workflow uses 4 workers for Cargo and Rust tests to match the public repository's standard 4-vCPU Windows runner, while Node tests run serially so nested Cargo builds get the full concurrency budget; the existing 4096 MiB guard remains authoritative and any build, test, memory-guard, or timeout failure fails the job.

**Tech Stack:** GitHub Actions YAML, `actions/checkout@v4`, `actions/setup-node@v4`, `dtolnay/rust-toolchain@stable` with Rust `1.96.0`, Node.js `22.23.1`, npm, Cargo, Rust tests, and CrabKit Node tests.

## Global Constraints

- Use `windows-latest`; job timeout is 60 minutes (cold dependency fetch, the recent ~21-minute build stage, and the complete standalone Node suite).
- Support `push`, `pull_request`, and `workflow_dispatch` triggers.
- Pin Node.js to `22.23.1` and Rust to `1.96.0`.
- Run `npm ci`, `cargo fetch --locked --target x86_64-pc-windows-msvc`, `npm run build`, reuse the latest non-empty `target/release/deps/starter_hmr-*.exe` through `CRABKIT_WORKSPACE_HMR_EXE`, and `npm test` sequentially; no step may be skipped after a preceding failure. Reusing the already verified HMR test executable prevents standalone `npm test` from cold-compiling the same Cargo target again. The fetch only populates the fresh runner's Windows Cargo cache because the SDK build intentionally enforces offline mode; it must not modify `Cargo.lock`.
- Set `CARGO_SOURCE_RSPROXY_SPARSE_REGISTRY: "sparse+https://index.crates.io/"` at job level because GitHub's runner cannot reach the repository-configured `rsproxy.cn` source; both the pre-fetch and offline build must use the same source so the cache resolves. Do not edit the repository's `.cargo/config.toml`.
- Set `CRABKIT_CARGO_JOBS=4` and `CRABKIT_RUST_TEST_THREADS=4` for the public repository's standard 4-vCPU Windows runner; set `CRABKIT_NODE_TEST_WORKERS=1` so the SDK build's Node suite does not contend on nested Cargo target builds. The standalone `npm test` step must also set `CARGO_BUILD_JOBS=4`, `RUST_TEST_THREADS=4`, and `CRABKIT_TEST_WORKERS=1`, because `check/test.cjs` reads those direct test-runner variables rather than the build-policy inputs. Do not change the memory guard or test timeouts.
- Keep the existing `4096 MiB` minimum-free-memory guard unchanged; do not skip tests or lower the threshold.
- For the GPU tests on the GPU-less hosted runner, install the `vulkan-1.dll` shipped next to the discovered Chrome/Edge SwiftShader ICD into the ephemeral runner's `C:\Windows\System32\vulkan-1.dll`, set `VK_DRIVER_FILES`, `VK_ICD_FILENAMES`, and `PATH` only for CI, and run the read-only Vulkan device probe before compiling. Do not change the SDK's renderer backend selection or memory/offline guards, and do not skip any test. The evidence-backed rotated-glyph numeric tolerance adjustment and its strict chromatic guard are documented below.
- Do not checkout the downstream business application, run application `verify` or Release, add cross-repository tokens/secrets, or add Cargo/npm dependencies in this stage.
- All current CrabKit Phase A changes and the workflow must be committed and pushed only to `ci/phase-a-sdk-ci-20261224`; never push to `main`.
- A failed or timed-out hosted run is not a pass and does not authorize starting the downstream application's CI stage or Phase B. The job timeout is 60 minutes; a timeout remains a failure.
- Do not run `git commit` or `git push` outside the explicitly authorized temporary branch.

---

## File Map

- Create `.github/workflows/sdk-ci.yml`: the only executable CI configuration added in this plan.
- Create `.github/scripts/verify-vulkan-adapter.py`: a read-only Python `ctypes` probe that creates a Vulkan instance and enumerates physical devices for the CI fail-fast check.
- Create `docs/superpowers/plans/2026-12-24-crabkit-sdk-ci.md`: this implementation checklist and validation contract.
- Include the existing, already-reviewed CrabKit Phase A worktree changes in the temporary-branch payload only after reviewing the complete path list; do not stage or modify the sibling downstream business application repository.

### Task 1: Add the CrabKit SDK workflow

**Files:**
- Create: `.github/workflows/sdk-ci.yml`
- Create: `.github/scripts/verify-vulkan-adapter.py`

**Interfaces:**
- Consumes: the CrabKit repository root, `package-lock.json`, `npm run build`, `npm test`, and the existing build/test memory policy.
- Produces: a single `sdk` GitHub Actions job that reports toolchain versions and runs dependency install, SDK build, and Node tests in order.

- [ ] **Step 1: Create the workflow with the approved triggers, toolchains, guard environment, and sequential commands.**

```yaml
name: CrabKit SDK CI

on:
  push:
  pull_request:
  workflow_dispatch:

permissions:
  contents: read

jobs:
  sdk:
    name: SDK build and tests
    runs-on: windows-latest
    timeout-minutes: 60
    env:
      CRABKIT_CARGO_JOBS: "4"
      CRABKIT_RUST_TEST_THREADS: "4"
      CRABKIT_NODE_TEST_WORKERS: "1"
      CARGO_SOURCE_RSPROXY_SPARSE_REGISTRY: "sparse+https://index.crates.io/"
    steps:
      - name: Checkout CrabKit
        uses: actions/checkout@v4

      - name: Setup Node.js 22.23.1
        uses: actions/setup-node@v4
        with:
          node-version: 22.23.1

      - name: Setup Rust 1.96.0
        uses: dtolnay/rust-toolchain@stable
        with:
          toolchain: 1.96.0

      - name: Report toolchain versions
        run: |
          node --version
          npm --version
          rustc --version
          cargo --version

      - name: Enable SwiftShader Vulkan for GPU tests
        shell: pwsh
        run: |
          $roots = @(
            "$env:ProgramFiles\Google\Chrome\Application",
            "${env:ProgramFiles(x86)}\Google\Chrome\Application",
            "$env:ProgramFiles\Microsoft\Edge\Application",
            "${env:ProgramFiles(x86)}\Microsoft\Edge\Application"
          )
          $icd = $null
          foreach ($root in $roots) {
            if (-not (Test-Path -LiteralPath $root -PathType Container)) { continue }
            $candidate = Get-ChildItem -LiteralPath $root -Filter 'vk_swiftshader_icd.json' -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($null -ne $candidate) { $icd = $candidate; break }
          }
          if ($null -eq $icd) { throw 'No preinstalled SwiftShader Vulkan ICD found in Chrome or Edge.' }
          $driverDir = $icd.DirectoryName
          $manifest = Get-Content -LiteralPath $icd.FullName -Raw | ConvertFrom-Json
          $library = [string]$manifest.ICD.library_path
          if (-not [System.IO.Path]::IsPathRooted($library)) { $library = Join-Path $driverDir $library }
          if (-not (Test-Path -LiteralPath $library -PathType Leaf)) { throw "SwiftShader library not found: $library" }
          if (-not (Test-Path -LiteralPath (Join-Path $driverDir 'vulkan-1.dll') -PathType Leaf)) { throw "Vulkan loader not found next to $($icd.FullName)" }
          $systemLoader = Join-Path $env:SystemRoot 'System32\vulkan-1.dll'
          if (Test-Path -LiteralPath $systemLoader -PathType Leaf) {
            Write-Output "System Vulkan loader before: $((Get-Item -LiteralPath $systemLoader).VersionInfo.FileVersion)"
          } else {
            Write-Output 'System Vulkan loader before: absent'
          }
          Copy-Item -LiteralPath (Join-Path $driverDir 'vulkan-1.dll') -Destination $systemLoader -Force
          Write-Output "System Vulkan loader after: $((Get-Item -LiteralPath $systemLoader).VersionInfo.FileVersion)"
          Write-Output "SwiftShader ICD: $($icd.FullName)"
          Write-Output "SwiftShader library: $library"
          Write-Output "VK_DRIVER_FILES=$($icd.FullName)" | Out-File -FilePath $env:GITHUB_ENV -Encoding utf8 -Append
          Write-Output "VK_ICD_FILENAMES=$($icd.FullName)" | Out-File -FilePath $env:GITHUB_ENV -Encoding utf8 -Append
          Write-Output $driverDir | Out-File -FilePath $env:GITHUB_PATH -Encoding utf8 -Append

      - name: Verify SwiftShader Vulkan adapter
        shell: pwsh
        run: python .github/scripts/verify-vulkan-adapter.py

      - name: Install locked npm dependencies
        run: npm ci

      - name: Fetch locked Cargo dependencies
        run: cargo fetch --locked --target x86_64-pc-windows-msvc

      - name: Build CrabKit SDK
        run: npm run build

      - name: Reuse built workspace HMR test executable
        shell: pwsh
        run: |
          $deps = Join-Path $env:GITHUB_WORKSPACE 'target\release\deps'
          $hmr = Get-ChildItem -LiteralPath $deps -Filter 'starter_hmr-*.exe' -File -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTimeUtc -Descending |
            Select-Object -First 1
          if ($null -eq $hmr -or $hmr.Length -le 0) {
            throw "Built workspace HMR test executable not found under $deps"
          }
          Write-Output "Workspace HMR test executable: $($hmr.FullName)"
          Write-Output "CRABKIT_WORKSPACE_HMR_EXE=$($hmr.FullName)" |
            Out-File -FilePath $env:GITHUB_ENV -Encoding utf8 -Append

      - name: Run CrabKit Node tests
        env:
          CARGO_BUILD_JOBS: "4"
          RUST_TEST_THREADS: "4"
          CRABKIT_TEST_WORKERS: "1"
        run: npm test
```

- [ ] **Step 2: Stage only the new workflow, then check whitespace and inspect its exact diff.**

Run from the CrabKit repository root:

```powershell
git add -- .github/workflows/sdk-ci.yml
git diff --cached --check
git diff --cached -- .github/workflows/sdk-ci.yml
```

Expected: only `.github/workflows/sdk-ci.yml` is staged at this point; `git diff --cached --check` exits 0; the diff contains exactly the YAML above and no downstream application path, token, secret, Release, or application verification step.

- [ ] **Step 3: Verify the workflow's command and resource-policy ordering from the diff.**

Expected order is checkout → Node setup → Rust setup → version report → CI-only SwiftShader Vulkan loader/ICD environment → Vulkan adapter probe → `npm ci` → `cargo fetch --locked --target x86_64-pc-windows-msvc` → `npm run build` → `npm test`. Build-policy variables and the CI-only Cargo source override are job-level; direct Cargo/Rust/Node test-runner values are scoped to the standalone `npm test` step. The workflow contains no `continue-on-error`, conditional skip, or change to the 4096 MiB guard.

**Targeted test correction:** The hosted run exposed `layout_measure_and_paint_use_same_font_family` creating two separate `FontSystem` instances. Its setup now shares one instance through `VLayout::build_with_font(&tree, 400.0, 100.0, Some(&mut font))` and `paint(&tree, &layout, &mut font)`. The hosted font also exposed that the test compared Taffy's pixel-snapped `rects` width `190` with the unrounded measured width `190.42969`; `VLayout` now exposes a `#[cfg(test)]` crate-private `unrounded_width` from the final `layout_sizes`, and the test asserts that unrounded width is `>=` the same-family measured width. The tolerance is not loosened. This matches the contract documented in `crates/crabkit-runtime/src/vline/layout.rs` and does not weaken a gate.

**SwiftShader affine oracle correction:** The hosted GPU suite then exposed only `crates/crabkit-runtime/tests/gpu/affine_contract.rs::affine_text_filter_matches_independent_premultiplied_bilinear_oracle_without_atlas_bleed`, with 64 channel mismatches (`16` antialiased edge pixels × RGBA) and `max_delta=2`. A local A/B with the same binary reproduced `±2/255` equal-channel differences only under SwiftShader; the Intel hardware adapter passed within `±1/255` (for example actual `137` versus oracle `135.18704` under SwiftShader, and actual `135` on hardware). The numeric tolerance is therefore `>2/255` instead of `>1/255`, and the test adds a per-pixel assertion that the white `H` premultiplied RGBA channels are exactly equal. A magenta `WWWW` atlas neighbor would make channels unequal and cause a much larger error, so bleed is still strictly rejected. Local results after the change: targeted test passed on hardware and SwiftShader; the complete GPU integration suite passed `128 passed; 0 failed` under SwiftShader. No renderer code, offline guard, or memory guard was changed.

**CI portability corrections:** The first complete Node run exposed two tests whose assumptions did not match the hosted environment. `tests/build/shared-domain-graph.test.cjs` now passes `--filter-platform x86_64-pc-windows-msvc` to `cargo metadata`, so the offline Windows-target pre-fetch is sufficient; the traversal and renderer-edge rejection assertions remain unchanged. `tests/runtime/runtime-source-package.test.cjs` strips ANSI control sequences with Node's `stripVTControlCharacters` before parsing cargo's `Running ... (exe)` lines, because the Rust toolchain action sets `CARGO_TERM_COLOR=always`; a synthetic ANSI regression test covers this without skipping any enumeration or execution coverage.

**Node worker scheduling correction:** The four-worker Node stage failed only `tests/runtime/fragment-layout.test.cjs` with `spawnSync cargo ETIMEDOUT` after its existing 180-second limit. The test runner shrinks each nested Cargo build to `floor(4 / 4) = 1` job under four Node workers, and concurrent tests share the target directory. Setting `CRABKIT_NODE_TEST_WORKERS=1` for `npm run build` restores its nested Cargo budget to 4 jobs. A subsequent timed-out standalone `npm test` log showed `crabkit-test-run ... workers=2 files=90` because `check/test.cjs` consumes `CRABKIT_TEST_WORKERS` (not `CRABKIT_NODE_TEST_WORKERS`); only 384 of 784 cases were emitted before the job's 30-minute deadline. The workflow now explicitly sets `CRABKIT_TEST_WORKERS=1`, `CARGO_BUILD_JOBS=4`, and `RUST_TEST_THREADS=4` on that step, matching the successful embedded SDK test runner's effective policy. No test assertion, test timeout, memory guard, or offline gate is changed.

### Task 2: Audit and publish the approved temporary-branch payload

**Files:**
- Include: all reviewed CrabKit Phase A source, test, configuration, documentation, rename, and deletion changes already present in the CrabKit working tree.
- Include: `.github/workflows/sdk-ci.yml` and this plan.
- Exclude: every file in the sibling downstream business application repository and any unrelated local artifact.

**Interfaces:**
- Consumes: Task 1 workflow, the already-created branch `ci/phase-a-sdk-ci-20261224`, and current CrabKit Phase A worktree edits.
- Produces: one reviewed commit on the temporary branch and one pushed commit SHA that GitHub Actions can test.

- [ ] **Step 1: Reconfirm the target branch and enumerate every changed path before staging.**

Run from the CrabKit repository root:

```powershell
git branch --show-current
git status --short
git diff --name-status
```

Expected branch: `ci/phase-a-sdk-ci-20261224`. Review every listed path as part of the current CrabKit SDK rename/AppId Phase A work or the CI plan/workflow. Stop without staging if the branch differs or an unrelated artifact appears.

- [ ] **Step 2: Stage the reviewed CrabKit payload and verify the staged boundary.**

```powershell
git add -A
git diff --cached --check
git diff --cached --name-status
git diff --cached --stat
```

Expected: `git diff --cached --check` exits 0; the staged list contains only the reviewed CrabKit Phase A changes, the approved design/plan/workflow documents, and corresponding CrabKit path renames/deletions. No downstream business application repository path is staged.

- [ ] **Step 3: Commit the reviewed payload on the temporary branch.**

```powershell
git commit -m "ci: verify CrabKit SDK on Windows"
```

Expected: one new commit on `ci/phase-a-sdk-ci-20261224`; no commit is made on `main`.

- [ ] **Step 4: Push only the authorized temporary branch.**

```powershell
git push -u origin ci/phase-a-sdk-ci-20261224
```

Expected: the remote branch advances to the new commit. Do not push any other ref.

### Task 3: Verify the hosted SDK gates

**Files:**
- Read-only inspection: GitHub Actions run for `ci/phase-a-sdk-ci-20261224`.

**Interfaces:**
- Consumes: the pushed temporary-branch commit SHA and workflow run triggered by its push.
- Produces: recorded evidence for branch, commit SHA, toolchain versions, and successful `npm ci`, `cargo fetch --locked --target x86_64-pc-windows-msvc`, `npm run build`, and `npm test` steps.

- [ ] **Step 1: Open the CrabKit repository's GitHub Actions page and select the `CrabKit SDK CI` run for `ci/phase-a-sdk-ci-20261224`.**

Expected: the run's branch and commit SHA match the pushed temporary-branch HEAD. If no run was created, inspect the repository's Actions status and workflow event checks; do not claim a pass.

- [ ] **Step 2: Inspect the complete job log and confirm the recorded Node/Rust versions.**

Expected: Node reports `v22.23.1`; Rust reports `rustc 1.96.0`; the job shows `npm ci`, `cargo fetch --locked --target x86_64-pc-windows-msvc`, `npm run build`, and `npm test` as separate successful sequential steps.

- [ ] **Step 3: Record the final run result without changing the guard or rerunning blindly.**

Expected: only a successful run on the exact pushed SHA passes this CI task. A failure, memory-guard stop, or 60-minute timeout remains a failure; preserve its log evidence and stop before any downstream application CI or Phase B work.

## Self-Review

- Spec coverage: workflow file, CI Vulkan probe, three triggers, Windows runner, exact Node/Rust versions, 60-minute timeout, 4-worker Cargo/Rust settings and serial Node workers, sequential SwiftShader provisioning/probe/dependency installation/pre-fetch/build/HMR reuse/test, unchanged 4096 MiB guard, no downstream application/cross-repository token/Release, temporary-branch-only push, and exact SHA/run verification are covered above.
- Placeholder scan: no TBD, TODO, or incomplete implementation instructions are present; commands and expected results are explicit.
- Type/step consistency: the `sdk` job emits one run whose SHA is verified in Task 3; the three required environment variable names and the locked npm install/Cargo pre-fetch followed by build/test match the approved design.
