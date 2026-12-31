"""Solver and geometry adapter ports."""

from .base import (
    AdapterContext,
    AdapterError,
    AdapterRegistry,
    AdapterResult,
    SolverAdapter,
)
from .cadquery_adapter import CadBuildAdapter
from .geometry_check import GeometryCheckAdapter
from .materials_adapter import MaterialsAdapter
from .mujoco_adapter import RoboticsSimAdapter
from .registry import default_registry
from .solidcraft_adapter import SolidCraftBuildAdapter
from .standard_parts_adapter import StandardPartsAdapter
from .workshop_dfm import WorkshopDfmAdapter

__all__ = [
    "AdapterContext",
    "AdapterError",
    "AdapterResult",
    "AdapterRegistry",
    "CadBuildAdapter",
    "GeometryCheckAdapter",
    "MaterialsAdapter",
    "RoboticsSimAdapter",
    "SolverAdapter",
    "SolidCraftBuildAdapter",
    "StandardPartsAdapter",
    "WorkshopDfmAdapter",
    "default_registry",
]
