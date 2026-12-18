# TopoPrint Export Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Isolate asynchronous sheet exports, close the rasterization executor with the fragment view, reject unusable basemaps, retain timestamped outputs, and replace TopoPrint's Print action with View.

**Architecture:** A small JavaScript export coordinator owns per-sheet promises and stale-operation checks. Native code owns unique timestamped raster paths, atomic completion, lifecycle shutdown and a path-restricted ACTION_VIEW operation. Existing outputs are retained; only incomplete temporary files from failed rasterization are removed.

**Tech Stack:** Kotlin/Android views and FileProvider, framework-free JavaScript/WebView, Node `node:test`, Gradle nightlyFree OpenGL x86 debug, Waydroid/ADB.

**Spec:** `docs/superpowers/specs/2026-12-17-topoprint-export-fixes-design.md`

## Global Constraints

- Follow the approved spec: do not delete successful old outputs and do not reintroduce bounded cleanup.
- Build `:OsmAnd:assembleNightlyFreeOpenglX86Debug` and test on local Waydroid, not the Galaxy S25.
- Preserve existing JavaScript style and Kotlin file language; keep Android minSdk 24 compatibility.
- Keep the generic WebView print API; only TopoPrint's `printImage` flow changes to View.
- Do not fix unrelated geometry expectations, save threading or existing whitespace findings.
- Add new source/test/documentation files to Git, but do not commit.

## Review Focus

- Replacing sheet A with sheet B while A's rasterization is pending must neither populate B nor trigger A's save/share/view; covered by Task 1's deferred-promise test.
- Repeated actions on one sheet must share its in-flight PNG request rather than rasterize independently; covered by Task 1's promise-cache test.
- Closing and reopening the panel must not leave `ext-rasterize` alive or allow a late terrain callback to submit work; covered by Tasks 2 and 4's thread/lifecycle checks.
- Missing, path-escaping and corrupt requested basemaps must reject without a final PNG; covered by Tasks 3 and 4's failure checks.
- Save/View must refer to the captured sheet and a viewer must receive readable FileProvider access; covered by Tasks 1, 3 and 4's action and intent checks.
- Two outputs produced for the same title must have distinct timestamped names and successful old files must remain; covered by Tasks 3 and 4's filename/retention checks.

---

### Task 1: Per-sheet JavaScript export coordinator

**Files:**
- Create: `plugins/topoprint-osf/extensions/topoprint/sheetexport.js`
- Create: `plugins/topoprint-osf/test/sheetexport.test.js`
- Modify: `plugins/topoprint-osf/extensions/topoprint/app.js`
- Modify: `plugins/topoprint-osf/extensions/topoprint/index.html`

**Interfaces:**
- Produces: `TopoPrintSheetExport.create(actions)` with methods `ensurePng(sheet)`, `save(sheet)`, `share(sheet)` and `view(sheet)`.
- `actions.isCurrent(sheet): boolean` compares the captured object with the current global sheet.
- `actions.rasterize(sheet): Promise<{path:string}>` builds the existing native request from the supplied sheet.
- `actions.saveFile(sheet,png)`, `actions.share(sheet,png)` and `actions.viewImage(sheet,png)` start the corresponding native operation.
- `actions.setProgress(text,fraction)` and `actions.onError(action,error)` are called only for the current sheet; stale errors have `error.stale === true`.
- Later tasks consume native `osmand.viewImage({path,mime})` and the JS helper `outputTimestamp()` for Save names.

- [ ] **Step 1: Write failing deferred-promise tests**

Test that deferred A rasterization followed by replacement with current B neither writes A's result into B nor calls save/share/view; concurrent `ensurePng(A)` calls invoke `rasterize(A)` once; current B can still complete independently. Also test that the Save callback supplies a filename matching `<title>_YYYYMMdd_HHmmss.png` and that `viewImage` receives A's captured path only while A is current.

- [ ] **Step 2: Verify the tests fail for the missing coordinator**

Run: `node --test test/sheetexport.test.js` from `plugins/topoprint-osf`.
Expected: FAIL because `sheetexport.js` does not exist.

- [ ] **Step 3: Implement the coordinator and integrate result actions**

Cache both the in-flight promise and completed PNG on the supplied sheet object. Capture the sheet before every asynchronous action, check `isCurrent` after every await, and never read the global sheet inside a completion callback. Ignore stale action errors in the UI. Add `outputTimestamp()` and save as `<sheet-title>_<timestamp>.png`. Replace `btn-print`/Print with `btn-view`/View and load `sheetexport.js` before `app.js`.

- [ ] **Step 4: Verify coordinator tests pass**

Run: `node --test test/sheetexport.test.js`.
Expected: all coordinator tests PASS.

### Task 2: Executor lifecycle ownership

**Files:**
- Modify: `OsmAnd/src/net/osmand/plus/extensions/WebExtensionCalls.kt`
- Modify: `OsmAnd/src/net/osmand/plus/extensions/WebExtensionFragment.kt`

