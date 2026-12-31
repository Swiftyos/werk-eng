# Bracket assembly example

This is a project workspace, not a core recipe. The same project-owned script builds both bodies with different parameters. The root assembly, ports, transforms, variants, and requirements are declared in spine.yaml.

The default SolidCraft entrypoint is `build(parameters, design)`. Parameters are Pint quantities; command lengths passed to the headless MCP-backed `design` facade are numeric millimetres. The script mutates the session rather than returning a shape. The runner discovers MCP tools and command schemas, checks tool errors, allows only explicit existing input/output directories, saves the native design, exports AP242 STEP and STL, and accepts only closed bodies with exact B-Rep volume. The pinned SolidCraft package and MCP SDK are installed by `uv sync --all-packages` or `python3 scripts/install_engineering_tools.py dfm --project-root "$PWD"`; the CLI may download on first use.

From the monorepo root run:

    uv run --package eng-core eng-core validate examples/bracket_assembly
    uv run --package eng-core eng-core run examples/bracket_assembly

Generated STEP, USDA, glTF, mesh, and run provenance files are written under artifacts/ and runs/. requirements.yaml is a generated review view; spine.yaml is authoritative. The manual fit review intentionally remains unverified until a person supplies evidence.
