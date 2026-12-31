# Materials library example

This example spine uses the shared, repo-stored catalog at
`python/eng_core/src/eng_core/data/materials.yaml`. The file is part of
`eng_core`, is marked `storage: repo`, and contains common FDM filaments,
screw/bolt materials, heat-set insert brass, bearing steel, wire insulation, and
purchased sheet/rod stock. It is reference data, not a solver recipe. People can
use these entries offline without a Materials Project API key.

Project-specific suppliers, grades, and allowables can still override the shared
catalog with `metadata.materials.catalog: catalog/materials.yaml` in a project.
Those project-owned values belong in the project repository, not in `eng_core`.

## Local lookup

Assign a catalog ID or alias on any node. Local lookup is the default and needs
no API key or network access:

```yaml
metadata:
  materials:
    catalog: repo
    source: local
root:
  id: assembly
  kind: assembly
  parameters:
    material: bambu-pla-basic
  children:
    - id: screw
      kind: part
      parameters:
        material: 12.9-alloy-steel # alias of class-12-9
      requirements:
        - id: screw_yield
          description: Check the declared property-class value.
          category: performance
          metric: tensile_yield_strength
          adapter: materials
          operator: ">="
          target: { value: 1100, unit: MPa }
```

```sh
uv run --package eng-core eng-core run examples/materials_library --adapter materials
```

The report separates each node's metrics and saves the repo catalog hash under a
`repo://` source key, plus a run-local evidence copy. Generic values are typical
starting points. Fastener values refer to their declared ISO property class, with
diameter and standard-edition caveats. Neither is a supplier batch certificate or
a design allowable.

## Bambu Lab manufacturer data

Entries prefixed `bambu-` are branded products, not generic material aliases.
Their numerical properties come from the exact Bambu Lab TDS and, where
explicitly identified, product page linked in each entry. Published tolerances,
orientation, conditioning, and test methods are retained in `property_notes`.
Current entries cover PLA Basic, PETG Basic, ABS, ASA, PLA Aero, ASA Aero,
PA6-CF, and PC. The catalog includes the supplied PLA Basic TDS, PETG Basic
product page and TDS, ASA filament guide and TDS, and the PLA Aero and ASA Aero
product pages and TDS documents. Add other products from
[Bambu Lab's filament collections](https://bambulab.com/en-eu/filament/collections)
with their own TDS rather than copying values between brands.

For Aero filaments, `density` is the manufacturer's filament density and
`printed_density` is a product-page comparison range for foamed prints, not a
specification limit. Printed density changes with temperature, flow rate, speed,
geometry, and infill; the TDS mechanical values must not be treated as allowables
for every foamed print.

## Materials Project live lookup and permanent cache

The official summary API behind
[next-gen.materialsproject.org](https://next-gen.materialsproject.org/) is
opt-in per node. Use a numeric or current alphabetical Materials Project ID:

```yaml
- id: silicon_reference
  kind: part
  parameters:
    material: mp-149
    material_source: materials_project
  requirements:
    - id: silicon_density
      description: Example computed-density check.
      category: other
      metric: density
      adapter: materials
      operator: ">="
      target: { value: 2.0, unit: g/cm^3 }
```

Set `MATERIALS_PROJECT_API_KEY` in the environment (`MP_API_KEY` is also
accepted). The adapter and refresh command do not read or commit `.env`; load it
in your shell:

```sh
set -a
source .env
set +a
uv run --package eng-core eng-core run <project> --adapter materials
```

Live runs save the raw JSON response, API version, requested ID, and returned ID.
Current MP responses may return a padded alphabetical ID for a numeric request.
Never put the key in `spine.yaml`, run parameters, catalog files, or cache files.

To retain selected summaries for future offline use, explicitly refresh the
separate repo cache:

```sh
uv run --package eng-core eng-core refresh-materials mp-149
```

This updates `python/eng_core/src/eng_core/data/materials_project_cache.yaml`,
which is marked `storage: repo` and `cache: permanent`. It stores summary data,
requested and returned IDs, retrieval time, fields, and API version, never request
headers or credentials. Refreshing does not overwrite the curated catalog or its
manufacturer values. Ordinary engineering runs never rewrite either repo file.

Use `material_source: materials_project_cache` for an explicit offline cache
lookup, or `auto` to try the shared catalog, then the permanent cache, then a
live MP request for an ID. MP density, modulus, band gap, and stability are
computed crystal data, not bulk printed-part, fastener, or purchased-stock
allowables. Review cached snapshots before using them for optimization or release
runs.
