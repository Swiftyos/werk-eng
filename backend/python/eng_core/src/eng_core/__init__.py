"""Headless, product-independent engineering core."""

from .models import Node, NodeKind, Requirement, SolverRun, Spine
from .service import EngineeringService
from .sqlite_store import SqliteProjectStore
from .store import (
    NodeDiff,
    NodeVerificationState,
    ProjectStore,
    RefNotFoundError,
    RefRecord,
    RevisionConflictError,
    RevisionSummary,
)
from .workshop import WorkshopProfile, validate_workshop
from .workshop_eval import evaluate_workshop

__all__ = [
    "EngineeringService",
    "Node",
    "NodeDiff",
    "NodeKind",
    "NodeVerificationState",
    "ProjectStore",
    "RefNotFoundError",
    "RefRecord",
    "RevisionConflictError",
    "RevisionSummary",
    "SqliteProjectStore",
    "Requirement",
    "SolverRun",
    "Spine",
    "WorkshopProfile",
    "evaluate_workshop",
    "validate_workshop",
]
__version__ = "0.1.0"
