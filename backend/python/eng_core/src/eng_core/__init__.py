"""Headless, product-independent engineering core."""

from .models import Node, NodeKind, Requirement, SolverRun, Spine
from .service import EngineeringService
from .workshop import WorkshopProfile, validate_workshop
from .workshop_eval import evaluate_workshop

__all__ = [
    "EngineeringService",
    "Node",
    "NodeKind",
    "Requirement",
    "SolverRun",
    "Spine",
    "WorkshopProfile",
    "evaluate_workshop",
    "validate_workshop",
]
__version__ = "0.1.0"
