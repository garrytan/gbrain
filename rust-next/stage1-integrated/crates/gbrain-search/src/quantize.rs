//! One bit per dimension for a first look at a vector, 16 bits for the final score.
//!
//! A vector is stored as the signs of its difference from its group's centre, after a fixed random rotation. The rotation spreads every
//! vector's length evenly over the dimensions, so the signs alone give an unbiased estimate of a dot product, whatever the embedding model
//! (Gao and Long, "RaBitQ", SIGMOD 2024). Nothing is trained, so nothing goes stale as a brain grows.

pub fn dot(a: &[f32], b: &[f32]) -> f32 {
    let (a, a_rest) = a.as_chunks::<16>();
    let (b, b_rest) = b.as_chunks::<16>();
    let mut sums = [0.0_f32; 16];
    for (x, y) in a.iter().zip(b) {
        for i in 0..16 {
            sums[i] += x[i] * y[i];
        }
    }
    sums.iter().sum::<f32>() + a_rest.iter().zip(b_rest).map(|(x, y)| x * y).sum::<f32>()
}

/// Rounds to the nearest 16-bit float, ties to even, in the smallest values too.
pub fn to_f16(v: f32) -> u16 {
    let bits = v.to_bits();
    let sign = (bits >> 16 & 0x8000) as u16;
    let exponent = bits >> 23 & 0xFF;
    if exponent == 255 {
        return sign | if bits & 0x7F_FFFF == 0 { 0x7C00 } else { 0x7E00 };
    }
    if exponent > 142 {
        return sign | 0x7C00;
    }
    let fraction = bits & 0x7F_FFFF | u32::from(exponent > 0) << 23;
    // Below the normal range the exponent stays 0 and more of the fraction is cut.
    let (base, cut) = if exponent > 112 { ((exponent - 113) << 10, 13) } else { (0, 126 - exponent.max(1)) };
    if cut > 24 {
        return sign;
    }
    let (kept, rest, half) = (fraction >> cut, fraction & ((1 << cut) - 1), 1 << (cut - 1));
    // A carry out of the fraction lands in the exponent, which is the right answer.
    sign | (base + kept + u32::from(rest > half || rest == half && kept & 1 == 1)) as u16
}

pub fn from_f16(half: u16) -> f32 {
    let size = f32::from_bits(u32::from(half & 0x7FFF) << 13) * f32::from_bits(0x7780_0000); // 2^112
    f32::from_bits(size.to_bits() | u32::from(half & 0x8000) << 16)
}

pub fn from_f16_bytes(bytes: &[u8], out: &mut [f32]) {
    for (o, b) in out.iter_mut().zip(bytes.as_chunks::<2>().0) {
        *o = from_f16(u16::from_le_bytes(*b));
    }
}

/// A fixed rotation of vectors with `dims` numbers. It keeps lengths and angles.
pub struct Rotation {
    dims: usize,
    /// `dims`, rounded up to whole words of 64.
    pub width: usize,
    flips: Vec<f32>,
}

const ROUNDS: usize = 4;

impl Rotation {
    pub fn new(dims: usize) -> Self {
        let width = dims.next_multiple_of(64);
        let mut state = 0x6762_7261_696e_u64;
        let mut flips = Vec::with_capacity(width * ROUNDS);
        while flips.len() < width * ROUNDS {
            state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
            let mut z = state;
            z = (z ^ z >> 30).wrapping_mul(0xBF58_476D_1CE4_E5B9);
            z = (z ^ z >> 27).wrapping_mul(0x94D0_49BB_1331_11EB);
            z ^= z >> 31;
            flips.extend((0..64).map(|i| if z >> i & 1 == 1 { 1.0_f32 } else { -1.0 }));
        }
        Self { dims, width, flips }
    }

    /// Scales to length 1 and rotates. `None` for a vector that has no direction: wrong size, all zeros, or not finite.
    pub fn unit(&self, v: &[f32]) -> Option<Vec<f32>> {
        let length = v.iter().map(|x| f64::from(*x) * f64::from(*x)).sum::<f64>().sqrt();
        if v.len() != self.dims || !length.is_finite() || length < 1e-30 {
            return None;
        }
        let mut out: Vec<f32> = v.iter().map(|x| (f64::from(*x) / length) as f32).collect();
        out.resize(self.width, 0.0);
        let power = 1 << self.width.ilog2();
        for (round, flips) in self.flips.chunks_exact(self.width).enumerate() {
            out.iter_mut().zip(flips).for_each(|(x, f)| *x *= f);
            if power == self.width {
                hadamard(&mut out);
            } else {
                hadamard(if round % 2 == 0 { &mut out[..power] } else { &mut out[self.width - power..] });
                let half = self.width / 2;
                let (a, b) = out.split_at_mut(half);
                butterfly(a, b, std::f32::consts::FRAC_1_SQRT_2);
            }
        }
        Some(out)
    }
}

fn butterfly(a: &mut [f32], b: &mut [f32], scale: f32) {
    for (x, y) in a.iter_mut().zip(b) {
        (*x, *y) = ((*x + *y) * scale, (*x - *y) * scale);
    }
}

fn hadamard(v: &mut [f32]) {
    let mut half = v.len() / 2;
    while half > 0 {
        for pair in v.chunks_exact_mut(half * 2) {
            let (a, b) = pair.split_at_mut(half);
            butterfly(a, b, 1.0);
        }
        half /= 2;
    }
    let scale = 1.0 / (v.len() as f32).sqrt();
    v.iter_mut().for_each(|x| *x *= scale);
}

