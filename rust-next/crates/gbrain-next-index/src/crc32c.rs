//! Pure-safe Castagnoli CRC32C checksum (polynomial `0x82F6_3B78`) for per-block segment integrity.

const TABLE: [u32; 256] = {
    let (mut t, mut i) = ([0_u32; 256], 0);
    while i < 256 {
        let (mut c, mut j) = (i as u32, 0);
        while j < 8 {
            c = if (c & 1) != 0 {
                (c >> 1) ^ 0x82F6_3B78
            } else {
                c >> 1
            };
            j += 1;
        }
        t[i] = c;
        i += 1;
    }
    t
};

/// Computes Castagnoli CRC32C over `bytes`.
#[inline]
pub fn crc32c(bytes: &[u8]) -> u32 {
    crc32c_update(0, bytes)
}

/// Extends an existing CRC32C checksum with `bytes`.
#[inline]
pub fn crc32c_update(seed: u32, bytes: &[u8]) -> u32 {
    !bytes.iter().fold(!seed, |c, &b| {
        TABLE[((c ^ u32::from(b)) & 0xff) as usize] ^ (c >> 8)
    })
}
