//! Hashcash mint (proof-of-work) — Rust port of the `packages/security`
//! `hashcash.ts` mint loop, kept bit-exact with the TypeScript semantics:
//!
//! * Stamp v1 has 7 colon-separated fields:
//!   `1:{bits}:{ts}:{resource}:{ext}:{rand}:{counter}`. With an empty `ext`
//!   (the only form the TS minter produces) the mint prefix is
//!   `1:{bits}:{ts}:{resource}::{rand}:` — note the doubled colon. The
//!   prefix itself is built by the TS caller (parts of it are validated
//!   there: `bits` integer in `[1, 64]`, `resource` non-empty without `:`,
//!   `rand` exactly 16 alphanumeric characters, `ts` UTC `YYYYMMDDHHMMSS`).
//! * Mint tries `counter = 0, 1, 2, ...` in order, hashes the UTF-8 bytes of
//!   `prefix + decimal(counter)` with SHA3-256, and accepts the first counter
//!   whose digest starts with at least `ceil(bits / 4)` hex `'0'` nibbles
//!   (TS computes `neededNibbles = Math.ceil(bits / 4)` — for bits=20 that is
//!   5 nibbles). The counter is rendered exactly like JS `String(counter)`:
//!   plain decimal, no padding, no separator.
//! * The attempt budget mirrors the TS loop bounds: counters
//!   `0 .. max_attempts` (exclusive upper bound). Exhausting the budget
//!   returns `None` (TS returns `null`). A `needed_nibbles` of 0 accepts
//!   counter 0 immediately whenever the budget allows at least one attempt.
//!
//! SHA3-256 (Keccak-f1600, rate 136 bytes, capacity 512, suffix `01`,
//! pad10*1) is implemented in-crate below instead of pulling in a `sha3`
//! dependency that is not yet in the workspace lockfile. The permutation
//! constants/tables and the absorb/pad logic were verified against Node's
//! `crypto.createHash('sha3-256')` (the exact oracle the TS implementation
//! uses): the unit tests below pin standard FIPS 202 vectors (empty input,
//! `"abc"`, the 56-byte NIST sample, and the 135/136/200-byte rate-boundary
//! sizes) plus exact mint counters for a fixed prefix. A debug assertion in
//! the mint loop cross-checks the raw-digest nibble counter against a
//! per-nibble count on every accepted hit, so the two counting styles
//! cannot silently diverge.
//!
//! This module is std-only: no feature gate, no external crates. The napi
//! surface lives in `napi.rs` (feature `addon`) and only forwards here.

/// Default attempt budget, matching the TS `maxAttempts ?? 2 ** 24`.
pub const DEFAULT_MAX_ATTEMPTS: u64 = 1 << 24;

/// SHA3-256 sponge rate in bytes: (1600 - 2*256) / 8 = 136.
const SHA3_RATE: usize = 136;

/// Keccak-f1600 round constants (iota step), one per round.
const KECCAK_RC: [u64; 24] = [
    0x0000_0000_0000_0001,
    0x0000_0000_0000_8082,
    0x8000_0000_0000_808a,
    0x8000_0000_8000_8000,
    0x0000_0000_0000_808b,
    0x0000_0000_8000_0001,
    0x8000_0000_8000_8081,
    0x8000_0000_0000_8009,
    0x0000_0000_0000_008a,
    0x0000_0000_0000_0088,
    0x0000_0000_8000_8009,
    0x0000_0000_8000_000a,
    0x0000_0000_8000_808b,
    0x8000_0000_0000_008b,
    0x8000_0000_0000_8089,
    0x8000_0000_0000_8003,
    0x8000_0000_0000_8002,
    0x8000_0000_0000_0080,
    0x0000_0000_0000_800a,
    0x8000_0000_8000_000a,
    0x8000_0000_8000_8081,
    0x8000_0000_0000_8080,
    0x0000_0000_8000_0001,
    0x8000_0000_8000_8008,
];

