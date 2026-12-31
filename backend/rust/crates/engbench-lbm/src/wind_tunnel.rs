//! Owned process-JSON boundary for the Aura-Lab D3Q19 CPU wind tunnel.

use crate::fluid::{Edge, Tunnel, TunnelConfig};
use engbench_adapter::{AdapterError, Metric, RunOutput};
use engbench_numerics::V3;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;

const MAX_CELLS: usize = 1_000_000;
const MAX_STEPS: usize = 100_000;
const UPSTREAM_REVISION: &str = "ddeb716e028c37e1a7fa69faa65c77193a8774b7";

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Quantity {
    value: f64,
    unit: String,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Grid {
    nx: usize,
    ny: usize,
    nz: usize,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Parameters {
    grid: Grid,
    /// x + nx * (y + ny * z), true for solid cells.
    solid: Vec<bool>,
    cell_size: Quantity,
    time_step: Quantity,
    velocity: Quantity,
    kinematic_viscosity: Quantity,
    density: Quantity,
    reference_area: Quantity,
    #[serde(default)]
    eddy: f64,
    steps: usize,
    /// Zero-based step at which force averaging starts; defaults to zero.
    #[serde(default)]
    average_after: usize,
    #[serde(default = "open")]
    sides: String,
    #[serde(default = "open")]
    floor: String,
}

fn open() -> String {
    "open".into()
}

#[derive(Clone, Copy, Debug)]
struct Conversion {
    cell_size: f64,
    time_step: f64,
    velocity: f64,
    viscosity: f64,
    density: f64,
    area: f64,
    lattice_speed: f64,
    lattice_viscosity: f64,
    force_factor: f64,
    dynamic_pressure: f64,
}

impl Conversion {
    fn new(parameters: &Parameters) -> Result<Self, AdapterError> {
        let cell_size = quantity(
            &parameters.cell_size,
            "cell_size",
            &[("m", 1.0), ("cm", 1e-2), ("mm", 1e-3), ("um", 1e-6)],
        )?;
        let time_step = quantity(
            &parameters.time_step,
            "time_step",
            &[("s", 1.0), ("ms", 1e-3), ("us", 1e-6)],
        )?;
        let velocity = quantity(
            &parameters.velocity,
            "velocity",
            &[
                ("m/s", 1.0),
                ("cm/s", 1e-2),
                ("mm/s", 1e-3),
                ("km/h", 1.0 / 3.6),
            ],
        )?;
        let viscosity = quantity(
            &parameters.kinematic_viscosity,
            "kinematic_viscosity",
            &[
                ("m^2/s", 1.0),
                ("cm^2/s", 1e-4),
                ("mm^2/s", 1e-6),
                ("um^2/s", 1e-12),
            ],
        )?;
        let density = quantity(
            &parameters.density,
            "density",
            &[("kg/m^3", 1.0), ("g/cm^3", 1e3), ("kg/L", 1e3)],
        )?;
        let area = quantity(
            &parameters.reference_area,
            "reference_area",
            &[
                ("m^2", 1.0),
                ("cm^2", 1e-4),
                ("mm^2", 1e-6),
                ("um^2", 1e-12),
            ],
        )?;
        for (name, value) in [
            ("cell_size", cell_size),
            ("time_step", time_step),
            ("velocity", velocity),
            ("kinematic_viscosity", viscosity),
            ("density", density),
            ("reference_area", area),
        ] {
            if !value.is_finite() || value <= 0.0 {
                return Err(AdapterError::invalid_input(format!(
                    "{name} must convert to a finite, positive SI value"
                )));
            }
        }

        // LBM length = cell, time = step, density = 1. These two conversions
        // are U_lbm = U_SI dt/dx and nu_lbm = nu_SI dt/dx^2.
        let lattice_speed = velocity * time_step / cell_size;
        let lattice_viscosity = viscosity * time_step / (cell_size * cell_size);
        if !lattice_speed.is_finite() || lattice_speed <= 0.0 || lattice_speed > 0.2 {
            return Err(AdapterError::invalid_input(format!(
                "velocity/time_step/cell_size gives lattice speed {lattice_speed}; expected (0, 0.2]"
            )));
        }
        if !lattice_viscosity.is_finite() || lattice_viscosity <= 0.0 {
            return Err(AdapterError::invalid_input(
                "kinematic_viscosity converts to an invalid lattice viscosity",
            ));
        }
        let lattice_speed_f32 = lattice_speed as f32;
        let lattice_viscosity_f32 = lattice_viscosity as f32;
        if !lattice_speed_f32.is_finite()
            || lattice_speed_f32 <= 0.0
            || !lattice_viscosity_f32.is_finite()
            || lattice_viscosity_f32 <= 0.0
        {
            return Err(AdapterError::invalid_input(
                "lattice values underflow or overflow f32 solver storage",
            ));
        }

        // With rho_lbm = 1, F_SI = F_lbm rho_SI dx^4/dt^2.
        let force_factor = density * cell_size.powi(4) / time_step.powi(2);
        let dynamic_pressure = 0.5 * density * velocity * velocity;
        if !force_factor.is_finite() || !dynamic_pressure.is_finite() {
            return Err(AdapterError::invalid_input(
                "physical force conversion is not finite",
            ));
        }
        Ok(Self {
            cell_size,
            time_step,
            velocity,
            viscosity,
            density,
            area,
            lattice_speed,
            lattice_viscosity,
            force_factor,
            dynamic_pressure,
        })
    }

    fn force_to_si(self, force: V3) -> V3 {
        force * self.force_factor
    }

    fn coefficient(self, force_n: f64) -> f64 {
        force_n / (self.dynamic_pressure * self.area)
    }
}

/// Execute a candidate native case. No metric is returned for invalid or non-finite runs.
pub fn run_wind_tunnel(parameters: &Value) -> Result<RunOutput, AdapterError> {
    let parameters: Parameters = serde_json::from_value(parameters.clone())
        .map_err(|error| AdapterError::invalid_input(format!("Invalid LBM parameters: {error}")))?;
    let conversion = Conversion::new(&parameters)?;
    validate_case(&parameters)?;
    let sides = parse_sides(&parameters.sides)?;
    let floor = parse_floor(&parameters.floor)?;
    let eddy = parameters.eddy as f32;
    if !parameters.eddy.is_finite() || parameters.eddy < 0.0 || !eddy.is_finite() {
        return Err(AdapterError::invalid_input(
            "eddy must be finite, nonnegative, and representable as f32",
        ));
    }

    let config = TunnelConfig {
        dimensions: [parameters.grid.nx, parameters.grid.ny, parameters.grid.nz],
        speed: conversion.lattice_speed as f32,
        thick: conversion.lattice_viscosity as f32,
        eddy,
        sides,
        floor,
    };
    let mut tunnel = Tunnel::new(config, &parameters.solid);
    let mut total = V3::ZERO;
    let mut samples = 0usize;
    for step in 0..parameters.steps {
        tunnel.step();
        let force = tunnel.force;
        if ![force.x, force.y, force.z].into_iter().all(f64::is_finite) {
            return Err(AdapterError::new(
                "numerical_failure",
                format!("Non-finite lattice force at step {step}; no output was written"),
            ));
        }
        if step >= parameters.average_after {
            total += force;
            samples += 1;
        }
    }
    let mean_lattice_force = total * (1.0 / samples as f64);
    let force = conversion.force_to_si(mean_lattice_force);
    let coefficients = V3 {
        x: conversion.coefficient(force.x),
        y: conversion.coefficient(force.y),
        z: conversion.coefficient(force.z),
    };
    if ![
        force.x,
        force.y,
        force.z,
        coefficients.x,
        coefficients.y,
        coefficients.z,
    ]
    .into_iter()
    .all(f64::is_finite)
    {
        return Err(AdapterError::new(
            "numerical_failure",
            "Physical force or coefficient conversion was non-finite; no output was written",
        ));
    }

    let mut metrics = BTreeMap::new();
    metrics.insert("drag_force".into(), Metric::new(force.x, "N"));
    metrics.insert("side_force".into(), Metric::new(force.y, "N"));
    metrics.insert("lift_force".into(), Metric::new(force.z, "N"));
    metrics.insert("drag_coefficient".into(), Metric::new(coefficients.x, "1"));
    metrics.insert(
        "side_force_coefficient".into(),
        Metric::new(coefficients.y, "1"),
    );
    metrics.insert("lift_coefficient".into(), Metric::new(coefficients.z, "1"));

    let metadata = match json!({
        "solver": "Aura-Lab fluid.rs D3Q19 CPU",
        "scheme": "two relaxation rates with Smagorinsky eddy model",
        "native_boundary": "owned Rust values and process JSON; no C ABI",
        "upstream_revision": UPSTREAM_REVISION,
        "grid": {
            "nx": parameters.grid.nx,
            "ny": parameters.grid.ny,
            "nz": parameters.grid.nz,
            "solid_cells": parameters.solid.iter().filter(|&&solid| solid).count()
        },
        "steps": parameters.steps,
        "average_after": parameters.average_after,
        "averaged_samples": samples,
        "force_aggregation": "arithmetic mean over included zero-based steps",
        "sides": parameters.sides,
        "floor": parameters.floor,
        "unit_conversion": {
            "cell_size": quantity_metadata(&parameters.cell_size, conversion.cell_size, "m"),
            "time_step": quantity_metadata(&parameters.time_step, conversion.time_step, "s"),
            "velocity": quantity_metadata(&parameters.velocity, conversion.velocity, "m/s"),
            "kinematic_viscosity": quantity_metadata(&parameters.kinematic_viscosity, conversion.viscosity, "m^2/s"),
            "density": quantity_metadata(&parameters.density, conversion.density, "kg/m^3"),
            "reference_area": quantity_metadata(&parameters.reference_area, conversion.area, "m^2"),
            "lattice_speed": conversion.lattice_speed,
            "lattice_viscosity": conversion.lattice_viscosity,
            "force_factor_N_per_lattice_force": conversion.force_factor,
            "dynamic_pressure_Pa": conversion.dynamic_pressure
        }
    }) {
        Value::Object(metadata) => metadata,
        _ => {
            return Err(AdapterError::new(
                "internal",
                "Could not construct metadata",
            ))
        }
    };
    Ok(RunOutput {
        metrics,
        artifacts: Vec::new(),
        metadata,
    })
}

fn quantity_metadata(input: &Quantity, si_value: f64, si_unit: &str) -> Value {
    json!({ "input": input, "si_value": si_value, "si_unit": si_unit })
}

fn quantity(input: &Quantity, field: &str, units: &[(&str, f64)]) -> Result<f64, AdapterError> {
    if !input.value.is_finite() {
        return Err(AdapterError::invalid_input(format!(
            "{field} value must be finite"
        )));
    }
    let Some((_, factor)) = units.iter().find(|(unit, _)| *unit == input.unit) else {
        return Err(AdapterError::invalid_input(format!(
            "{field} has unsupported unit {:?}; expected one of {:?}",
            input.unit,
            units.iter().map(|(unit, _)| *unit).collect::<Vec<_>>()
        )));
    };
    let converted = input.value * factor;
    if !converted.is_finite() {
        return Err(AdapterError::invalid_input(format!(
            "{field} unit conversion is not finite"
        )));
    }
    Ok(converted)
}

fn validate_case(parameters: &Parameters) -> Result<(), AdapterError> {
    let grid = parameters.grid;
    if grid.nx == 0 || grid.ny == 0 || grid.nz == 0 {
        return Err(AdapterError::invalid_input(
            "grid dimensions must be positive",
        ));
    }
    if grid.nx % 4 != 0 {
        return Err(AdapterError::invalid_input(
            "grid.nx must be a multiple of four for the SIMD solver boundary",
        ));
    }
    let cells = grid
        .nx
        .checked_mul(grid.ny)
        .and_then(|value| value.checked_mul(grid.nz))
        .ok_or_else(|| AdapterError::invalid_input("grid dimensions overflow"))?;
    if cells > MAX_CELLS {
        return Err(AdapterError::invalid_input(format!(
            "grid has {cells} cells; native boundary limit is {MAX_CELLS}"
        )));
    }
    if parameters.solid.len() != cells {
        return Err(AdapterError::invalid_input(format!(
            "solid has {} entries; grid requires exactly {cells}",
            parameters.solid.len()
        )));
    }
    if parameters.steps == 0 || parameters.steps > MAX_STEPS {
        return Err(AdapterError::invalid_input(format!(
            "steps must be in 1..={MAX_STEPS}"
        )));
    }
    if parameters.average_after >= parameters.steps {
        return Err(AdapterError::invalid_input(
            "average_after must be smaller than steps",
        ));
    }
    Ok(())
}

fn parse_sides(value: &str) -> Result<Edge, AdapterError> {
    match value {
        "open" => Ok(Edge::Open),
        "wrap" => Ok(Edge::Wrap),
        _ => Err(AdapterError::invalid_input(
            "sides must be 'open' or 'wrap'",
        )),
    }
}

fn parse_floor(value: &str) -> Result<Edge, AdapterError> {
    match value {
        "open" => Ok(Edge::Open),
        "wrap" => Ok(Edge::Wrap),
        "road" => Ok(Edge::Road),
        _ => Err(AdapterError::invalid_input(
            "floor must be 'open', 'wrap', or 'road'",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid_parameters() -> Value {
        json!({
            "grid": { "nx": 8, "ny": 4, "nz": 4 },
            "solid": vec![false; 128],
            "cell_size": { "value": 10.0, "unit": "mm" },
            "time_step": { "value": 0.1, "unit": "ms" },
            "velocity": { "value": 100.0, "unit": "cm/s" },
            "kinematic_viscosity": { "value": 0.15, "unit": "cm^2/s" },
            "density": { "value": 1.2, "unit": "kg/m^3" },
            "reference_area": { "value": 1600.0, "unit": "mm^2" },
            "eddy": 0.12,
            "steps": 2,
            "sides": "open",
            "floor": "open"
        })
    }

    fn close(got: f64, want: f64) {
        assert!(
            (got - want).abs() <= 1e-12 * want.abs().max(1.0),
            "{got} != {want}"
        );
    }

    #[test]
    fn converts_units_and_force_with_known_answer() {
        let parameters: Parameters = serde_json::from_value(valid_parameters()).unwrap();
        let conversion = Conversion::new(&parameters).unwrap();
        close(conversion.cell_size, 0.01);
        close(conversion.time_step, 0.0001);
        close(conversion.velocity, 1.0);
        close(conversion.viscosity, 1.5e-5);
        close(conversion.area, 0.0016);
        close(conversion.lattice_speed, 0.01);
        close(conversion.lattice_viscosity, 1.5e-5);
        close(conversion.force_factor, 1.2);

        let force = conversion.force_to_si(V3 {
            x: 0.001,
            y: 0.0,
            z: 0.0,
        });
        close(force.x, 0.0012);
        close(conversion.coefficient(force.x), 1.25);
    }

    #[test]
    fn rejects_wrong_solid_length_without_metrics() {
        let mut input = valid_parameters();
        input["solid"] = json!(vec![false; 127]);
        let error = run_wind_tunnel(&input).unwrap_err();
        assert_eq!(error.code, "invalid_input");
        assert!(error.message.contains("exactly 128"));
    }

    #[test]
    fn rejects_unstable_lattice_speed() {
        let mut input = valid_parameters();
        input["velocity"] = json!({ "value": 1000.0, "unit": "m/s" });
        let error = run_wind_tunnel(&input).unwrap_err();
        assert_eq!(error.code, "invalid_input");
        assert!(error.message.contains("lattice speed"));
    }

    #[test]
    fn empty_tunnel_run_has_real_zero_metrics() {
        let output = run_wind_tunnel(&valid_parameters()).unwrap();
        assert_eq!(output.metrics.len(), 6);
        assert!(output.metrics.values().all(|metric| metric.value == 0.0));
        assert_eq!(output.metadata["averaged_samples"], json!(2));
        assert!(output.artifacts.is_empty());
    }
}
