//! Bake small tray resources once at build time. No per-syllable GDI bitmaps.
use std::{fs, path::Path};

#[derive(Clone, Copy)]
enum Badge {
    Quiet,
    Speaking,
    Muted,
    Deaf,
}

// Coordinates in a 16×16 tray cell, relative to the lower-right badge.
fn color(badge: Badge, x: f32, y: f32) -> Option<[u8; 3]> {
    let r2 = x * x + y * y;
    if r2 > 4.6 * 4.6 {
        return None;
    }
    let ink = [23, 21, 42];
    let white = [250, 249, 255];
    Some(if r2 > 3.55 * 3.55 {
        ink
    } else {
        match badge {
            Badge::Quiet if r2 < 2.1 * 2.1 => ink,
            Badge::Quiet => [219, 211, 255],
            Badge::Speaking => [41, 242, 157],
            Badge::Muted if (x + y).abs() < 1.12 && (x - y).abs() < 3.8 => white,
            Badge::Deaf if x.abs() < 2.3 && y.abs() < 0.82 => white,
            Badge::Muted | Badge::Deaf => [232, 48, 74],
        }
    })
}

fn paint(dib: &mut [u8], n: usize, badge: Badge) {
    // A 32-bit ICO DIB has bottom-up BGRA pixels followed by its AND mask.
    let (pixels, mask) = dib[40..].split_at_mut(n * n * 4);
    let stride = n.div_ceil(32) * 4;
    for y in 0..n {
        for x in 0..n {
            let i = 4 * ((n - 1 - y) * n + x);
            let px = &mut pixels[i..i + 4];
            let mut sum = [0u32; 3];
            let mut hits = 0;
            for j in 0..4 {
                for k in 0..4 {
                    let at = |p, s| (p as f32 + (s as f32 + 0.5) / 4.) * 16. / n as f32 - 12.;
                    if let Some([r, g, b]) = color(badge, at(x, k), at(y, j)) {
                        for (target, c) in sum.iter_mut().zip([b, g, r]) {
                            *target += u32::from(c);
                        }
                        hits += 1;
                    }
                }
            }
            if hits == 0 {
                continue;
            }
            let old = (16 - hits) * u32::from(px[3]);
            let alpha = old + hits * 255;
            for (c, total) in px.iter_mut().zip(sum) {
                *c = ((total * 255 + old * u32::from(*c)) / alpha) as u8;
            }
            px[3] = alpha.div_ceil(16) as u8;
            mask[(n - 1 - y) * stride + x / 8] &= !(128 >> (x % 8));
        }
    }
}

pub fn generate(out: &Path) {
    let logo = include_bytes!("../assets/mortcord.ico");
    // Larger sizes in the application icon are PNGs. Use only its original
    // small DIBs, which cover the Windows notification area at 100–300% DPI.
    let sizes = [16usize, 20, 24, 32, 40, 48];
    for (name, badge) in [
        ("quiet", Badge::Quiet),
        ("speaking", Badge::Speaking),
        ("muted", Badge::Muted),
        ("deaf", Badge::Deaf),
    ] {
        let mut icon = logo[..6 + 16 * sizes.len()].to_vec();
        icon[4..6].copy_from_slice(&(sizes.len() as u16).to_le_bytes());
        for (i, n) in sizes.into_iter().enumerate() {
            let entry = 6 + i * 16;
            let read =
                |at: usize| u32::from_le_bytes(logo[at..at + 4].try_into().unwrap()) as usize;
            let start = read(entry + 12);
            let len = read(entry + 8);
            assert_eq!(read(start), 40);
            assert_eq!((read(start + 4), read(start + 8)), (n, n * 2));
            assert_eq!(&logo[start + 14..start + 16], &[32, 0]);
            let offset = icon.len();
            icon[entry + 12..entry + 16].copy_from_slice(&(offset as u32).to_le_bytes());
            icon.extend_from_slice(&logo[start..start + len]);
            paint(&mut icon[offset..], n, badge);
        }
        fs::write(out.join(format!("tray-{name}.ico")), icon).unwrap();
    }
}
