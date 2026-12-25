//! How far a text is trusted, by who wrote it. The names are those of today's `src/core/trust/tier.ts`.

const FROM_LEAST: [&str; 6] = [
    "external_untrusted",
    "unknown",
    "agent_written",
    "tool_observed",
    "operator_curated",
    "user_confirmed",
];
/// What the owner said himself, or has confirmed.
pub const USER: &str = "user_confirmed";
/// What the owner's own files are, unless something says less.
pub const OWN: &str = "operator_curated";

pub fn is_known(name: &str) -> bool {
    FROM_LEAST.contains(&name)
}
/// The one that is trusted less. A name that isn't known says nothing.
pub fn lower<'a>(a: &'a str, b: &'a str) -> &'a str {
    let rank = |t: &str| FROM_LEAST.iter().position(|x| *x == t).unwrap_or(1);
    if rank(b) < rank(a) { b } else { a }
}
