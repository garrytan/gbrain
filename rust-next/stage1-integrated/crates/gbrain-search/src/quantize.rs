//! One bit per dimension for a first look at a vector, 16 bits for the final score.
//!
//! A vector's short form is the signs of its numbers after a fixed random rotation. The rotation spreads every vector's length evenly over
//! the dimensions, so the signs alone, or the signs of any part, give a good estimate of a dot product, whatever the embedding model (after
//! Gao and Long, "RaBitQ", SIGMOD 2024). Nothing is trained: a vector's short form depends on that vector and nothing else.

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

/// 256 dimensions, one bit each.
pub type Piece = [u64; 4];
const PIECE: usize = 256;

/// The one-bit form of a unit vector: which numbers are above zero.
#[derive(Clone, Debug, PartialEq)]
pub struct Code {
    pub pieces: Vec<Piece>,
    /// Turns a sum over the signs into an estimate of a dot product.
    pub factor: f32,
}

pub fn pieces(width: usize) -> usize {
    width.div_ceil(PIECE)
}

impl Code {
    pub fn new(v: &[f32]) -> Self {
        let bits = |some: &[f32]| some.iter().enumerate().fold(0, |w, (i, x)| w | u64::from(*x > 0.0) << i);
        let words: Vec<u64> = v.chunks(64).map(bits).collect();
        let piece = |some: &[u64]| std::array::from_fn(|i| some.get(i).copied().unwrap_or(0));
        Self { pieces: words.chunks(4).map(piece).collect(), factor: dot(v, v) / v.iter().map(|x| x.abs()).sum::<f32>() }
    }
}

/// Part of a query, in `PLANES` bits a dimension, one plane of bits after another.
pub struct Probe<const PLANES: usize> {
    planes: [Piece; PLANES],
    /// The sum of the query's values, which are odd numbers from `1 - (1 << PLANES)` up.
    all: i32,
}

impl<const PLANES: usize> Probe<PLANES> {
    /// A probe for each piece of the query.
    pub fn of(query: &[f32]) -> Vec<Self> {
        // The steps that lose least for a normal distribution, which is what the rotation makes of every query.
        let step = (dot(query, query) / query.len() as f32).sqrt() * [1.596, 0.996, 0.586, 0.335][PLANES - 1];
        let most = (1 << PLANES) - 1;
        let probe = |some: &[f32]| {
            let (mut planes, mut all) = ([[0; 4]; PLANES], 0);
            for (i, x) in some.iter().enumerate() {
                let level = (x / step + most as f32 / 2.0 + 0.5).clamp(0.0, most as f32) as u64;
                all += 2 * level as i32 - most;
                planes.iter_mut().enumerate().for_each(|(p, plane)| plane[i / 64] |= (level >> p & 1) << (i % 64));
            }
            Self { planes, all }
        };
        query.chunks(PIECE).map(probe).collect()
    }

    /// Adds to each of `sums` the query's values where the vector's bit is set, and takes off the others. Sixty-four at a time is several times faster than one by one.
    pub fn add(&self, vectors: &[Piece; 64], sums: &mut [i32; 64]) {
        let middle = (1 << PLANES) - 1;
        for (v, total) in vectors.iter().zip(sums) {
            let mut sum = 0;
            for (p, plane) in self.planes.iter().enumerate() {
                sum += ((v[0] & plane[0]).count_ones() + (v[1] & plane[1]).count_ones() + (v[2] & plane[2]).count_ones() + (v[3] & plane[3]).count_ones()) << (p + 1);
            }
            let ones = v[0].count_ones() + v[1].count_ones() + v[2].count_ones() + v[3].count_ones();
            *total += 2 * (sum as i32 - middle * ones as i32) - self.all;
        }
    }

    /// No sum over one piece is as far from zero as this.
    pub const LIMIT: i32 = (PIECE << PLANES) as i32;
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
    fn the_order_of_sums_follows_the_order_of_dot_products() {
        let turn = Rotation::new(1024);
        let v = |k: usize| turn.unit(&(0..1024).map(|i| ((i * i * (k + 1)) as f32 * 0.37).sin()).collect::<Vec<f32>>()).unwrap();
        let query = v(2000);
        let made: Vec<Vec<f32>> = (0..64).map(|k| turn.unit(&v(k).iter().zip(&query).map(|(a, b)| a + b * (k as f32 / 64.0)).collect::<Vec<_>>()).unwrap()).collect();
        let codes: Vec<Code> = made.iter().map(|m| Code::new(m)).collect();
        let mut sums = [0; 64];
        for (i, probe) in Probe::<4>::of(&query).iter().enumerate() {
            probe.add(&std::array::from_fn(|k| codes[k].pieces[i]), &mut sums);
        }
        let step = 0.335 / 32.0 / 2.0;
        for ((m, code), sum) in made.iter().zip(&codes).zip(sums) {
            let estimate = code.factor * sum as f32 * step;
            assert!((estimate - dot(m, &query)).abs() < 0.08, "{estimate} for {}", dot(m, &query));
        }
    }
}
