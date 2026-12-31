"""Tier A pluggable automated instrument and fabrication queue drivers.

Drivers are brand-agnostic: equipment capabilities, protocol dialects, endpoints,
and safety limits come from workshop.yaml. Physical actuation fails closed unless
explicit safety limits pass AND human approval is provided.
"""

from __future__ import annotations

import json
import socket
import subprocess
from collections.abc import Callable
from pathlib import Path
from typing import Any, Protocol

from ..models import Artifact, Quantity
from ..spine import sha256_file
from ..units import as_quantity
from ..workshop import FabricationCapability, HardwareTier, InstrumentCapability
from .base import (
    HardwareDriverRegistry,
    HardwareDriverResult,
    HardwareError,
    HardwareExecutionContext,
    HardwareSafetyError,
    enforce_actuation_guard,
)


def _artifact(
    path: Path, project_dir: Path, role: str, media_type: str = "application/json"
) -> Artifact:
    return Artifact(
        path=path.resolve().relative_to(project_dir.resolve()).as_posix(),
        sha256=sha256_file(path),
        media_type=media_type,
        role=role,
    )


class LineTransport(Protocol):
    def query(self, endpoint: str, command: str, timeout_s: float = 5.0) -> str:
        """Send one ASCII command/query to an instrument endpoint and return the response."""


class TcpScpiTransport:
    """Minimal IEEE 488.2 / SCPI over raw TCP socket (e.g. port 5555)."""

    def query(self, endpoint: str, command: str, timeout_s: float = 5.0) -> str:
        if not endpoint.startswith("tcp://"):
            raise HardwareError(
                f"TcpScpiTransport requires tcp://host:port endpoint, got {endpoint!r}"
            )
        host_port = endpoint[len("tcp://") :]
        host, _, port_text = host_port.rpartition(":")
        if not host or not port_text:
            raise HardwareError(
                f"Invalid TCP endpoint {endpoint!r}; expected tcp://host:port"
            )
        try:
            port = int(port_text)
        except ValueError as exc:
            raise HardwareError(
                f"Invalid TCP port in endpoint {endpoint!r}: {port_text!r}"
            ) from exc
        if not (1 <= port <= 65535):
            raise HardwareError(
                f"TCP port out of range (1-65535) in endpoint {endpoint!r}: {port}"
            )
        try:
            encoded = (command.strip() + "\n").encode("ascii")
        except UnicodeEncodeError as exc:
            raise HardwareError(
                f"SCPI command {command!r} for endpoint {endpoint!r} contains non-ASCII characters: {exc}"
            ) from exc
        try:
            with socket.create_connection((host, port), timeout=timeout_s) as sock:
                sock.settimeout(timeout_s)
                sock.sendall(encoded)
                if "?" not in command:
                    return "OK"
                chunks: list[bytes] = []
                while True:
                    data = sock.recv(4096)
                    if not data:
                        break
                    chunks.append(data)
                    if b"\n" in data:
                        break
                return b"".join(chunks).decode("utf-8", errors="replace").strip()
        except (TimeoutError, OSError) as exc:
            raise HardwareError(
                f"SCPI query {command!r} to {endpoint!r} failed "
                f"(timeout={timeout_s:g}s): {exc}"
            ) from exc


SubprocessExecutor = Callable[[list[str], Path, float], tuple[int, str, str]]


def _default_subprocess(
    command: list[str], cwd: Path, timeout_s: float
) -> tuple[int, str, str]:
    binary = command[0] if command else "<empty>"
    try:
        completed = subprocess.run(
            command,
            cwd=cwd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout_s,
            check=False,
        )
    except FileNotFoundError as exc:
        raise HardwareError(
            f"Hardware CLI binary {binary!r} was not found on PATH."
        ) from exc
    except subprocess.TimeoutExpired as exc:
        raise HardwareError(
            f"Hardware CLI command {binary!r} timed out after {timeout_s:g}s."
        ) from exc
    except OSError as exc:
        raise HardwareError(f"Failed to launch hardware CLI {binary!r}: {exc}") from exc
    return completed.returncode, completed.stdout, completed.stderr


