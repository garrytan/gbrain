//! Keeps text from outside from forging or closing a `GBrain` agent block.

/// Maximum character length returned by `inert_text` (matches `MAX_INLINE` in `src/core/agent-output.ts`).
pub const MAX_INERT_TEXT_CHARS: usize = 2_000;

/// Keeps `\n`, `\r`, and `\t` (which `inert_text` maps to ASCII space `' '`),
/// and strips all other control characters (C0, DEL `0x7F`, C1 `U+0080..=U+009F`),
/// soft hyphen `U+00AD`, and zero-width / bidi / format characters.
const fn is_stripped_control_or_invisible(ch: char) -> bool {
    match ch {
        '\n' | '\r' | '\t' => false,
        '\u{00AD}'
        | '\u{200B}'..='\u{200F}'
        | '\u{202A}'..='\u{202E}'
        | '\u{2060}'..='\u{206F}'
        | '\u{FEFF}' => true,
        c => c.is_control(),
    }
}

/// Neutralizes control characters, newlines, Unicode line separators, and
/// `GBrain` agent-protocol markers (case-insensitively) and clamps length to
/// `MAX_INERT_TEXT_CHARS` so untrusted text cannot forge or close an agent block.
pub fn inert_text(input: &str) -> String {
    let mut flat = String::with_capacity(input.len().min(MAX_INERT_TEXT_CHARS));
    for ch in input.chars() {
        if is_stripped_control_or_invisible(ch) {
            continue;
        }
        match ch {
            '\n' | '\r' | '\t' | '\u{2028}' | '\u{2029}' => flat.push(' '),
            '\u{FF3B}' => flat.push('['),
            '\u{FF3D}' => flat.push(']'),
            c => flat.push(c),
        }
    }

    let neutralized = neutralize_agent_markers(&flat);
    if neutralized.chars().count() > MAX_INERT_TEXT_CHARS {
        let mut clamped: String = neutralized
            .chars()
            .take(MAX_INERT_TEXT_CHARS.saturating_sub(1))
            .collect();
        clamped.push('\u{2026}');
        clamped
    } else {
        neutralized
    }
}

fn neutralize_agent_markers(input: &str) -> String {
    const MARKERS: &[&str] = &["agent", "show user", "gbrain notice", "gbrain degraded"];
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0_usize;

    while i < bytes.len() {
        if bytes[i] == b'[' {
            let after_bracket = i + 1;
            let body_start = if after_bracket < bytes.len() && bytes[after_bracket] == b'/' {
                after_bracket + 1
            } else {
                after_bracket
            };
            let rest = &input[body_start..];
            let matched = MARKERS.iter().any(|m| {
                rest.len() >= m.len()
                    && rest.is_char_boundary(m.len())
                    && rest[..m.len()].eq_ignore_ascii_case(m)
            });
            if matched {
                out.push('(');
                i += 1;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}
