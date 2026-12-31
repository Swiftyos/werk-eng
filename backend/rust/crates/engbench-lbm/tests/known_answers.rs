use engbench_lbm::fluid::{still, Edge, Tunnel, TunnelConfig, HOP, W};

#[test]
fn d3q19_equilibrium_perturbation_has_unit_mass_and_requested_momentum() {
    // Known answer for the incompressible D3Q19 equilibrium (He and Luo 1997).
    let speed = 0.08;
    let equilibrium = still(speed);
    // fluid.rs stores deviations from the unit-density rest equilibrium.
    let density_deviation: f64 = equilibrium.iter().map(|&value| value as f64).sum();
    let rest_mass: f64 = W.iter().map(|&value| value as f64).sum();
    let mass = rest_mass + density_deviation;
    let momentum = (0..3)
        .map(|axis| {
            HOP.iter()
                .zip(equilibrium)
                .map(|(hop, value)| hop[axis] as f64 * value as f64)
                .sum::<f64>()
        })
        .collect::<Vec<_>>();
    assert!(
        density_deviation.abs() < 2e-6,
        "density deviation = {density_deviation}"
    );
    assert!((mass - 1.0).abs() < 2e-6, "mass = {mass}");
    assert!(
        (momentum[0] - speed as f64).abs() < 2e-6,
        "momentum = {momentum:?}"
    );
    assert!(momentum[1].abs() < 2e-6 && momentum[2].abs() < 2e-6);
}

#[test]
fn empty_open_tunnel_preserves_uniform_flow_and_has_zero_drag() {
    // An empty periodic-free tunnel initialized at equilibrium must remain at
    // that same uniform state; there is no surface on which drag can act.
    let dimensions = [8, 4, 4];
    let solid = vec![false; dimensions[0] * dimensions[1] * dimensions[2]];
    let speed = 0.05;
    let config = TunnelConfig {
        dimensions,
        speed,
        thick: 0.01,
        eddy: 0.0,
        sides: Edge::Open,
        floor: Edge::Open,
    };
    let mut tunnel = Tunnel::new(config, &solid);
    for _ in 0..4 {
        tunnel.step();
    }
    let wind = tunnel.wind(4, 2, 2);
    assert!((wind.x - speed as f64).abs() < 2e-5, "wind = {wind:?}");
    assert!(
        wind.y.abs() < 2e-5 && wind.z.abs() < 2e-5,
        "wind = {wind:?}"
    );
    assert_eq!(tunnel.force.x, 0.0);
    assert_eq!(tunnel.force.y, 0.0);
    assert_eq!(tunnel.force.z, 0.0);
}
