"""SolidCraft implementation of the internal CAD build engine port."""

from .cad_build_adapter import SubprocessCadBuildAdapter


class SolidCraftBuildAdapter(SubprocessCadBuildAdapter):
    """Build project-owned parametric geometry with headless SolidCraft."""

    implementation_name = "solidcraft"
    display_name = "SolidCraft"
    runner_filename = "solidcraft_runner.py"
