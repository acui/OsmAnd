# TopoPrint export fixes design

## Intent

Fix review issues 1, 3, 4 and 5 without allowing an old asynchronous sheet operation to affect a newer sheet, leaking the rasterization executor, or silently exporting an incomplete basemap. Replace the result-screen Print action with View. Verify on local Waydroid using the nightlyFree variant.

## Goals

- Bind rasterization, progress, save, share and view callbacks to the sheet that started them.
- Reject stale sheet operations instead of applying their result to the current sheet.
- Shut down the native rasterization executor with the fragment view lifecycle.
- Fail rasterization when a requested basemap is missing, outside the allowed directory, unreadable or undecodable.
- Avoid output-name collisions with timestamps; retain old outputs as requested.
- View the generated PNG through an Android image viewer instead of opening the print UI.
- Include the title and output time in saved PNG filenames, using second precision (`yyyyMMdd_HHmmss`); native outputs also retain an atomic counter for same-second uniqueness.

## Non-goals

- Do not implement the old-output cleanup or bounded-retention policy previously proposed; the user explicitly chose timestamped retained outputs.
- Do not change unrelated save threading, geometry expectations or whitespace findings from the earlier review.
- Do not remove the generic WebView print API used by other extensions.

## Approach

Extract a small testable JavaScript export coordinator. Each composed sheet owns its PNG promise and result. Save, share and view capture that sheet and its display name; a generation check prevents stale completions from updating progress, populating another sheet or starting a native action.

Use a unique timestamped name for every native raster output. Write to a temporary sibling and rename only after successful completion, deleting only a failed temporary output. Existing successful outputs remain untouched. Saving adds a fresh output timestamp to the user-facing title.

Retain `WebExtensionCalls` in `WebExtensionFragment` and close it during `onDestroyView()`. Closing rejects new work, removes pending bridge callbacks and shuts down the executor; worker submission paths handle an already-closed bridge without crashing.

Treat a supplied basemap as required. Canonical-path or existence failures and region-decoder failures reject rasterization. Only an omitted basemap selects vector-only rendering. Replace `printImage` in the TopoPrint flow with a path-restricted `viewImage` ACTION_VIEW intent using the existing FileProvider.

## Alternatives considered

- Bounded deletion of old outputs: rejected by the user in favor of timestamped retained outputs.
- Full cross-layer file leases: unnecessary once old outputs are retained and printing is replaced by viewing.
- Keeping callbacks inline in `app.js`: possible, but a small coordinator gives the A/B asynchronous race a deterministic Node regression test.

## Verification

- Node regression test proves an old deferred rasterization cannot populate or export through the new sheet.
- Run the complete TopoPrint Node suite and report the three pre-existing geometry/UTM failures separately.
- Compile and install the nightlyFree x86 debug build for Waydroid.
- On Waydroid verify A/B generation isolation, View, timestamped Save names, missing/corrupt basemap errors, retained distinct outputs, and `ext-rasterize` thread termination after closing the panel.
- Rebuild `topoprint.osf` from final sources and verify its packaged files match the tested sources.