/// Rho rotation offsets, indexed `RHO[x][y]` for lane `(x, y)`.
const KECCAK_RHO: [[u32; 5]; 5] = [
    [0, 36, 3, 41, 18],
    [1, 44, 10, 45, 2],
    [62, 6, 43, 15, 61],
    [28, 55, 25, 21, 56],
    [27, 20, 39, 8, 14],
];

/// Pi destination lane index for each source lane, linearized as `x + 5*y`:
/// lane `(x, y)` moves to `(y, (2x + 3y) mod 5)`.
const KECCAK_PI: [usize; 25] = [
    0, 10, 20, 5, 15, 16, 1, 11, 21, 6, 7, 17, 2, 12, 22, 23, 8, 18, 3, 13, 14, 24, 9, 19, 4,
];

/// One Keccak-f1600 permutation (24 rounds) over the 25-lane state,
/// linearized as `state[x + 5*y]`.
fn keccak_f1600(state: &mut [u64; 25]) {
    for round in 0..24 {
        // theta: column parity diffusion.
        let mut c = [0u64; 5];
        for x in 0..5 {
            c[x] = state[x] ^ state[x + 5] ^ state[x + 10] ^ state[x + 15] ^ state[x + 20];
        }
        for x in 0..5 {
            let d = c[(x + 4) % 5] ^ c[(x + 1) % 5].rotate_left(1);
            for y in 0..5 {
                state[x + 5 * y] ^= d;
            }
        }
        // rho + pi: rotate each lane, then relocate it.
        let mut b = [0u64; 25];
        for x in 0..5 {
            for y in 0..5 {
                let i = x + 5 * y;
                b[KECCAK_PI[i]] = state[i].rotate_left(KECCAK_RHO[x][y]);
            }
        }
        // chi: the only non-linear step.
        for y in 0..5 {
            for x in 0..5 {
                let i = x + 5 * y;
                state[i] = b[i] ^ (!b[((x + 1) % 5) + 5 * y] & b[((x + 2) % 5) + 5 * y]);
            }
        }
        // iota: break symmetry with the round constant.
        state[0] ^= KECCAK_RC[round];
    }
}

/// XOR one full rate block (136 bytes = 17 little-endian lanes) into the state.
fn absorb_block(state: &mut [u64; 25], block: &[u8]) {
    debug_assert_eq!(block.len(), SHA3_RATE);
    for lane in 0..(SHA3_RATE / 8) {
        let mut v: u64 = 0;
        for a in 0..8 {
            v |= (block[lane * 8 + a] as u64) << (8 * a);
        }
        state[lane] ^= v;
    }
}

/// SHA3-256 digest of `data` (FIPS 202: suffix `01`, pad10*1).
pub fn sha3_256(data: &[u8]) -> [u8; 32] {
    let mut state = [0u64; 25];
    let mut offset = 0usize;
    while data.len() - offset >= SHA3_RATE {
        absorb_block(&mut state, &data[offset..offset + SHA3_RATE]);
        keccak_f1600(&mut state);
        offset += SHA3_RATE;
    }
    // Final block: remaining bytes, then the SHA3 suffix 0x06 and the
    // pad10*1 top bit. When exactly one byte remains in the block both
    // marks land on the same byte (0x06 | 0x80 = 0x86), as required.
    let mut tail = [0u8; SHA3_RATE];
    let rem = data.len() - offset;
    tail[..rem].copy_from_slice(&data[offset..]);
    tail[rem] = 0x06;
    tail[SHA3_RATE - 1] |= 0x80;
    absorb_block(&mut state, &tail);
    keccak_f1600(&mut state);
    // Squeeze: the 32-byte output fits inside the first rate block.
    let mut out = [0u8; 32];
    for lane in 0..4 {
        let v = state[lane];
        for a in 0..8 {
            out[lane * 8 + a] = (v >> (8 * a)) as u8;
        }
    }
    out
}

