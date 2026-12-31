"""Parametric mounting plate built with headless SolidCraft."""

from typing import Any, Protocol

from pint import Quantity


class Design(Protocol):
    def call(self, command: str, **params: Any) -> dict[str, Any]: ...


def build(parameters: dict[str, Quantity], design: Design) -> None:
    """Create the plate and its through-hole in the supplied design session."""
    length = parameters["length"].to("mm").magnitude
    width = parameters["width"].to("mm").magnitude
    thickness = parameters["thickness"].to("mm").magnitude
    hole_diameter = parameters["hole_diameter"].to("mm").magnitude
    if min(length, width, thickness, hole_diameter) <= 0:
        raise ValueError("Plate dimensions and hole diameter must be positive")

    design.call(
        "solid.box",
        length=length,
        width=width,
        height=thickness,
        corner=[-length / 2, -width / 2, 0],
        body_name="plate",
    )
    design.call(
        "solid.hole",
        position=[0, 0, thickness],
        diameter=hole_diameter,
    )
