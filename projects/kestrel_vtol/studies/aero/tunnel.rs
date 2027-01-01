//! Standalone driver for the repository's unchanged native D3Q19 kernel.
#[allow(dead_code)]
#[path = "../../../../backend/rust/crates/engbench-lbm/src/fluid.rs"]
mod fluid;
use fluid::{Edge, Tunnel, TunnelConfig};
use std::io::{BufWriter, Write};

fn main() {
    let args: Vec<_> = std::env::args().collect();
    let [nx, ny, nz, steps] = std::array::from_fn(|i| args[i + 1].parse::<usize>().unwrap());
    let speed: f32 = args[5].parse().unwrap();
    let thick: f32 = args[6].parse().unwrap();
    let config = TunnelConfig {
        dimensions: [nx, ny, nz],
        speed,
        thick,
        eddy: 0.12,
        sides: Edge::Open,
        floor: Edge::Open,
    };
    let mask: Vec<_> = std::fs::read("solid.bin")
        .unwrap()
        .iter()
        .map(|b| *b != 0)
        .collect();
    assert_eq!(mask.len(), nx * ny * nz);
    let mut tunnel = Tunnel::new(config, &mask);
    let mut skin = tunnel.skin();
    for p in &mut skin {
        p.3 = 0.;
    }
    let mut samples = 0;
    let mut log = BufWriter::new(std::fs::File::create("force.csv").unwrap());
    for step in 1..=steps {
        tunnel.step();
        let f = tunnel.force;
        assert!(f.x.is_finite() && f.y.is_finite() && f.z.is_finite());
        writeln!(log, "{},{},{}", f.x, f.y, f.z).unwrap();
        if step > steps * 3 / 4 && step % 5 == 0 {
            for (x, y, z, p) in &mut skin {
                *p += tunnel.push(*x, *y, *z);
            }
            samples += 1;
        }
    }
    let mut out = BufWriter::new(std::fs::File::create("skin.csv").unwrap());
    skin.sort_by_key(|p| (p.2, p.1, p.0));
    for (x, y, z, p) in skin {
        writeln!(out, "{},{},{},{}", x, y, z, p / samples as f64).unwrap();
    }
    let mut flow = BufWriter::new(std::fs::File::create("wind.bin").unwrap());
    for z in 0..nz {
        for y in 0..ny {
            for x in 0..nx {
                let v = tunnel.wind(x, y, z);
                for u in [v.x, v.y, v.z] {
                    flow.write_all(&(u as f32).to_le_bytes()).unwrap();
                }
            }
        }
    }
}
