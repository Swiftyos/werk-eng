//! Private bridge to the shared D3Q19 core. Files live in one case directory.
extern crate self as engbench_lbm;
#[allow(dead_code)]
#[path = "../rust/crates/engbench-gpu/src/chip.rs"]
mod chip;
#[path = "../rust/crates/engbench-lbm/src/fluid.rs"]
pub mod fluid;
use chip::{Chip, Job::*, Talk};
use fluid::Edge;
use std::{
    ffi::CString,
    fs,
    io::{BufWriter, Write},
};

#[repr(C)]
struct Grid {
    source: *const i8,
    sizes: [usize; 8],
    groups: [[usize; 3]; 7],
    links: *const u32,
    spots: *const u32,
    start: [f32; 4],
}
extern "C" {
    fn execute(
        grid: &Grid,
        steps: usize,
        capacity: usize,
        log: *mut [f32; 6],
        seen: *mut [f32; 4],
    ) -> bool;
}
fn main() {
    let args: Vec<_> = std::env::args().collect();
    let [x, y, z, steps] = std::array::from_fn(|i| args[i + 1].parse::<usize>().unwrap());
    let mask: Vec<_> = fs::read("solid.bin")
        .unwrap()
        .iter()
        .map(|b| *b != 0)
        .collect();
    assert!(mask.len() == x * y * z && x % 4 == 0 && steps <= 1_000_000);
    let mut c = Chip::new(
        x,
        y,
        z,
        &mask,
        args[5].parse().unwrap(),
        args[6].parse().unwrap(),
        0.12,
        Edge::Open,
        Edge::Open,
    );
    assert!(19 * c.n < u32::MAX as usize);
    let coord = |k: usize| [k % c.sx - 1, k % c.sxy / c.sx - 1, k / c.sxy - 1];
    if steps == 0 {
        let mut out = BufWriter::new(fs::File::create("links.bin").unwrap());
        for l in c.links.chunks_exact(8).take(c.linked) {
            for n in coord(l[0] as usize).into_iter().chain(coord(l[1] as usize)) {
                out.write_all(&(n as u32).to_le_bytes()).unwrap();
            }
        }
        return;
    }
    let cuts = fs::read("cuts.bin").unwrap();
    assert_eq!(cuts.len(), 16 * c.linked);
    for (l, cut) in c.links.chunks_exact_mut(8).zip(cuts.chunks_exact(16)) {
        for (word, b) in l[4..].iter_mut().zip(cut.chunks_exact(4)) {
            *word = u32::from_le_bytes(b.try_into().unwrap());
            assert!(f32::from_bits(*word).is_finite());
        }
        let q = f32::from_bits(l[7]);
        assert!(q > 0. && q <= 1.);
        if q < 0.5 {
            let [i, j, k] = coord((2 * l[0] - l[1]) as usize);
            assert!(i < x && j < y && k < z && !mask[i + x * (j + y * k)]);
        }
    }
    let src = CString::new(c.text(Talk::Metal) + include_str!("wall.metal")).unwrap();
    let mut sizes = [0; 8];
    sizes[..7].copy_from_slice(&c.bytes());
    sizes[4] *= 2;
    sizes[5] += chip::LOG * 16;
    let grid = Grid {
        source: src.as_ptr(),
        sizes,
        groups: [
            c.groups(Fill),
            c.groups(Bounce),
            c.groups(Feel),
            c.groups(Blow),
            c.groups(Collide),
            c.clear_all(),
            c.groups(Look),
        ],
        links: c.links.as_ptr(),
        spots: c.spots.as_ptr(),
        start: c.start,
    };
    let mut log = vec![[0.; 6]; steps];
    let mut seen = vec![[0.; 4]; mask.len()];
    // Synchronous call; c, src and output buffers live until readback completes.
    assert!(unsafe { execute(&grid, steps, chip::LOG, log.as_mut_ptr(), seen.as_mut_ptr()) });
    let mut out = BufWriter::new(fs::File::create("output.bin").unwrap());
    for n in log.into_iter().flatten().chain(seen.into_iter().flatten()) {
        out.write_all(&n.to_le_bytes()).unwrap();
    }
}
