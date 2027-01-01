use engbench_aero::aero::{Lattice, Patch};
use engbench_numerics::math::{v3, V3};

#[allow(dead_code)]
mod sampled;

fn main() {
    let half: f64 = std::env::args().nth(1).unwrap().parse().unwrap();
    for (ns, nc) in [(10, 3), (20, 6), (30, 9)] {
        // Kestrel x,y,z -> lattice y,-x,z (CAD aft is solver -X).
        let wings = [-1., 1.].map(|side| Patch {
            lead: [V3::ZERO, v3(-0.053, side * half, 0.010)],
            chord: [0.330, 0.217],
            twist: [0.; 2],
            ns,
            nc,
            flap: 0.,
            channel: -1,
            mirror: 1.,
            tip: true,
        });
        let lattice = Lattice::new(&wings, 2).unwrap();
        let sampled = sampled::Lattice::new(&wings, 2).unwrap();
        for deg in -4..=6 {
            let alpha = (deg as f64).to_radians();
            let air = lattice.fly(alpha, 0., V3::ZERO, &[], V3::ZERO);
            let lift = air.f.z * alpha.cos() + air.f.x * alpha.sin();
            print!("{ns},{nc},{deg},{},{lift},{}", lattice.area, air.drag);
            let samples = sampled.fly(alpha, 0., V3::ZERO, &[], V3::ZERO);
            for f in samples.panels {
                print!(",{}", f.z * alpha.cos() + f.x * alpha.sin());
            }
            println!();
        }
    }
}