/// The one-bit form of a vector, relative to a centre.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Code {
    pub bits: Vec<u64>,
    /// The part of every dot product that doesn't depend on the query.
    pub offset: f32,
    pub factor: f32,
}

impl Code {
    pub fn new(v: &[f32], centre: &[f32]) -> Self {
        let rest: Vec<f32> = v.iter().zip(centre).map(|(x, c)| x - c).collect();
        let bits = rest.as_chunks::<64>().0.iter().map(|c| c.iter().enumerate().fold(0, |w, (i, x)| w | u64::from(*x > 0.0) << i)).collect();
        let sum: f32 = rest.iter().map(|x| x.abs()).sum();
        Self { bits, offset: dot(&rest, centre), factor: if sum > 0.0 { dot(&rest, &rest) / sum } else { 0.0 } }
    }

    pub fn ones(&self) -> u32 {
        self.bits.iter().map(|w| w.count_ones()).sum()
    }
}

/// A query prepared against one centre: 4 bits per dimension, one bit plane after another.
pub struct Probe {
    planes: Vec<u64>,
    base: f32,
    per_one: f32,
    per_step: f32,
}

impl Probe {
    pub fn new(query: &[f32], centre: &[f32]) -> Self {
        let words = query.len() / 64;
        let rest: Vec<f32> = query.iter().zip(centre).map(|(q, c)| q - c).collect();
        let (low, high) = rest.iter().fold((f32::MAX, f32::MIN), |(l, h), x| (l.min(*x), h.max(*x)));
        let step = ((high - low) / 15.0).max(f32::MIN_POSITIVE);
        let mut planes = vec![0; words * 4];
        for (w, chunk) in rest.as_chunks::<64>().0.iter().enumerate() {
            let levels: [u8; 64] = std::array::from_fn(|i| ((chunk[i] - low) / step + 0.5) as u8);
            for plane in 0..4 {
                planes[plane * words + w] = levels.iter().enumerate().fold(0, |bits, (i, l)| bits | u64::from(l >> plane & 1) << i);
            }
        }
        Self { planes, base: -rest.iter().sum::<f32>(), per_one: 2.0 * low, per_step: 2.0 * step }
    }

    /// Estimates `query · vector - query · centre`.
    pub fn estimate(&self, bits: &[u64], ones: u16, offset: f32, factor: f32) -> f32 {
        let mut sum = 0;
        for (shift, plane) in self.planes.chunks_exact(bits.len()).enumerate() {
            sum += bits.iter().zip(plane).map(|(a, b)| (a & b).count_ones()).sum::<u32>() << shift;
        }
        offset + factor * (self.base + self.per_one * f32::from(ones) + self.per_step * sum as f32)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn f16_rounds_to_the_nearest_value_with_ties_to_even() {
        for bits in 0..0x7BFF_u16 {
            let (low, high) = (from_f16(bits), from_f16(bits + 1));
            assert_eq!(to_f16(low), bits);
            assert_eq!(to_f16(-low), bits | 0x8000);
            let even = if bits % 2 == 0 { bits } else { bits + 1 };
            for (part, want) in [(0.25, bits), (0.5, even), (0.75, bits + 1)] {
                assert_eq!(to_f16(low + (high - low) * part), want, "{part} of the way from {bits:#x}");
            }
        }
        assert_eq!([to_f16(65519.0), to_f16(65520.0), to_f16(1e-9), to_f16(f32::NEG_INFINITY)], [0x7BFF, 0x7C00, 0, 0xFC00]);
    }

    #[test]
    fn rotation_keeps_angles_at_every_width() {
        for dims in [8, 64, 100, 1024, 1536, 2560] {
            let turn = Rotation::new(dims);
            let v = |k: usize| (0..dims).map(|i| ((i * k) as f32).sin() + 0.3).collect::<Vec<f32>>();
            let (a, b) = (v(3), v(7));
            let want = dot(&a, &b) / (dot(&a, &a) * dot(&b, &b)).sqrt();
            assert!((dot(&turn.unit(&a).unwrap(), &turn.unit(&b).unwrap()) - want).abs() < 1e-5, "{dims}");
            assert!(turn.unit(&vec![0.0; dims]).is_none() && turn.unit(&a[1..]).is_none() && turn.unit(&vec![f32::NAN; dims]).is_none());
        }
    }

    #[test]
    fn estimates_have_no_bias() {
        let turn = Rotation::new(1024);
        let v = |k: usize| turn.unit(&(0..1024).map(|i| ((i * i * (k + 1)) as f32 * 0.37).sin()).collect::<Vec<f32>>()).unwrap();
        let centre: Vec<f32> = v(1000).iter().map(|x| x * 0.4).collect();
        let errors: Vec<f32> = (0..500)
            .map(|k| {
                let query = v(k + 2000);
                let near: Vec<f32> = v(k).iter().zip(&query).map(|(a, b)| a + b * (k as f32 / 500.0)).collect();
                let length = dot(&near, &near).sqrt();
                let near: Vec<f32> = near.iter().map(|x| x / length).collect();
                let code = Code::new(&near, &centre);
                let estimate = Probe::new(&query, &centre).estimate(&code.bits, code.ones() as u16, code.offset, code.factor);
                dot(&query, &centre) + estimate - dot(&near, &query)
            })
            .collect();
        let mean = errors.iter().sum::<f32>() / 500.0;
        let spread = (errors.iter().map(|e| e * e).sum::<f32>() / 500.0).sqrt();
        assert!(mean.abs() < 0.005 && spread < 0.04, "mean {mean}, spread {spread}");
    }
}
