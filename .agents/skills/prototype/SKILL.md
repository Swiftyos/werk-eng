---
name: prototype
description: Preview the 3D Build electronics studies with the compiled viewer and saved local results.
---
Run npm run build. In the thread pages folder copy dist/ui/viewer.css and mount the real .sc-modebar > .sc-modebar-studies#study-tabs and .sc-mode-view#mode-view from viewer.html. Extract renderModeView and renderModeBar, escHtml, and the block from let activeCircuitSubView to the RF overlay comment from dist/ui/viewer-app.js. Bind el.studyTabs and el.modeView, stub el.viewbar, exitRf3dMode and closeModePopover, set simRuns and projectStudies to arrays, and activeMode to elec:circuit. Supply activeElectronics from collectElectronicsSummary in dist/kicad-pcb-glb.js with absolute projects/sat_rx_usbc/electronics/sat_rx_usbc.kicad_pcb path, retaining only pcb, circuit, spice and wiring in a local fixture JS. Call renderModeBar() and renderModeView(). Check via show_page and verify the live artifact with werk_mods check in both themes, context.params.filePath set to the PCB, switching circuit subviews and expanding .sc-wire summary.

Before building a preview, match the selected artifact and study IDs to current sources. Inspect actual assembled and exploded hardware and connector close-ups separately from UI fixtures. Confirm apparent gaps numerically; viewer labels do not verify fabrication silkscreen.

## Acceptance and shared review

Before work, read the [shared design review](../design-review/SKILL.md). Apply its six checks to the requested scope before reporting completion. For solver evidence, run its input freshness check before reuse; flag stale or unverified results.

- For assembly previews inspect the assembled and exploded states and a close-up along each port axis. Confirm the installed viewer uses the regenerated asset and the selected solver run belongs to it. Clearly label historical fixtures; never infer physical fit from a screenshot.
- For PCB views compare visible references to the board list; check for duplicates, overlaps, clipping and unreadable labels at fit and zoom in both themes and narrow panes. Keep values discoverable on hover or selection. Check legends, orientation cube and overlay clearance after switching views.
