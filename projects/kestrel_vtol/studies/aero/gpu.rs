//! Kestrel's open-boundary Metal tunnel, using the same mask and output formats as tunnel.rs.
extern crate self as engbench_lbm;
#[allow(dead_code)]
#[path = "../../../../backend/rust/crates/engbench-gpu/src/chip.rs"]
mod chip;
#[path = "../../../../backend/rust/crates/engbench-lbm/src/fluid.rs"]
pub mod fluid;
use chip::{Chip, Job::*, Talk};
use fluid::Edge;
use std::{
    ffi::CString,
    fs::File,
    io::{BufWriter, Write},
};

#[repr(C)]
struct Grid {
    source: *const i8,
    sizes: [usize; 8],
    groups: [[usize; 3]; 10],
    links: *const u32,
    spots: *const u32,
    start: [f32; 4],
    ghost: *const u32,
    count: usize,
}
extern "C" {
    fn execute(
        grid: &Grid,
        parent: *const Grid,
        steps: usize,
        log: *mut [f32; 4],
        seen: *mut [f32; 4],
    ) -> bool;
}

fn grid(c: &Chip, parent: Option<(&Chip, [usize; 3])>) -> (Grid, CString, Vec<u32>) {
    let mut ghost = Vec::new();
    let mut text = c.text(Talk::Metal);
    if let Some((outer, [x, y, z])) = parent {
        // All six faces are internal here. Remove the tunnel outlet clamp and damping.
        let clamp = "min(x + 1u, NX)";
        let damp = "select(all, all * EASED, id.x == NX - 1u)";
        assert!(text.contains(clamp) && text.contains(damp));
        text = text.replace(clamp, "x + 1u").replace(damp, "all");
        for k in 0..c.nz + 2 {
            for j in 0..c.ny + 2 {
                for i in 0..c.nx + 2 {
                    if i == 0 || i > c.nx || j == 0 || j > c.ny || k == 0 || k > c.nz {
                        ghost.push((i + j * c.sx + k * c.sxy) as u32);
                    }
                }
            }
        }
        text += &format!(
            "constant uint CX={}, CY={}, CN={}, NG={}; constant uint3 OFFSET=uint3({x},{y},{z});\n",
            outer.sx,
            outer.sxy,
            outer.n,
            ghost.len()
        );
        text += include_str!("transfer.metal");
    }
    let groups = [
        c.groups(Fill),
        c.groups(Bounce),
        c.groups(Feel),
        c.groups(Blow),
        c.groups(Collide),
        c.clear_all(),
        c.groups(Look),
        [c.linked.div_ceil(chip::GROUP), 1, 1],
        [ghost.len().div_ceil(chip::GROUP), 1, 1],
        [c.nx.div_ceil(128), c.ny / 2, c.nz / 2],
    ];

    let src = CString::new(
        text + r#"
kernel void sampleSkin(device float* f [[buffer(0)]], device const Link* links [[buffer(2)]],
                       device float* sum [[buffer(7)]], uint i [[thread_position_in_grid]]) {
    if (i>=LINKS) return;
    uint c=links[i].c;
    float r=0;
    for(uint j=0;j<19;j++) r+=f[j*N+c];
    sum[i]+=r/(1.5f*SPEED*SPEED);
}"#,
    )
    .unwrap();
    let mut sizes = [0; 8];
    sizes[..7].copy_from_slice(&c.bytes());
    sizes[7] = c.linked * 4;
    (
        Grid {
            source: src.as_ptr(),
            sizes,
            groups,
            links: c.links.as_ptr(),
            spots: c.spots.as_ptr(),
            start: c.start,
            ghost: ghost.as_ptr(),
            count: ghost.len(),
        },
        src,
        ghost,
    )
}
fn main() {
    let args: Vec<_> = std::env::args().collect();
    let [x, y, z, steps] = std::array::from_fn(|i| args[i + 1].parse::<usize>().unwrap());
    let u: f32 = args[5].parse().unwrap();
    let mask: Vec<_> = std::fs::read("solid.bin")
        .unwrap()
        .iter()
        .map(|b| *b != 0)
        .collect();
    assert!(mask.len() == x * y * z && x % 4 == 0 && steps <= chip::LOG && steps % 40 == 0);
    let c = Chip::new(
        x,
        y,
        z,
        &mask,
        u,
        args[6].parse().unwrap(),
        0.12,
        Edge::Open,
        Edge::Open,
    );
    let outer = (args.len() > 7).then(|| {
        let [nx, ny, nz, ox, oy, oz] =
            std::array::from_fn(|i| args[i + 7].parse::<usize>().unwrap());
        let mask: Vec<_> = std::fs::read("outer.bin")
            .unwrap()
            .iter()
            .map(|b| *b != 0)
            .collect();
        assert_eq!(mask.len(), nx * ny * nz);
        assert!(
            nx % 4 == 0
                && y % 2 == 0
                && z % 2 == 0
                && ox >= 2
                && oy >= 2
                && oz >= 2
                && ox + x / 2 + 2 <= nx
                && oy + y / 2 + 2 <= ny
                && oz + z / 2 + 2 <= nz
        );
        (
            Chip::new(
                nx,
                ny,
                nz,
                &mask,
                u,
                args[6].parse::<f32>().unwrap() * 0.5,
                0.12,
                Edge::Open,
                Edge::Open,
            ),
            [ox, oy, oz],
        )
    });
    // Keep chips and backing allocations alive across the synchronous FFI call.
    let parent = outer.as_ref().map(|(o, _)| grid(o, None));
    let fine = grid(&c, outer.as_ref().map(|(o, p)| (o, *p)));
    let mut log = vec![[0.; 4]; steps];
    let mut seen = vec![[0.; 4]; mask.len()];
    assert!(unsafe {
        execute(
            &fine.0,
            parent.as_ref().map_or(std::ptr::null(), |p| &p.0),
            steps,
            log.as_mut_ptr(),
            seen.as_mut_ptr(),
        )
    });
    let mut force = BufWriter::new(File::create("force.csv").unwrap());
    for [a, b, d, _] in log {
        writeln!(force, "{a},{b},{d}").unwrap();
    }
    let mut wind = BufWriter::new(File::create("wind.bin").unwrap());
    for v in seen {
        for w in &v[..3] {
            wind.write_all(&(w * u).to_le_bytes()).unwrap();
        }
    }
    let data = std::fs::read("sum.bin").unwrap();
    let mut skin = std::collections::BTreeMap::new();
    for (link, bytes) in c.links.chunks_exact(8).zip(data.chunks_exact(4)) {
        skin.insert(
            link[0] as usize,
            f32::from_le_bytes(bytes.try_into().unwrap()) / (steps / 20) as f32,
        );
    }
    let mut out = BufWriter::new(File::create("skin.csv").unwrap());
    for (k, p) in skin {
        writeln!(
            out,
            "{},{},{},{}",
            k % c.sx - 1,
            k % c.sxy / c.sx - 1,
            k / c.sxy - 1,
            p
        )
        .unwrap();
    }
}
