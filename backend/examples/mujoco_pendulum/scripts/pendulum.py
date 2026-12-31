"""Project-owned MJCF generator. The core supplies Pint quantities and args."""

from __future__ import annotations

from typing import Protocol


class Quantity(Protocol):
    @property
    def magnitude(self) -> float: ...

    def to(self, unit: str) -> Quantity: ...


def _in_unit(value: Quantity, unit: str) -> float:
    return float(value.to(unit).magnitude)


def build(parameters: dict[str, Quantity], args: dict[str, object]) -> str:
    length = _in_unit(parameters["length"], "m")
    mass = _in_unit(parameters["mass"], "kg")
    return f'''<mujoco model="project_pendulum">
  <compiler angle="radian"/>
  <option timestep="0.002" gravity="0 0 -9.81"/>
  <worldbody>
    <body name="pendulum" pos="0 0 0">
      <joint name="swing" type="hinge" axis="0 1 0"/>
      <geom name="bob" type="sphere" size="0.05" pos="0 0 {-length}" mass="{mass}"/>
    </body>
  </worldbody>
</mujoco>
'''
