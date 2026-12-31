"""CadQuery implementation of the internal CAD build engine port."""

from .cad_build_adapter import SubprocessCadBuildAdapter


class CadBuildAdapter(SubprocessCadBuildAdapter):
    """Retain the explicit CadQuery engine for existing embedding callers."""

    implementation_name = "cadquery"
    display_name = "CadQuery"
    runner_filename = "cadquery_runner.py"
