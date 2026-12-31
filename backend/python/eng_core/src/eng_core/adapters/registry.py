"""Default adapter composition root; add adapters without changing the spine."""

from pathlib import Path

from .analysis_situs_adapter import FeatureBasedDfmAdapter
from .base import AdapterRegistry, SolverAdapter
from .blender_adapter import ModelingAdapter
from .calculix_adapter import StructuralAnalysisAdapter
from .cfd_adapter import CfdAdapter
from .elmer_adapter import MultiphysicsAdapter
from .geometric_dfm_adapter import GeometricDfmAdapter
from .geometry_check import GeometryCheckAdapter
from .gmsh_adapter import MeshingAdapter
from .kibot_adapter import PcbDfmAdapter
from .kicad_adapter import PcbDesignAdapter
from .materials_adapter import MaterialsAdapter
from .mdo_adapter import MDOAdapter
from .mujoco_adapter import RoboticsSimAdapter
from .nec2_adapter import AntennaAnalysisAdapter
from .openems_adapter import ElectromagneticsAdapter
from .rf_network_adapter import RFNetworkAdapter
from .rust_adapter import RustAdapterRouter, RustCapabilityCatalog, RustExecutor
from .slicer_dfm_adapter import FdmDfmAdapter
from .spice_adapter import CircuitSimAdapter
from .standard_parts_adapter import StandardPartsAdapter
from .wiring_harness_adapter import WiringHarnessAdapter
from .workshop_dfm import WorkshopDfmAdapter


def default_registry(
    *, rust_dir: str | Path | None = None, rust_executor: RustExecutor | None = None
) -> AdapterRegistry:
    registry = AdapterRegistry()
    rust_catalog = RustCapabilityCatalog(rust_dir)
    executor = rust_executor or RustExecutor()

    def register(adapter: SolverAdapter) -> None:
        registry.register(
            RustAdapterRouter(adapter, catalog=rust_catalog, executor=executor)
        )

    register(GeometryCheckAdapter())
    register(RoboticsSimAdapter())
    register(WorkshopDfmAdapter())
    register(GeometricDfmAdapter())
    register(FeatureBasedDfmAdapter())
    register(FdmDfmAdapter())
    register(MeshingAdapter())
    register(ModelingAdapter())
    register(StructuralAnalysisAdapter())
    register(MultiphysicsAdapter())
    register(CfdAdapter(name="cfd", implementation_name="openfoam"))
    register(CfdAdapter(name="aerodynamics", implementation_name="su2"))
    register(PcbDesignAdapter())
    register(PcbDfmAdapter())
    register(CircuitSimAdapter())
    register(WiringHarnessAdapter())
    register(RFNetworkAdapter())
    register(ElectromagneticsAdapter())
    register(AntennaAnalysisAdapter())
    register(MaterialsAdapter())
    register(StandardPartsAdapter())

    def nested_registry() -> AdapterRegistry:
        return default_registry(rust_dir=rust_catalog.rust_dir, rust_executor=executor)

    register(MDOAdapter(registry_factory=nested_registry))
    return registry
