#![forbid(unsafe_code)]

use std::sync::OnceLock;

pub const DIM: usize = 1024;
pub const FP16_VEC_BYTES: usize = DIM * 2;

/// Pure-safe exact IEEE-754 binary16 -> binary32 conversion.
#[inline]
pub fn f16_to_f32(bits: u16) -> f32 {
    let sign = u32::from(bits & 0x8000) << 16;
    let exp = u32::from((bits >> 10) & 0x1F);
    let frac = u32::from(bits & 0x03FF);
    if exp == 0 {
        if frac == 0 {
            f32::from_bits(sign)
        } else {
            // Subnormal
            let mut e = 127_u32 - 14;
            let mut m = frac;
            while (m & 0x0400) == 0 {
                m <<= 1;
                e -= 1;
            }
            m &= 0x03FF;
            f32::from_bits(sign | (e << 23) | (m << 13))
        }
    } else if exp == 31 {
        if frac == 0 {
            f32::from_bits(sign | 0x7F80_0000)
        } else {
            f32::from_bits(sign | 0x7FC0_0000 | (frac << 13))
        }
    } else {
        f32::from_bits(sign | ((exp + 112) << 23) | (frac << 13))
    }
}

/// Pure-safe exact IEEE-754 binary32 -> binary16 conversion (round-to-nearest-even).
#[inline]
pub fn f32_to_f16(v: f32) -> u16 {
    let bits = v.to_bits();
    let sign = ((bits >> 16) & 0x8000) as u16;
    let exp = ((bits >> 23) & 0xFF) as i32;
    let frac = bits & 0x007F_FFFF;

    if exp == 255 {
        if frac != 0 {
            return sign | 0x7E00;
        }
        return sign | 0x7C00;
    }
    let new_exp = exp - 112;
    if new_exp >= 31 {
        return sign | 0x7C00;
    }
    if new_exp <= 0 {
        if new_exp < -10 {
            return sign;
        }
        let m = (frac | 0x0080_0000) >> (14 - new_exp);
        return sign | (m as u16);
    }
    let rounded = frac + 0x0000_0FFF + ((frac >> 13) & 1);
    if (rounded & 0x0080_0000) != 0 {
        let e = (new_exp + 1) as u16;
        if e >= 31 {
            return sign | 0x7C00;
        }
        return sign | (e << 10);
    }
    sign | ((new_exp as u16) << 10) | ((rounded >> 13) as u16)
}

/// Static 65,536-entry FP16 -> FP32 lookup table (256 KiB, initialized once).
#[inline]
pub fn fp16_lut() -> &'static [f32; 65536] {
    static LUT: OnceLock<Box<[f32; 65536]>> = OnceLock::new();
    LUT.get_or_init(|| {
        let mut table = vec![0.0_f32; 65536].into_boxed_slice();
        for i in 0..65536 {
            table[i] = f16_to_f32(i as u16);
        }
        table.try_into().unwrap()
    })
}

pub fn encode_f32_slice_to_fp16(v: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(v.len() * 2);
    for &x in v {
        out.extend_from_slice(&f32_to_f16(x).to_le_bytes());
    }
    out
}

pub fn decode_fp16_bytes_into_f32(raw: &[u8], dst: &mut [f32; DIM]) {
    let lut = fp16_lut();
    for (i, ch) in raw.as_chunks::<2>().0.iter().take(DIM).enumerate() {
        let bits = u16::from_le_bytes(*ch);
        dst[i] = lut[bits as usize];
    }
}

/// Fast 4-way unrolled pure-safe FP16 dot product (`f32`).
#[inline]
pub fn dot_fp16_bytes_f32(q: &[f32; DIM], raw_fp16: &[u8]) -> f32 {
    let lut = fp16_lut();
    let mut s0 = 0.0_f32;
    let mut s1 = 0.0_f32;
    let mut s2 = 0.0_f32;
    let mut s3 = 0.0_f32;
    let mut i = 0;
    while i < DIM {
        let o = i * 2;
        let b0 = u16::from_le_bytes([raw_fp16[o], raw_fp16[o + 1]]) as usize;
        let b1 = u16::from_le_bytes([raw_fp16[o + 2], raw_fp16[o + 3]]) as usize;
        let b2 = u16::from_le_bytes([raw_fp16[o + 4], raw_fp16[o + 5]]) as usize;
        let b3 = u16::from_le_bytes([raw_fp16[o + 6], raw_fp16[o + 7]]) as usize;
        s0 += q[i] * lut[b0];
        s1 += q[i + 1] * lut[b1];
        s2 += q[i + 2] * lut[b2];
        s3 += q[i + 3] * lut[b3];
        i += 4;
    }
    (s0 + s1) + (s2 + s3)
}

/// Exact `f64` dot product for final cosine reranking (matches exact f64 oracle!).
#[inline]
pub fn dot_fp16_bytes_f64(q: &[f32; DIM], raw_fp16: &[u8]) -> f64 {
    let lut = fp16_lut();
    let mut s0 = 0.0_f64;
    let mut s1 = 0.0_f64;
    let mut s2 = 0.0_f64;
    let mut s3 = 0.0_f64;
    let mut i = 0;
    while i < DIM {
        let o = i * 2;
        let b0 = u16::from_le_bytes([raw_fp16[o], raw_fp16[o + 1]]) as usize;
        let b1 = u16::from_le_bytes([raw_fp16[o + 2], raw_fp16[o + 3]]) as usize;
        let b2 = u16::from_le_bytes([raw_fp16[o + 4], raw_fp16[o + 5]]) as usize;
        let b3 = u16::from_le_bytes([raw_fp16[o + 6], raw_fp16[o + 7]]) as usize;
        s0 += f64::from(q[i]) * f64::from(lut[b0]);
        s1 += f64::from(q[i + 1]) * f64::from(lut[b1]);
        s2 += f64::from(q[i + 2]) * f64::from(lut[b2]);
        s3 += f64::from(q[i + 3]) * f64::from(lut[b3]);
        i += 4;
    }
    (s0 + s1) + (s2 + s3)
}

pub fn normalize_f32_1024(v: &mut [f32; DIM]) {
    let mut norm2 = 0.0_f64;
    for &x in v.iter() {
        norm2 += f64::from(x) * f64::from(x);
    }
    let norm = norm2.sqrt();
    if norm > 1e-12 {
        let inv = (1.0 / norm) as f32;
        for x in v.iter_mut() {
            *x *= inv;
        }
    }
}