/// Count leading zero hex nibbles of a raw digest — the exact equivalent of
/// the TS `hashcashLeadingZeroNibbles` over the hex encoding: a `0x00` byte
/// contributes 2 nibbles, a byte in `0x01..=0x0f` contributes 1 (high nibble
/// zero, low nibble non-zero), anything else stops the count.
pub fn leading_zero_nibbles(digest: &[u8]) -> u32 {
    let mut count: u32 = 0;
    for &byte in digest {
        if byte == 0 {
            count += 2;
        } else {
            if byte >> 4 == 0 {
                count += 1;
            }
            break;
        }
    }
    count
}

/// Append `counter` in decimal (the JS `String(counter)` rendering — no
/// padding, no separator) to `buf`, returning the total length. `buf` must
/// have room for the digits; callers size it for a `u64` (max 20 digits).
fn append_decimal(buf: &mut [u8], len: usize, mut counter: u64) -> usize {
    // Render reversed into a stack scratch, then copy in digit order.
    let mut digits = [0u8; 20];
    let mut n = 0usize;
    loop {
        digits[n] = b'0' + (counter % 10) as u8;
        n += 1;
        counter /= 10;
        if counter == 0 {
            break;
        }
    }
    for i in 0..n {
        buf[len + i] = digits[n - 1 - i];
    }
    len + n
}

/// Mint: find the first `counter` in `0 .. max_attempts` whose
/// SHA3-256(`prefix` bytes ++ decimal(counter)) digest starts with at least
/// `needed_nibbles` zero hex nibbles. Returns `None` when the budget is
/// exhausted without a hit — including `max_attempts == 0`, which tries
/// nothing (same bounds as the TS `for` loop).
///
/// Contract notes (mirrors `hashcash.ts` 1:1):
/// * `prefix` is hashed as raw UTF-8 bytes; the counter digits are appended
///   with no separator, exactly like the TS template `${prefix}${counter}`.
/// * `needed_nibbles = ceil(bits / 4)` is computed by the caller (TS side);
///   valid stamp bits `[1, 64]` map to needed nibbles `[1, 16]`. Values
///   above 64 can never be satisfied by a 32-byte digest and short-circuit
///   to `None`; `needed_nibbles == 0` succeeds at counter 0 immediately.
/// * Counters are tried strictly ascending, so the result is deterministic
///   for a given prefix — identical to the TS loop's first hit.
pub fn mint_hashcash_counter(prefix: &str, needed_nibbles: u32, max_attempts: u64) -> Option<u64> {
    // A 32-byte digest has 64 nibbles; anything above that is unreachable.
    if needed_nibbles > 64 {
        return None;
    }
    // Reused input buffer: prefix bytes + up to 20 decimal digits (u64 max).
    // Sized once so the hot loop performs no allocation per attempt.
    let mut buf = vec![0u8; prefix.len() + 20];
    buf[..prefix.len()].copy_from_slice(prefix.as_bytes());

    let mut counter: u64 = 0;
    while counter < max_attempts {
        let len = append_decimal(&mut buf, prefix.len(), counter);
        let digest = sha3_256(&buf[..len]);
        if leading_zero_nibbles(&digest) >= needed_nibbles {
            debug_assert_eq!(leading_zero_nibbles(&digest), count_hex_zero_nibbles(&digest));
            return Some(counter);
        }
        counter += 1;
    }
    None
}