class ScpiInstrumentDriver:
    """Tier A SCPI instrument driver (oscilloscopes, bench meters) for read-back and protocol decode."""

    name = "scpi"
    version = "0.1.0"
    tier = HardwareTier.TIER_A
    supported_kinds: tuple[str, ...] = ("oscilloscope", "multimeter", "other")
    _READ_ONLY_OPERATIONS = frozenset(
        {"identify", "measure_channel", "capture_waveform", "decode_protocol"}
    )

    def __init__(self, transport: LineTransport | None = None) -> None:
        self._transport = transport or TcpScpiTransport()

    def is_actuating(
        self, operation: str, equipment: InstrumentCapability | FabricationCapability
    ) -> bool:
        return operation not in self._READ_ONLY_OPERATIONS

    def execute(self, context: HardwareExecutionContext) -> HardwareDriverResult:
        equipment = context.equipment
        if not isinstance(equipment, InstrumentCapability):
            raise HardwareError("scpi driver requires an InstrumentCapability")
        control = equipment.control
        if control is None or not control.endpoint:
            raise HardwareError(
                f"Instrument {equipment.id!r} requires control.endpoint for SCPI"
            )
        actuates = self.is_actuating(context.operation, equipment)
        enforce_actuation_guard(
            control,
            actuates,
            context.parameters,
            context.approval,
            equipment_id=equipment.id,
        )

        operation = context.operation
        params = context.parameters
        commands: list[str] = []
        metrics: dict[str, Quantity] = {}

        if operation == "identify":
            commands.append("*IDN?")
        elif operation == "measure_channel":
            channel = int(params.get("channel", 1))
            if equipment.channels is not None and not (
                1 <= channel <= equipment.channels
            ):
                raise HardwareError(
                    f"Channel {channel} outside instrument channel count {equipment.channels}"
                )
            measurement = str(params.get("measurement", "VPP")).upper()
            commands.append(f":MEAS:ITEM? {measurement},CHAN{channel}")
        elif operation == "capture_waveform":
            channel = int(params.get("channel", 1))
            if equipment.channels is not None and not (
                1 <= channel <= equipment.channels
            ):
                raise HardwareError(
                    f"Channel {channel} outside instrument channel count {equipment.channels}"
                )
            commands.extend([f":WAV:SOUR CHAN{channel}", ":WAV:DATA?"])
        elif operation == "decode_protocol":
            protocol = str(params.get("protocol", "")).upper()
            supported = {p.upper() for p in equipment.protocol_decode}
            if not protocol or (supported and protocol not in supported):
                raise HardwareError(
                    f"Protocol {protocol!r} not supported by instrument {equipment.id!r} ({', '.join(sorted(supported))})"
                )
            commands.append(f":DEC:DATA? {protocol}")
        else:
            raise HardwareError(
                f"Unsupported SCPI operation {operation!r}; valid operations: "
                "identify, measure_channel, capture_waveform, decode_protocol."
            )

        responses = {
            cmd: self._transport.query(control.endpoint, cmd) for cmd in commands
        }
        if operation == "measure_channel":
            raw_val = responses[commands[-1]]
            unit = str(params.get("unit", "V"))
            try:
                metrics[
                    f"scope.ch{int(params.get('channel', 1))}.{str(params.get('measurement', 'VPP')).lower()}"
                ] = Quantity(value=float(raw_val), unit=unit)
            except ValueError as exc:
                raise HardwareError(
                    f"Non-numeric SCPI measurement response: {raw_val!r}"
                ) from exc

        report_path = context.run_dir / f"scpi-{equipment.id}.json"
        report_path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "driver": self.name,
            "instrument_id": equipment.id,
            "endpoint": control.endpoint,
            "operation": operation,
            "commands": commands,
            "responses": responses,
        }
        report_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
        return HardwareDriverResult(
            actuates_hardware=actuates,
            metrics=metrics,
            artifacts=[_artifact(report_path, context.project_dir, "hardware-capture")],
            command=["scpi", control.endpoint, *commands],
            raw_response=payload,
            metadata={
                "instrument_id": equipment.id,
                "operation": operation,
                "tier": self.tier.value,
            },
        )