**Interfaces:**
- Produces: `WebExtensionCalls.close()`; idempotent, rejects new work, removes this bridge's pending Handler callbacks and shuts down/interrupts queued raster work.
- `WebExtensionFragment` retains one `WebExtensionCalls` per view and calls `close()` before destroying its WebView.

- [ ] **Step 1: Record the current lifecycle reproduction**

On the existing build, start a rasterization, close the panel and inspect process threads with `adb shell ps -T -p <pid>`. Record the surviving `ext-rasterize` thread as the failing lifecycle check.

- [ ] **Step 2: Implement close-aware submission and destruction**

Add a volatile closed state and an idempotent `close()`. Guard Handler dispatch and both Executor submission sites (`rasterize` and terrain PNG encoding), handling rejected submission without a crash. Interrupt active strip rendering between rows/strips where possible. Store the bridge in the fragment and invoke `close()` in `onDestroyView()`.

- [ ] **Step 3: Compile the affected Kotlin source**

Run the nightlyFree x86 debug compile/assemble command used by `build_full_x86_debug.sh` and inspect the build log for Kotlin errors.
Expected: compilation succeeds; full Waydroid behavior is verified in Task 4.

### Task 3: Required basemaps, timestamped atomic outputs and View intent

**Files:**
- Modify: `OsmAnd/src/net/osmand/plus/extensions/WebExtensionCalls.kt`
- Modify: `plugins/topoprint-osf/extensions/topoprint/app.js`
- Modify: `plugins/topoprint-osf/topoprint.osf` (generated with `build_osf.sh`)

**Interfaces:**
- Consumes: Task 1's `osmand.viewImage({path,mime})` and native raster requests.
- Produces: `viewImage` in `WebExtensionCalls.API_JS`; unique `render_<yyyyMMdd_HHmmss>_<counter>.png` and `sheet_<yyyyMMdd_HHmmss>_<counter>.png` files.
- Rasterization writes `<final>.tmp` and renames to the final path only after complete success. Save names remain user-facing `<sheet-title>_<timestamp>.png`.

- [ ] **Step 1: Define native failing checks**

Using a raster request with a supplied basemap, record the three expected failures: nonexistent path, canonical path outside `host.outDir`, and corrupt/undecodable image. Each must reject and leave no final PNG. A request without `basemap` remains vector-only. Record that two successful same-title requests currently reuse a filename.

- [ ] **Step 2: Implement the minimal native behavior**

Throw descriptive errors for invalid supplied basemaps and null region decodes. Give render and sheet outputs timestamps plus the existing atomic counter. Remove successful-output cleanup, write each sheet to a temporary sibling, rename on success and delete only temporary/incomplete output on failure. Add `viewImage` with the same canonical-path restriction as Share, an `image/png` FileProvider URI, `ACTION_VIEW` and `FLAG_GRANT_READ_URI_PERMISSION`.

- [ ] **Step 3: Verify source-level behavior and packaging**

Run the coordinator and packaging Node tests, compile the Android variant, and rebuild `topoprint.osf`. Compare packaged TopoPrint entries with source files so the tested JS is the delivered JS.
Expected: new tests pass and packaging matches; unrelated pre-existing geometry tests are handled in Task 4.

### Task 4: Waydroid nightlyFree end-to-end verification

**Files:**
- Modify only if a reproduced defect requires returning to the owning task.
- Test artifacts stay outside Git; do not add generated APKs, logs or screenshots.

**Interfaces:**
- Consumes all preceding behavior and the rebuilt OSF/APK.

- [ ] **Step 1: Run the complete JS suite**

Run: `node --test test/*.test.js` from `plugins/topoprint-osf`.
Expected: all new/coordinator/package tests pass. Report the three existing failures at `geometry.test.js:46`, `geometry.test.js:66` and `utm.test.js:100` separately rather than claiming a green suite.

- [ ] **Step 2: Build and install on Waydroid**

Run `build_full_x86_debug.sh`, which executes `:OsmAnd:assembleNightlyFreeOpenglX86Debug`, connects with `waydroid adb connect`, and installs to `192.168.240.112:5555`.
Expected: BUILD SUCCESSFUL and `adb install` Success.

- [ ] **Step 3: Verify asynchronous and output behavior**

Import the rebuilt OSF and exercise A/B generation with a delayed rasterization, Save, Share and View. Verify stale A cannot affect B, View opens an image viewer, Save includes title and output time, repeated outputs have distinct names, and previous successful render/sheet files remain.

- [ ] **Step 4: Verify basemap failures and lifecycle**

Verify missing, escaping and corrupt requested basemaps show rasterization errors with no final PNG; omitted basemap remains valid. After rasterization, close the panel and confirm `ext-rasterize` disappears with `adb shell ps -T -p <pid>`; reopen and repeat without rejected-execution crashes.

- [ ] **Step 5: Inspect the final change**

Run targeted `git diff --check`, full `git diff --check`, and `git status --short`. Add new source/test files to Git without committing. Report unrelated existing whitespace failures separately and request a final code review before claiming completion.