/// Reference nibble counter used by the debug assertion above (and tests):
/// walks nibbles one by one, high nibble first — the slow, obviously-correct
/// form of [`leading_zero_nibbles`].
fn count_hex_zero_nibbles(digest: &[u8]) -> u32 {
    let mut count: u32 = 0;
    'outer: for &byte in digest {
        for shift in [4, 0] {
            if byte >> shift == 0 {
                count += 1;
            } else {
                break 'outer;
            }
        }
    }
    count
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Fixed mint prefix used across the counter tests:
    /// `1:{bits=20}:{ts=20260101000000}:{resource=local}::{rand=A*16}:`
    /// (empty `ext` ⇒ doubled colon, exactly as the TS minter builds it).
    const PREFIX: &str = "1:20:20260101000000:local::AAAAAAAAAAAAAAAA:";

    fn hex(bytes: &[u8]) -> String {
        let mut s = String::with_capacity(bytes.len() * 2);
        for &b in bytes {
            s.push_str(&format!("{:02x}", b));
        }
        s
    }

    /// Digest of `PREFIX + decimal(counter)` via the public hasher — the
    /// test-side mirror of the in-loop computation.
    fn digest_at(counter: u64) -> [u8; 32] {
        let mut input = PREFIX.as_bytes().to_vec();
        input.extend_from_slice(counter.to_string().as_bytes());
        sha3_256(&input)
    }

    #[test]
    fn sha3_256_empty_matches_nist_vector() {
        assert_eq!(
            hex(&sha3_256(b"")),
            "a7ffc6f8bf1ed76651c14756a061d662f580ff4de43b49fa82d80a4b80f8434a"
        );
    }

    #[test]
    fn sha3_256_abc_matches_nist_vector() {
        assert_eq!(
            hex(&sha3_256(b"abc")),
            "3a985da74fe225b2045c172d6bd390bd855f086e3e9d525b46bfe24511431532"
        );
    }

    #[test]
    fn sha3_256_nist_56_byte_vector() {
        assert_eq!(
            hex(&sha3_256(
                b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"
            )),
            "41c0dba2a9d6240849100376a8235e2c82e1b9998a999e21db32dd97496d3376"
        );
    }

    #[test]
    fn sha3_256_rate_boundaries() {
        // 135 bytes: suffix and pad bit share the last block byte (0x86).
        // 136 bytes: exactly one full block, padding forms a fresh block.
        // 200 bytes: multi-block absorb.
        assert_eq!(
            hex(&sha3_256(&[b'a'; 135])),
            "8094bb53c44cfb1e67b7c30447f9a1c33696d2463ecc1d9c92538913392843c9"
        );
        assert_eq!(
            hex(&sha3_256(&[b'a'; 136])),
            "3fc5559f14db8e453a0a3091edbd2bc25e11528d81c66fa570a4efdcc2695ee1"
        );
        assert_eq!(
            hex(&sha3_256(&[b'a'; 200])),
            "cce34485baf2bf2aca99b94833892a4f52896d3d153f7b840cc4f9fe695f1387"
        );
    }

    #[test]
    fn leading_zero_nibbles_counts_like_hex_prefix() {
        // Hand-built digests pin the byte→nibble mapping, including the
        // odd-nibble case a whole-byte counter would get wrong.
        assert_eq!(leading_zero_nibbles(&[0xff, 0x00]), 0);
        assert_eq!(leading_zero_nibbles(&[0x0f, 0xff]), 1);
        assert_eq!(leading_zero_nibbles(&[0x00, 0xff]), 2);
        assert_eq!(leading_zero_nibbles(&[0x00, 0x0a, 0xff]), 3);
        assert_eq!(leading_zero_nibbles(&[0x00, 0x01, 0xff]), 3);
        assert_eq!(leading_zero_nibbles(&[0x00, 0x00, 0x00]), 6);
        assert_eq!(leading_zero_nibbles(&[]), 0);
        // Fast byte-wise counter must agree with the nibble-wise reference.
        for seed in 0..512u32 {
            let mut d = [0u8; 32];
            let mut v = seed.wrapping_mul(0x9e37_79b9).wrapping_add(0x1234_5678);
            for b in &mut d {
                v = v.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                *b = (v >> 24) as u8;
            }
            assert_eq!(
                leading_zero_nibbles(&d),
                count_hex_zero_nibbles(&d),
                "digest seed {seed}"
            );
        }
    }

    #[test]
    fn mint_needed_zero_returns_counter_zero() {
        assert_eq!(mint_hashcash_counter(PREFIX, 0, 1000), Some(0));
        // ...but a zero budget still tries nothing, like the TS loop.
        assert_eq!(mint_hashcash_counter(PREFIX, 0, 0), None);
    }

    #[test]
    fn mint_finds_first_counter_for_needed_1_and_2() {
        // Exact first hits for this fixed prefix (verified against Node's
        // sha3-256 oracle — the same hasher the TS implementation uses):
        // needed=1 → 39, needed=2 → 151. bits=8 (needed=2) and bits=5
        // (needed=2, ceil(5/4)=2) both land on the 151 case.
        assert_eq!(mint_hashcash_counter(PREFIX, 1, 1_000_000), Some(39));
        assert_eq!(mint_hashcash_counter(PREFIX, 2, 1_000_000), Some(151));
        // The hits really carry the required leading zero nibbles...
        assert!(leading_zero_nibbles(&digest_at(39)) >= 1);
        assert!(leading_zero_nibbles(&digest_at(151)) >= 2);
        // ...and every earlier counter misses (first-hit semantics).
        for c in 0..151u64 {
            let need = if c < 39 { 1 } else { 2 };
            assert!(leading_zero_nibbles(&digest_at(c)) < need, "counter {c}");
        }
    }

    #[test]
    fn mint_bits8_counter_is_self_consistent() {
        // bits=8 → ceil(8/4) = 2 needed nibbles (the task's bits=8 case).
        let counter = mint_hashcash_counter(PREFIX, 2, DEFAULT_MAX_ATTEMPTS)
            .expect("bits=8 must mint well within the default budget");
        assert_eq!(counter, 151);
        let digest = digest_at(counter);
        assert!(leading_zero_nibbles(&digest) >= 2);
        assert_eq!(hex(&digest), "007cff0639ccf3c136b0c2c1f8c7d9ba4a6b7c8c768818901f89aa1409d5edac");
    }

    #[test]
    fn mint_needed_3_exact_counter() {
        // bits=9..=12 → needed=3. First hit for PREFIX is 420; counter 419
        // (the immediate predecessor) has zero leading nibbles.
        assert_eq!(mint_hashcash_counter(PREFIX, 3, 1_000_000), Some(420));
        assert_eq!(
            hex(&digest_at(420)),
            "000a77fa9f556236e559b55f264b412b25676c2a07ed57cdc1d3fe17f3cae6e1"
        );
        assert_eq!(leading_zero_nibbles(&digest_at(419)), 0);
    }

    #[test]
    fn mint_budget_exhaustion_returns_none() {
        // Counters 0..419 all miss needed=3, so a budget of exactly 420
        // attempts (counters 0..=419) fails while 421 succeeds at 420.
        assert_eq!(mint_hashcash_counter(PREFIX, 3, 420), None);
        assert_eq!(mint_hashcash_counter(PREFIX, 3, 421), Some(420));
        assert_eq!(mint_hashcash_counter(PREFIX, 1, 0), None);
        // First needed=1 hit is 39: budget 39 (counters 0..=38) misses.
        assert_eq!(mint_hashcash_counter(PREFIX, 1, 39), None);
        assert_eq!(mint_hashcash_counter(PREFIX, 1, 40), Some(39));
    }

    #[test]
    fn mint_unreachable_needed_returns_none_without_hanging() {
        // 64 nibbles is the digest ceiling (probability ~2^-256 per try);
        // 65+ is structurally impossible and must short-circuit.
        assert_eq!(mint_hashcash_counter(PREFIX, 64, 2000), None);
        assert_eq!(mint_hashcash_counter(PREFIX, 65, 10), None);
        assert_eq!(mint_hashcash_counter(PREFIX, u32::MAX, 10), None);
    }

    #[test]
    fn append_decimal_renders_like_js_string() {
        let mut buf = vec![0u8; 64];
        assert_eq!(append_decimal(&mut buf, 0, 0), 1);
        assert_eq!(&buf[..1], b"0");
        assert_eq!(append_decimal(&mut buf, 0, 420), 3);
        assert_eq!(&buf[..3], b"420");
        assert_eq!(append_decimal(&mut buf, 0, u64::MAX), 20);
        assert_eq!(&buf[..20], b"18446744073709551615");
        // Non-zero start offset keeps the prefix bytes untouched.
        buf[..2].copy_from_slice(b"ab");
        assert_eq!(append_decimal(&mut buf, 2, 39), 4);
        assert_eq!(&buf[..4], b"ab39");
    }
}