class ProgrammablePsuDriver:
    """Tier A Serial/Modbus programmable current-limiting PSU driver with strict actuation gating."""

    name = "serial_psu"
    version = "0.1.0"
    tier = HardwareTier.TIER_A
    supported_kinds: tuple[str, ...] = ("psu",)
    _ACTUATING_OPERATIONS = frozenset({"configure_output", "enable_output"})

    def __init__(self, transport: LineTransport | None = None) -> None:
        self._transport = transport

    def is_actuating(
        self, operation: str, equipment: InstrumentCapability | FabricationCapability
    ) -> bool:
        return operation in self._ACTUATING_OPERATIONS

    def execute(self, context: HardwareExecutionContext) -> HardwareDriverResult:
        equipment = context.equipment
        if not isinstance(equipment, InstrumentCapability):
            raise HardwareError("serial_psu driver requires an InstrumentCapability")
        control = equipment.control
        if control is None or not control.endpoint:
            raise HardwareError(f"PSU {equipment.id!r} requires control.endpoint")

        operation = context.operation
        params = context.parameters
        actuates = self.is_actuating(operation, equipment)

        # Validate hardware envelope ranges before safety-limit and approval gates.
        if "voltage" in params and equipment.voltage_range is not None:
            v = float(as_quantity(params["voltage"]).to("V").magnitude)
            vmin = float(as_quantity(equipment.voltage_range.min).to("V").magnitude)
            vmax = float(as_quantity(equipment.voltage_range.max).to("V").magnitude)
            if not (vmin - 1e-9 <= v <= vmax + 1e-9):
                raise HardwareSafetyError(
                    f"Requested voltage {v:g} V outside PSU range [{vmin:g}, {vmax:g}] V"
                )
        if "current" in params and equipment.current_range is not None:
            a = float(as_quantity(params["current"]).to("A").magnitude)
            amin = float(as_quantity(equipment.current_range.min).to("A").magnitude)
            amax = float(as_quantity(equipment.current_range.max).to("A").magnitude)
            if not (amin - 1e-9 <= a <= amax + 1e-9):
                raise HardwareSafetyError(
                    f"Requested current {a:g} A outside PSU range [{amin:g}, {amax:g}] A"
                )

        enforce_actuation_guard(
            control, actuates, params, context.approval, equipment_id=equipment.id
        )

        if self._transport is None:
            raise HardwareError(
                f"No serial/Modbus transport attached for endpoint {control.endpoint!r}; configure a hardware transport before live PSU control"
            )

        dialect = control.metadata.get("commands", {})
        commands: list[str] = []
        if operation == "read_status":
            commands.append(str(dialect.get("status", "STATUS?")))
            commands.append(str(dialect.get("measure_voltage", "VOUT1?")))
            commands.append(str(dialect.get("measure_current", "IOUT1?")))
        elif operation == "disable_output":
            commands.append(str(dialect.get("output_off", "OUT0")))
        elif operation in {"configure_output", "enable_output"}:
            if "voltage" not in params or "current" not in params:
                raise HardwareSafetyError(
                    "PSU actuation requires explicit voltage and current limit setpoints"
                )
            v = float(as_quantity(params["voltage"]).to("V").magnitude)
            a = float(as_quantity(params["current"]).to("A").magnitude)
            commands.append(
                str(dialect.get("set_voltage", "VSET1:{v:.3f}")).format(v=v)
            )
            commands.append(
                str(dialect.get("set_current", "ISET1:{a:.3f}")).format(a=a)
            )
            if operation == "enable_output":
                commands.append(str(dialect.get("output_on", "OUT1")))
        else:
            raise HardwareError(
                f"Unsupported PSU operation {operation!r}; valid operations: "
                "read_status, disable_output, configure_output, enable_output."
            )

        responses = {
            cmd: self._transport.query(control.endpoint, cmd) for cmd in commands
        }
        metrics: dict[str, Quantity] = {}
        if operation == "read_status":
            try:
                metrics["psu.voltage"] = Quantity(
                    value=float(responses[commands[1]]), unit="V"
                )
                metrics["psu.current"] = Quantity(
                    value=float(responses[commands[2]]), unit="A"
                )
            except (ValueError, KeyError) as exc:
                raise HardwareError(
                    f"Malformed PSU readback from {equipment.id!r} "
                    f"(raw responses: {responses!r}): {exc}"
                ) from exc
        elif operation in {"configure_output", "enable_output"}:
            metrics["psu.setpoint.voltage"] = Quantity(
                value=float(as_quantity(params["voltage"]).to("V").magnitude), unit="V"
            )
            metrics["psu.setpoint.current"] = Quantity(
                value=float(as_quantity(params["current"]).to("A").magnitude), unit="A"
            )

        report_path = context.run_dir / f"psu-{equipment.id}.json"
        report_path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "driver": self.name,
            "instrument_id": equipment.id,
            "endpoint": control.endpoint,
            "operation": operation,
            "actuates_hardware": actuates,
            "commands": commands,
            "responses": responses,
            "approved_by": context.approval.approver if context.approval else None,
        }
        report_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
        return HardwareDriverResult(
            actuates_hardware=actuates,
            metrics=metrics,
            artifacts=[_artifact(report_path, context.project_dir, "hardware-report")],
            command=["serial_psu", control.endpoint, *commands],
            raw_response=payload,
            metadata={
                "instrument_id": equipment.id,
                "operation": operation,
                "tier": self.tier.value,
            },
        )


