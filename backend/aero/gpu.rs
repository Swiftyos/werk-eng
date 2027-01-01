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
    groups: [[usize; 3]; 12],
    halo: *const u32,
    shell: *const u32,
    kicks: *const u8,
    counts: [usize; 3],
    links: *const u32,
    spots: *const u32,
    start: [f32; 4],
}
extern "C" {
    fn execute(
        grid: *const Grid,
        levels: usize,
        steps: usize,
        capacity: usize,
        log: *mut [f32; 6],
        seen: *mut [f32; 4],
        hover: bool,
    ) -> bool;
}
fn main() {
    let args: Vec<_> = std::env::args().collect();
    let [x, y, z, steps] = std::array::from_fn(|i| args[i + 1].parse::<usize>().unwrap());
    let mut mask: Vec<_> = fs::read("solid.bin")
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
    let speed: f32 = args[5].parse().unwrap();
    let nu: f32 = args[6].parse().unwrap();
    assert!((args.len() - 7) % 6 == 0 && args.len() <= 25);
    let mut chips = vec![c];
    let mut offsets = vec![];
    for level in args[7..].chunks_exact(6) {
        let [nx, ny, nz, a, b, d] = std::array::from_fn(|i| level[i].parse::<usize>().unwrap());
        let fine = chips.last().unwrap();
        let ratio = 1 << chips.len();
        assert!(steps % ratio == 0 && nx % 4 == 0 && fine.ny % 2 == 0 && fine.nz % 2 == 0);
        let mut outer = vec![false; nx * ny * nz];
        assert!(
            a >= 2
                && b >= 2
                && d >= 2
                && a + fine.nx / 2 + 2 <= nx
                && b + fine.ny / 2 + 2 <= ny
                && d + fine.nz / 2 + 2 <= nz
        );
        for k in 0..fine.nz {
            for j in 0..fine.ny {
                for i in 0..fine.nx {
                    if mask[i + fine.nx * (j + fine.ny * k)] {
                        outer[a + i / 2 + nx * (b + j / 2 + ny * (d + k / 2))] = true;
                    }
                }
            }
        }
        offsets.push([a, b, d]);
        mask = outer;
        let chip = Chip::new(
            nx,
            ny,
            nz,
            &mask,
            speed,
            nu / ratio as f32,
            0.12,
            Edge::Open,
            Edge::Open,
        );
        assert!(19 * chip.n < u32::MAX as usize);
        chips.push(chip);
    }
    let kicks = fs::read("kicks.bin").unwrap();
    assert_eq!(kicks.len() % 16, 0);
    for row in kicks.chunks_exact(16) {
        assert!((u32::from_le_bytes(row[..4].try_into().unwrap()) as usize) < chips[0].n);
    }
    // Keep all backing stores alive through synchronous GPU readback.
    let mut backing = vec![];
    let mut grids = vec![];
    let mut cells = 0;
    for (i, c) in chips.iter().enumerate() {
        let mut text = c.text(Talk::Metal) + include_str!("wall.metal");
        if speed == 0. {
            let old = "u / SPEED, r / 1.5 / (SPEED * SPEED)";
            assert!(text.contains(old));
            text = text.replace(old, "u, r / 3.0");
        }
        // Hover has no downstream face. Pull ambient populations from all six
        // ghost faces, just as nested patches pull from their supplied halos.
        if speed == 0. || i + 1 < chips.len() {
            let clamp = "min(x + 1u, NX)";
            let damp = "select(all, all * EASED, id.x == NX - 1u)";
            assert!(text.contains(clamp) && text.contains(damp));
            text = text.replace(clamp, "x + 1u").replace(damp, "all");
        }
        let mut halo = vec![];
        let mut shell = vec![];
        if let Some(parent) = chips.get(i + 1) {
            let [a, b, d] = offsets[i];
            halo = surface([c.nx, c.ny, c.nz], [0; 3], c);
            shell = surface([c.nx / 2, c.ny / 2, c.nz / 2], [a, b, d], parent);
            text+=&format!("\nconstant uint CX={}, CY={}, CN={}, NG={}, NS={}; constant uint3 OFFSET=uint3({a},{b},{d});\n",parent.sx,parent.sxy,parent.n,halo.len(),shell.len());
            text += include_str!("transfer.metal");
        }
        let src = CString::new(text).unwrap();
        let mut sizes = [0; 8];
        sizes[..7].copy_from_slice(&c.bytes());
        sizes[4] *= 2;
        sizes[5] += chip::LOG * 16;
        let line = |n: usize| [n.div_ceil(64), 1, 1];
        let nk = if i == 0 { kicks.len() / 16 } else { 0 };
        grids.push(Grid {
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
                line(nk),
                line(1),
                line(halo.len()),
                [c.nx.div_ceil(128), c.ny / 2, c.nz / 2],
                line(shell.len()),
            ],
            halo: halo.as_ptr(),
            shell: shell.as_ptr(),
            kicks: kicks.as_ptr(),
            counts: [halo.len(), shell.len(), nk],
            links: c.links.as_ptr(),
            spots: c.spots.as_ptr(),
            start: c.start,
        });
        backing.push((src, halo, shell));
        cells += c.nx * c.ny * c.nz;
    }
    let mut log = vec![[0.; 6]; steps];
    let mut seen = vec![[0.; 4]; cells];
    assert!(unsafe {
        execute(
            grids.as_ptr(),
            grids.len(),
            steps,
            chip::LOG,
            log.as_mut_ptr(),
            seen.as_mut_ptr(),
            speed == 0.,
        )
    });
    let mut out = BufWriter::new(fs::File::create("output.bin").unwrap());
    for n in log.into_iter().flatten().chain(seen.into_iter().flatten()) {
        out.write_all(&n.to_le_bytes()).unwrap();
    }
}

fn surface([x, y, z]: [usize; 3], [a, b, d]: [usize; 3], chip: &Chip) -> Vec<u32> {
    let mut ids = vec![];
    for k in 0..z + 2 {
        for j in 0..y + 2 {
            for i in 0..x + 2 {
                if i == 0 || i > x || j == 0 || j > y || k == 0 || k > z {
                    ids.push((a + i + chip.sx * (b + j) + chip.sxy * (d + k)) as u32);
                }
            }
        }
    }
    ids
}