class SigrokLogicAnalyzerDriver:
    """Tier A passive logic analyzer driver wrapping sigrok-cli in an isolated subprocess."""

    name = "sigrok_cli"
    version = "0.1.0"
    tier = HardwareTier.TIER_A
    supported_kinds: tuple[str, ...] = ("logic_analyzer",)

    def __init__(self, runner: SubprocessExecutor | None = None) -> None:
        self._runner = runner or _default_subprocess

    def is_actuating(
        self, operation: str, equipment: InstrumentCapability | FabricationCapability
    ) -> bool:
        return False

    def execute(self, context: HardwareExecutionContext) -> HardwareDriverResult:
        equipment = context.equipment
        if not isinstance(equipment, InstrumentCapability):
            raise HardwareError("sigrok_cli driver requires an InstrumentCapability")
        control = equipment.control
        if control is None:
            raise HardwareError(
                f"Logic analyzer {equipment.id!r} requires control configuration"
            )
        if context.operation not in {"capture", "decode"}:
            raise HardwareError(
                f"Unsupported logic analyzer operation {context.operation!r}; "
                "valid operations: capture, decode."
            )

        params = context.parameters
        channels = params.get("channels", ["D0"])
        if (
            not isinstance(channels, list)
            or not channels
            or any(not isinstance(c, str) or not c.strip() for c in channels)
        ):
            raise HardwareError(
                "sigrok_cli 'channels' must be a non-empty list of channel names "
                f"(e.g. ['D0', 'D1']), got {channels!r}."
            )
        if equipment.channels is not None and len(channels) > equipment.channels:
            raise HardwareError(
                f"Requested {len(channels)} channels exceeds instrument limit {equipment.channels}"
            )
        sample_rate_hz = float(
            as_quantity(params.get("sample_rate", {"value": 1, "unit": "MHz"}))
            .to("Hz")
            .magnitude
        )
        if equipment.sample_rate is not None:
            max_hz = float(as_quantity(equipment.sample_rate).to("Hz").magnitude)
            if sample_rate_hz > max_hz + 1e-9:
                raise HardwareError(
                    f"Requested sample rate {sample_rate_hz:g} Hz exceeds limit {max_hz:g} Hz"
                )

        samples = int(params.get("samples", 1024))
        driver_spec = str(control.metadata.get("sigrok_driver", "fx2lafw"))
        capture_path = context.run_dir / f"logic-{equipment.id}.sr"
        report_path = context.run_dir / f"logic-{equipment.id}.json"
        capture_path.parent.mkdir(parents=True, exist_ok=True)

        command = [
            "sigrok-cli",
            "--driver",
            driver_spec,
            "--config",
            f"samplerate={int(sample_rate_hz)}",
            "--channels",
            ",".join(str(c) for c in channels),
            "--samples",
            str(samples),
            "-o",
            str(capture_path),
        ]
        protocol = params.get("protocol")
        if context.operation == "decode":
            if not protocol:
                raise HardwareError("decode operation requires a protocol parameter")
            supported = {p.upper() for p in equipment.protocol_decode}
            if supported and str(protocol).upper() not in supported:
                raise HardwareError(
                    f"Protocol {protocol!r} not in instrument protocol_decode; "
                    f"supported protocols: {', '.join(sorted(supported))}."
                )
            command.extend(["-P", str(protocol).lower()])

        code, stdout, stderr = self._runner(
            command, context.project_dir, float(params.get("timeout_seconds", 30.0))
        )
        if code != 0:
            raise HardwareError(
                stderr.strip() or stdout.strip() or f"sigrok-cli exited with {code}"
            )

        payload = {
            "driver": self.name,
            "instrument_id": equipment.id,
            "operation": context.operation,
            "channels": list(channels),
            "sample_rate_hz": sample_rate_hz,
            "samples": samples,
            "protocol": protocol,
            "stdout": stdout,
        }
        report_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
        artifacts = [_artifact(report_path, context.project_dir, "hardware-capture")]
        if capture_path.is_file():
            artifacts.append(
                _artifact(
                    capture_path,
                    context.project_dir,
                    "logic-capture",
                    "application/octet-stream",
                )
            )
        return HardwareDriverResult(
            actuates_hardware=False,
            metrics={
                "logic.channels": Quantity(value=float(len(channels)), unit="count"),
                "logic.samples": Quantity(value=float(samples), unit="count"),
                "logic.sample_rate": Quantity(value=sample_rate_hz, unit="Hz"),
            },
            artifacts=artifacts,
            command=command,
            raw_response=payload,
            metadata={
                "instrument_id": equipment.id,
                "operation": context.operation,
                "tier": self.tier.value,
            },
        )


class FabricationQueueDriver:
    """Tier A slicer CLI preparation and approval-gated fabrication queue submission."""

    name = "fabrication_queue"
    version = "0.1.0"
    tier = HardwareTier.TIER_A
    supported_kinds: tuple[str, ...] = ("fdm", "sla", "cnc_mill", "laser_cut", "other")
    _ACTUATING_OPERATIONS = frozenset({"start_print", "submit_job"})

    def __init__(self, runner: SubprocessExecutor | None = None) -> None:
        self._runner = runner or _default_subprocess

    def is_actuating(
        self, operation: str, equipment: InstrumentCapability | FabricationCapability
    ) -> bool:
        return operation in self._ACTUATING_OPERATIONS

    def execute(self, context: HardwareExecutionContext) -> HardwareDriverResult:
        equipment = context.equipment
        if not isinstance(equipment, FabricationCapability):
            raise HardwareError(
                "fabrication_queue driver requires a FabricationCapability"
            )
        control = equipment.control
        if control is None:
            raise HardwareError(
                f"Fabrication machine {equipment.id!r} requires control configuration"
            )

        operation = context.operation
        params = context.parameters
        actuates = self.is_actuating(operation, equipment)
        enforce_actuation_guard(
            control, actuates, params, context.approval, equipment_id=equipment.id
        )

        report_path = context.run_dir / f"fab-{equipment.id}-{operation}.json"
        report_path.parent.mkdir(parents=True, exist_ok=True)

        if operation == "slice":
            input_path = params.get("input_artifact")
            if not input_path:
                raise HardwareError(
                    "slice operation requires input_artifact (project-relative path)"
                )
            resolved_input = (context.project_dir / str(input_path)).resolve()
            try:
                resolved_input.relative_to(context.project_dir.resolve())
            except ValueError as exc:
                raise HardwareError(
                    "input_artifact must stay inside the project workspace"
                ) from exc
            if not resolved_input.is_file():
                raise HardwareError(f"Input artifact missing: {input_path}")
            output_path = context.run_dir / f"{Path(input_path).stem}.gcode"
            template = control.command_template or [
                "slicer-cli",
                "--input",
                "{input}",
                "--output",
                "{output}",
            ]
            try:
                command = [
                    token.format(input=str(resolved_input), output=str(output_path))
                    for token in template
                ]
            except (KeyError, ValueError) as exc:
                raise HardwareError(
                    f"Invalid slicer command_template for machine {equipment.id!r} "
                    f"(available placeholders: {{input}}, {{output}}): {exc}"
                ) from exc
            code, stdout, stderr = self._runner(
                command,
                context.project_dir,
                float(params.get("timeout_seconds", 120.0)),
            )
            if code != 0:
                raise HardwareError(
                    stderr.strip() or stdout.strip() or f"Slicer exited with {code}"
                )
            payload: dict[str, Any] = {
                "driver": self.name,
                "machine_id": equipment.id,
                "operation": operation,
                "input_artifact": str(input_path),
                "output_gcode": output_path.resolve()
                .relative_to(context.project_dir.resolve())
                .as_posix(),
                "stdout": stdout,
            }
            report_path.write_text(
                json.dumps(payload, indent=2) + "\n", encoding="utf-8"
            )
            artifacts = [_artifact(report_path, context.project_dir, "slicer-report")]
            if output_path.is_file():
                artifacts.append(
                    _artifact(
                        output_path,
                        context.project_dir,
                        "fabrication-gcode",
                        "text/plain",
                    )
                )
            return HardwareDriverResult(
                actuates_hardware=False,
                artifacts=artifacts,
                inputs=[
                    _artifact(
                        resolved_input,
                        context.project_dir,
                        "fabrication-input",
                        "application/octet-stream",
                    )
                ],
                command=command,
                raw_response=payload,
                metadata={
                    "machine_id": equipment.id,
                    "operation": operation,
                    "tier": self.tier.value,
                },
            )

        if operation in self._ACTUATING_OPERATIONS:
            job_file = params.get("job_file")
            if not job_file:
                raise HardwareError(
                    f"{operation} requires job_file (project-relative path)"
                )
            resolved_job = (context.project_dir / str(job_file)).resolve()
            try:
                resolved_job.relative_to(context.project_dir.resolve())
            except ValueError as exc:
                raise HardwareError(
                    "job_file must stay inside the project workspace"
                ) from exc
            if not resolved_job.is_file():
                raise HardwareError(f"Job file missing: {job_file}")
            queue_template = control.metadata.get("queue_command")
            if not queue_template:
                raise HardwareError(
                    f"Machine {equipment.id!r} has no control.metadata.queue_command configured for {operation}"
                )
            try:
                command = [
                    str(token).format(
                        job=str(resolved_job), endpoint=control.endpoint or ""
                    )
                    for token in queue_template
                ]
            except (KeyError, ValueError) as exc:
                raise HardwareError(
                    f"Invalid queue_command template for machine {equipment.id!r} "
                    f"(available placeholders: {{job}}, {{endpoint}}): {exc}"
                ) from exc
            code, stdout, stderr = self._runner(
                command, context.project_dir, float(params.get("timeout_seconds", 60.0))
            )
            if code != 0:
                raise HardwareError(
                    stderr.strip()
                    or stdout.strip()
                    or f"Fabrication queue exited with {code}"
                )
            payload = {
                "driver": self.name,
                "machine_id": equipment.id,
                "operation": operation,
                "endpoint": control.endpoint,
                "job_file": str(job_file),
                "approved_by": context.approval.approver if context.approval else None,
                "stdout": stdout,
            }
            report_path.write_text(
                json.dumps(payload, indent=2) + "\n", encoding="utf-8"
            )
            return HardwareDriverResult(
                actuates_hardware=True,
                artifacts=[
                    _artifact(
                        report_path, context.project_dir, "fabrication-queue-receipt"
                    )
                ],
                inputs=[
                    _artifact(
                        resolved_job,
                        context.project_dir,
                        "fabrication-job",
                        "application/octet-stream",
                    )
                ],
                command=command,
                raw_response=payload,
                metadata={
                    "machine_id": equipment.id,
                    "operation": operation,
                    "tier": self.tier.value,
                },
            )

        raise HardwareError(
            f"Unsupported fabrication_queue operation {operation!r}; "
            "valid operations: slice, start_print, submit_job."
        )


def default_hardware_registry() -> HardwareDriverRegistry:
    registry = HardwareDriverRegistry()
    registry.register(ScpiInstrumentDriver())
    registry.register(ProgrammablePsuDriver())
    registry.register(SigrokLogicAnalyzerDriver())
    registry.register(FabricationQueueDriver())
    return registry
