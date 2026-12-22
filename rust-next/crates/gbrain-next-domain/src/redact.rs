//! Pure-Rust secret, credential URL, and prompt-marker redaction.
//!
//! Normalizes control and invisible format characters ONCE BEFORE scanning secrets
//! using the exact same predicate as `inert_text`, eliminating post-redaction
//! reassembly bypasses while maintaining strict O(N) runtime with zero regex deps.

use std::borrow::Cow;

/// Maximum character length returned by `inert_text` (matches `MAX_INLINE` in `src/core/agent-output.ts`).
pub const MAX_INERT_TEXT_CHARS: usize = 2_000;

/// Redacts credential-bearing URLs (`scheme://userinfo@host`), libpq
/// `password=` / `sslpassword=` fields, JSON/header/camelCase secret keys,
/// bearer/basic authorization tokens, and common API token prefixes in strict O(N) time.
///
/// Strips C0/C1/DEL control chars, soft hyphen, and invisible Unicode format chars
/// BEFORE scanning so `inert_text` can never reassemble a split secret.
pub fn redact_secrets_and_urls(input: &str) -> String {
    let normalized = normalize_before_redact(input);
    let pass1 = redact_url_userinfo(normalized.as_ref());
    let pass2 = redact_bearer_tokens(pass1.as_ref());
    let pass3 = redact_basic_auth_tokens(pass2.as_ref());
    let pass4 = redact_kv_passwords(pass3.as_ref());
    redact_prefixed_secrets(pass4.as_ref()).into_owned()
}

/// Shared strip predicate used identically by `normalize_before_redact` and `inert_text`.
///
/// Preserves `\n`, `\r`, and `\t` (which `inert_text` maps to ASCII space `' '`),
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

fn normalize_before_redact(input: &str) -> Cow<'_, str> {
    let may_need_norm = input
        .bytes()
        .any(|b| b >= 0x7F || (b < 0x20 && !matches!(b, b'\n' | b'\r' | b'\t')));
    if !may_need_norm {
        return Cow::Borrowed(input);
    }
    let needs_norm = input.chars().any(|ch| {
        is_stripped_control_or_invisible(ch)
            || matches!(ch, '\u{2028}' | '\u{2029}' | '\u{FF3B}' | '\u{FF3D}')
    });
    if !needs_norm {
        return Cow::Borrowed(input);
    }
    let mut cleaned = String::with_capacity(input.len());
    for ch in input.chars() {
        if is_stripped_control_or_invisible(ch) {
            continue;
        }
        match ch {
            '\u{2028}' | '\u{2029}' => cleaned.push(' '),
            '\u{FF3B}' => cleaned.push('['),
            '\u{FF3D}' => cleaned.push(']'),
            c => cleaned.push(c),
        }
    }
    Cow::Owned(cleaned)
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum QuoteAction {
    /// Matching closing quote for this escaping depth (consume through the quote).
    CloseInclusive,
    /// Enclosing outer string closed earlier (stop before the backslash run / quote).
    CloseOuterExclusive,
    /// Escaped quote inside the string payload (keep scanning).
    InnerEscaped,
}

/// Classifies a run of `run_len` backslashes before `quote` inside a string
/// opened with `open_bs` backslashes (`0` for `"`, `1` for `\"`, `3` for `\\\"`, ...).
const fn classify_quote_run(open_bs: usize, run_len: usize) -> QuoteAction {
    if open_bs == 0 {
        return if run_len.is_multiple_of(2) {
            QuoteAction::CloseInclusive
        } else {
            QuoteAction::InnerEscaped
        };
    }
    if run_len < open_bs {
        return QuoteAction::CloseOuterExclusive;
    }
    if open_bs < 63 && (open_bs + 1).is_power_of_two() {
        let period = (open_bs + 1) * 2;
        if run_len % period == open_bs {
            QuoteAction::CloseInclusive
        } else if (run_len & open_bs) != open_bs {
            QuoteAction::CloseOuterExclusive
        } else {
            QuoteAction::InnerEscaped
        }
    } else if run_len == open_bs {
        QuoteAction::CloseInclusive
    } else {
        QuoteAction::InnerEscaped
    }
}

fn detect_opening_quote(prefix: &str) -> Option<(usize, u8)> {
    let bytes = prefix.as_bytes();
    let &last = bytes.last()?;
    if last != b'"' && last != b'\'' {
        return None;
    }
    let mut bs = 0_usize;
    let mut idx = bytes.len() - 1;
    while idx > 0 && bytes[idx - 1] == b'\\' {
        bs += 1;
        idx -= 1;
    }
    let open_bs = if bs.is_multiple_of(2) { 0 } else { bs };
    Some((open_bs, last))
}

fn redact_url_userinfo(input: &str) -> Cow<'_, str> {
    let Some(first_sep) = input.find("://") else {
        return Cow::Borrowed(input);
    };
    let mut out = String::with_capacity(input.len());
    let mut flushed = 0_usize;
    let mut next_sep = Some(first_sep);

    while let Some(sep) = next_sep {
        let before = &input[flushed..sep];
        let scheme_start_rel = before
            .char_indices()
            .rev()
            .find(|&(_, c)| !(c.is_ascii_alphanumeric() || c == '+' || c == '-' || c == '.'))
            .map_or(0, |(pos, ch)| pos + ch.len_utf8());
        let scheme = &before[scheme_start_rel..];
        let scheme_start_abs = flushed + scheme_start_rel;
        let after_scheme = sep + 3;
        let upcoming_sep = input[after_scheme..]
            .find("://")
            .map(|off| after_scheme + off);

        out.push_str(&input[flushed..after_scheme]);

        if scheme.is_empty() || !scheme.as_bytes()[0].is_ascii_alphabetic() {
            flushed = after_scheme;
            next_sep = upcoming_sep;
            continue;
        }

        let search_limit = if let Some(u) = upcoming_sep {
            let candidate = &input[after_scheme..u];
            let next_scheme_rel = candidate
                .char_indices()
                .rev()
                .find(|&(_, c)| !(c.is_ascii_alphanumeric() || c == '+' || c == '-' || c == '.'))
                .map_or(0, |(pos, ch)| pos + ch.len_utf8());
            if next_scheme_rel < candidate.len()
                && candidate.as_bytes()[next_scheme_rel].is_ascii_alphabetic()
            {
                after_scheme + next_scheme_rel
            } else {
                u
            }
        } else {
            input.len()
        };

        let closing_quote = detect_opening_quote(&input[..scheme_start_abs]);
        let rest = &input[after_scheme..search_limit];
        let bytes = rest.as_bytes();
        let mut idx = 0_usize;
        let mut last_at: Option<usize> = None;

        while idx < bytes.len() {
            let b = bytes[idx];
            if b == b'@' {
                last_at = Some(idx);
                idx += 1;
                continue;
            }
            if matches!(b, b'/' | b'?' | b'#') {
                break;
            }
            let ch = rest[idx..].chars().next().unwrap();
            if ch.is_whitespace() {
                break;
            }

            if let Some((open_bs, quote)) = closing_quote {
                if b == b'\\' {
                    let run_start = idx;
                    while idx < bytes.len() && bytes[idx] == b'\\' {
                        idx += 1;
                    }
                    let run_len = idx - run_start;
                    if idx < bytes.len() && bytes[idx] == quote {
                        match classify_quote_run(open_bs, run_len) {
                            QuoteAction::CloseInclusive | QuoteAction::CloseOuterExclusive => {
                                idx = run_start;
                                break;
                            }
                            QuoteAction::InnerEscaped => {
                                idx += 1;
                                continue;
                            }
                        }
                    }
                    continue;
                }
                if b == quote {
                    break;
                }
            } else if last_at.is_some() && matches!(b, b'"' | b'\'') {
                let next_stops = idx + 1 >= bytes.len()
                    || matches!(bytes[idx + 1], b',' | b'}' | b']' | b';' | b')' | b'>')
                    || rest[idx + 1..]
                        .chars()
                        .next()
                        .is_some_and(char::is_whitespace);
                if next_stops {
                    break;
                }
            }

            idx += ch.len_utf8();
        }

        if let Some(at_pos) = last_at {
            out.push_str("***@");
            out.push_str(&rest[at_pos + 1..idx]);
        } else {
            out.push_str(&rest[..idx]);
        }

        flushed = after_scheme + idx;
        next_sep = upcoming_sep;
    }

    out.push_str(&input[flushed..]);
    Cow::Owned(out)
}

fn next_char_cached(
    input: &str,
    needle: char,
    cache: &mut Option<usize>,
    cursor: usize,
) -> Option<usize> {
    let cached = (*cache)?;
    if cached >= cursor {
        return Some(cached);
    }
    if let Some(off) = input[cursor..].find(needle) {
        let abs = cursor + off;
        *cache = Some(abs);
        Some(abs)
    } else {
        *cache = None;
        None
    }
}

fn scan_quoted_or_escaped_token(
    input: &str,
    val_start: usize,
    unquoted_stop: impl Fn(char) -> bool,
) -> usize {
    let bytes = input.as_bytes();
    let mut start = val_start;
    if bytes[start] == b'<' && start + 1 < bytes.len() && bytes[start + 1] == b'/' {
        return val_start;
    }
    if matches!(bytes[start], b'<' | b'>' | b'|') {
        let mut probe = start;
        while probe < bytes.len() && matches!(bytes[probe], b'<' | b'>' | b'|') {
            probe += 1;
        }
        if probe < bytes.len() {
            let next_ch = input[probe..].chars().next().unwrap();
            if matches!(bytes[probe], b'\'' | b'"' | b'`' | b'\\') || !unquoted_stop(next_ch) {
                start = probe;
            } else {
                return val_start;
            }
        } else {
            return val_start;
        }
    }

    let is_opening_backtick = |bt_idx: usize| -> bool {
        bt_idx + 1 < bytes.len()
            && !matches!(
                bytes[bt_idx + 1],
                b',' | b';' | b')' | b'}' | b']' | b' ' | b'\t' | b'\r' | b'\n'
            )
    };

    if bytes[start] == b'`' {
        let mut bt_count = 0_usize;
        while start + bt_count < bytes.len() && bytes[start + bt_count] == b'`' {
            bt_count += 1;
        }
        if bt_count >= 2 {
            let after_open = start + bt_count;
            if after_open >= bytes.len()
                || matches!(
                    bytes[after_open],
                    b',' | b';' | b')' | b'}' | b']' | b' ' | b'\t' | b'\r' | b'\n'
                )
            {
                return val_start;
            }
            let mut idx = after_open;
            while idx < bytes.len() {
                if bytes[idx] == b'`' {
                    let run_start = idx;
                    while idx < bytes.len() && bytes[idx] == b'`' {
                        idx += 1;
                    }
                    if idx - run_start >= bt_count {
                        return run_start + bt_count;
                    }
                    continue;
                }
                idx += 1;
            }
            return bytes.len();
        }
    }

    let quoted_start = if matches!(bytes[start], b'\'' | b'"')
        || (bytes[start] == b'`' && is_opening_backtick(start))
    {
        Some((0_usize, bytes[start], start + 1))
    } else {
        let mut bs = 0_usize;
        while start + bs < bytes.len() && bytes[start + bs] == b'\\' {
            bs += 1;
        }
        if bs > 0 && start + bs < bytes.len() {
            let q = bytes[start + bs];
            if (!bs.is_multiple_of(2) && matches!(q, b'"' | b'\''))
                || (q == b'`' && is_opening_backtick(start + bs))
            {
                Some((bs, q, start + bs + 1))
            } else {
                None
            }
        } else {
            None
        }
    };

    if let Some((open_bs, quote, mut idx)) = quoted_start {
        while idx < bytes.len() {
            if bytes[idx] == b'\\' {
                let run_start = idx;
                while idx < bytes.len() && bytes[idx] == b'\\' {
                    idx += 1;
                }
                let run_len = idx - run_start;
                if idx < bytes.len() && bytes[idx] == quote {
                    match classify_quote_run(open_bs, run_len) {
                        QuoteAction::CloseInclusive => return idx + 1,
                        QuoteAction::CloseOuterExclusive => return run_start,
                        QuoteAction::InnerEscaped => {
                            idx += 1;
                            continue;
                        }
                    }
                }
                continue;
            }
            if bytes[idx] == quote {
                match classify_quote_run(open_bs, 0) {
                    QuoteAction::CloseInclusive => return idx + 1,
                    QuoteAction::CloseOuterExclusive => return idx,
                    QuoteAction::InnerEscaped => {
                        idx += 1;
                        continue;
                    }
                }
            }
            idx += 1;
        }
        return bytes.len();
    }

    let is_contextual_closer = |idx: usize, c: char| -> bool {
        let next_idx = idx + c.len_utf8();
        let next_char = input[next_idx..].chars().next();
        match c {
            '`' | '>' | '|' => next_char.is_none_or(&unquoted_stop),
            '<' => next_char.is_none_or(|nc| nc == '/' || unquoted_stop(nc)),
            _ => false,
        }
    };

    for (rel, c) in input[start..].char_indices() {
        let abs = start + rel;
        if unquoted_stop(c) || is_contextual_closer(abs, c) {
            return if rel == 0 { val_start } else { abs };
        }
    }
    bytes.len()
}

fn skip_whitespace_forward(input: &str, mut pos: usize) -> usize {
    while pos < input.len() {
        let ch = input[pos..].chars().next().unwrap();
        if !ch.is_whitespace() {
            break;
        }
        pos += ch.len_utf8();
    }
    pos
}

fn skip_whitespace_backward(input: &str, mut end: usize, floor: usize) -> usize {
    while end > floor {
        let ch = input[floor..end].chars().next_back().unwrap();
        if !ch.is_whitespace() {
            break;
        }
        end -= ch.len_utf8();
    }
    end
}

fn redact_kv_passwords(input: &str) -> Cow<'_, str> {
    const KEYS: &[&[u8]] = &[
        b"sslpassword",
        b"pgpassword",
        b"db_password",
        b"dbpassword",
        b"database_password",
        b"databasepassword",
        b"password",
        b"passwd",
        b"passphrase",
        b"pass_phrase",
        b"aws_secret_access_key",
        b"awssecretaccesskey",
        b"secret_access_key",
        b"secretaccesskey",
        b"secret_key",
        b"secretkey",
        b"access_key",
        b"accesskey",
        b"api_key",
        b"api-key",
        b"apikey",
        b"client_secret",
        b"clientsecret",
        b"secret",
        b"access_token",
        b"accesstoken",
        b"auth_token",
        b"authtoken",
        b"refresh_token",
        b"refreshtoken",
        b"session_token",
        b"sessiontoken",
        b"id_token",
        b"idtoken",
        b"token",
        b"secret-key",
        b"access-key",
        b"private_key",
        b"private-key",
        b"privatekey",
        b"signing_key",
        b"signing-key",
        b"signingkey",
        b"encryption_key",
        b"encryption-key",
        b"encryptionkey",
        b"auth_key",
        b"auth-key",
        b"authkey",
        b"service_key",
        b"service-key",
        b"servicekey",
        b"service_role_key",
        b"service-role-key",
        b"role_key",
        b"role-key",
        b"hmac_key",
        b"hmac-key",
        b"hmackey",
        b"client_key",
        b"client-key",
        b"clientkey",
        b"session_key",
        b"session-key",
        b"sessionkey",
        b"jwt_key",
        b"jwt-key",
        b"ssh_key",
        b"ssh-key",
        b"gbrain_backup_key",
        b"gbrain-backup-key",
        b"gbrainbackupkey",
        b"backup_key",
        b"backup-key",
        b"backupkey",
        b"aead_key",
        b"aead-key",
        b"aeadkey",
        b"master_key",
        b"master-key",
        b"masterkey",
        b"bearer",
    ];
    let bytes = input.as_bytes();
    let mut next_eq = input.find('=');
    let mut next_colon = input.find(':');
    if next_eq.is_none() && next_colon.is_none() {
        return Cow::Borrowed(input);
    }

    let mut out = String::new();
    let mut flushed = 0_usize;
    let mut scan_pos = 0_usize;

    while scan_pos < bytes.len() {
        let eq = next_char_cached(input, '=', &mut next_eq, scan_pos);
        let colon = next_char_cached(input, ':', &mut next_colon, scan_pos);
        let sep_idx = match (eq, colon) {
            (Some(a), Some(b)) => a.min(b),
            (Some(a), None) => a,
            (None, Some(b)) => b,
            (None, None) => break,
        };

        let mut key_end = skip_whitespace_backward(input, sep_idx, scan_pos);
        while key_end > scan_pos
            && matches!(
                bytes[key_end - 1],
                b'"' | b'\'' | b'`' | b'>' | b'|' | b'\\'
            )
        {
            key_end -= 1;
        }

        let matched_key = key_end > scan_pos
            && matches!(
                bytes[key_end - 1].to_ascii_lowercase(),
                b'd' | b'y' | b't' | b'n' | b'r' | b'e'
            )
            && KEYS.iter().any(|&key| {
                if key_end < scan_pos + key.len() {
                    return false;
                }
                let key_start = key_end - key.len();
                let boundary_ok = key_start == 0
                    || !bytes[key_start - 1].is_ascii_alphanumeric()
                    || (bytes[key_start - 1].is_ascii_lowercase()
                        && bytes[key_start].is_ascii_uppercase());
                boundary_ok && bytes[key_start..key_end].eq_ignore_ascii_case(key)
            })
            || (key_end >= scan_pos + 3
                && bytes[key_end - 3..key_end].eq_ignore_ascii_case(b"key")
                && (key_end == 3
                    || matches!(
                        bytes[key_end - 4],
                        b' ' | b'\t'
                            | b'\n'
                            | b'\r'
                            | b'"'
                            | b'\''
                            | b'`'
                            | b'{'
                            | b','
                            | b';'
                            | b'?'
                            | b'&'
                            | b'('
                            | b'['
                            | b'.'
                            | b'#'
                            | b'/'
                    )
                    || (matches!(bytes[key_end - 4], b'-' | b'_') && bytes[sep_idx] == b'=')));

        if !matched_key {
            scan_pos = sep_idx + 1;
            continue;
        }

        let after_sep =
            if bytes[sep_idx] == b'=' && sep_idx + 1 < bytes.len() && bytes[sep_idx + 1] == b'>' {
                sep_idx + 2
            } else {
                sep_idx + 1
            };
        let val_start = skip_whitespace_forward(input, after_sep);
        if val_start >= bytes.len() {
            break;
        }

        let val_end = scan_quoted_or_escaped_token(input, val_start, |c: char| {
            c.is_whitespace() || matches!(c, ',' | ';' | ')' | '}' | ']' | '&')
        });
        if val_end == val_start {
            scan_pos = sep_idx + 1;
            continue;
        }

        if out.is_empty() {
            out.reserve(input.len());
        }
        out.push_str(&input[flushed..val_start]);
        out.push_str("***");
        flushed = val_end;
        scan_pos = val_end;
    }

    if out.is_empty() {
        Cow::Borrowed(input)
    } else {
        out.push_str(&input[flushed..]);
        Cow::Owned(out)
    }
}

fn redact_bearer_tokens(input: &str) -> Cow<'_, str> {
    let bytes = input.as_bytes();
    let mut next_lower = input.find('b');
    let mut next_upper = input.find('B');
    if next_lower.is_none() && next_upper.is_none() {
        return Cow::Borrowed(input);
    }

    let mut out = String::new();
    let mut flushed = 0_usize;
    let mut scan_pos = 0_usize;

    while scan_pos < bytes.len() {
        let lo = next_char_cached(input, 'b', &mut next_lower, scan_pos);
        let hi = next_char_cached(input, 'B', &mut next_upper, scan_pos);
        let pos = match (lo, hi) {
            (Some(a), Some(b)) => a.min(b),
            (Some(a), None) => a,
            (None, Some(b)) => b,
            (None, None) => break,
        };

        if bytes.len() - pos < 6 || !bytes[pos..pos + 6].eq_ignore_ascii_case(b"bearer") {
            scan_pos = pos + 1;
            continue;
        }
        let boundary_ok = pos == 0
            || matches!(
                bytes[pos - 1],
                b'=' | b'"' | b'\'' | b':' | b'(' | b'{' | b'[' | b'`' | b'<' | b'>' | b'|'
            )
            || input[..pos]
                .chars()
                .next_back()
                .is_some_and(char::is_whitespace);
        if !boundary_ok {
            scan_pos = pos + 1;
            continue;
        }

        let mut after = pos + 6;
        let ws_after_bearer = skip_whitespace_forward(input, after);
        let saw_ws = ws_after_bearer > after;
        after = ws_after_bearer;
        let mut saw_sep = false;
        while after < bytes.len() && matches!(bytes[after], b':' | b'=') {
            saw_sep = true;
            let is_eq = bytes[after] == b'=';
            after += 1;
            if is_eq && after < bytes.len() && bytes[after] == b'>' {
                after += 1;
            }
        }
        let tok_start = skip_whitespace_forward(input, after);
        if (!saw_sep && !saw_ws) || tok_start >= bytes.len() {
            scan_pos = after;
            continue;
        }

        let tok_end = scan_quoted_or_escaped_token(input, tok_start, |c: char| {
            c.is_whitespace() || matches!(c, '"' | '\'' | ')' | '}' | ']' | ',' | ';' | '\\')
        });
        if tok_end == tok_start {
            scan_pos = tok_start + 1;
            continue;
        }

        if out.is_empty() {
            out.reserve(input.len());
        }
        out.push_str(&input[flushed..tok_start]);
        out.push_str("***");
        flushed = tok_end;
        scan_pos = tok_end;
    }

    if out.is_empty() {
        Cow::Borrowed(input)
    } else {
        out.push_str(&input[flushed..]);
        Cow::Owned(out)
    }
}

fn redact_basic_auth_tokens(input: &str) -> Cow<'_, str> {
    const AUTH_LEN: usize = 13;
    let bytes = input.as_bytes();
    let mut next_lower = input.find('a');
    let mut next_upper = input.find('A');
    if next_lower.is_none() && next_upper.is_none() {
        return Cow::Borrowed(input);
    }

    let mut out = String::new();
    let mut flushed = 0_usize;
    let mut scan_pos = 0_usize;

    while scan_pos < bytes.len() {
        let lo = next_char_cached(input, 'a', &mut next_lower, scan_pos);
        let hi = next_char_cached(input, 'A', &mut next_upper, scan_pos);
        let pos = match (lo, hi) {
            (Some(a), Some(b)) => a.min(b),
            (Some(a), None) => a,
            (None, Some(b)) => b,
            (None, None) => break,
        };

        if bytes.len() - pos < AUTH_LEN
            || !bytes[pos..pos + AUTH_LEN].eq_ignore_ascii_case(b"authorization")
        {
            scan_pos = pos + 1;
            continue;
        }
        let boundary_ok = pos == 0 || !bytes[pos - 1].is_ascii_alphanumeric();
        if !boundary_ok {
            scan_pos = pos + 1;
            continue;
        }

        let mut cur = pos + AUTH_LEN;
        while cur < bytes.len() && matches!(bytes[cur], b'\\' | b'"' | b'\'' | b'`' | b'>' | b'|') {
            cur += 1;
        }
        cur = skip_whitespace_forward(input, cur);
        if cur >= bytes.len() || !matches!(bytes[cur], b':' | b'=') {
            scan_pos = pos + AUTH_LEN;
            continue;
        }
        cur += 1;
        loop {
            cur = skip_whitespace_forward(input, cur);
            if cur < bytes.len()
                && matches!(bytes[cur], b'\\' | b'"' | b'\'' | b'`' | b'<' | b'>' | b'|')
            {
                cur += 1;
            } else {
                break;
            }
        }
        let scheme_len = if bytes.len() - cur >= 7
            && bytes[cur..cur + 7].eq_ignore_ascii_case(b"api-key")
        {
            7
        } else if bytes.len() - cur >= 6 && bytes[cur..cur + 6].eq_ignore_ascii_case(b"apikey") {
            6
        } else if bytes.len() - cur >= 5
            && (bytes[cur..cur + 5].eq_ignore_ascii_case(b"basic")
                || bytes[cur..cur + 5].eq_ignore_ascii_case(b"token"))
        {
            5
        } else {
            scan_pos = cur;
            continue;
        };
        cur += scheme_len;
        while cur < bytes.len() && matches!(bytes[cur], b'\\' | b'"' | b'\'' | b'`' | b'>' | b'|') {
            cur += 1;
        }
        let ws_after_scheme = skip_whitespace_forward(input, cur);
        let saw_ws = ws_after_scheme > cur;
        cur = ws_after_scheme;
        let mut saw_sep = false;
        while cur < bytes.len() && matches!(bytes[cur], b':' | b'=') {
            saw_sep = true;
            let is_eq = bytes[cur] == b'=';
            cur += 1;
            if is_eq && cur < bytes.len() && bytes[cur] == b'>' {
                cur += 1;
            }
        }
        let tok_start = skip_whitespace_forward(input, cur);
        if (!saw_sep && !saw_ws) || tok_start >= bytes.len() {
            scan_pos = cur;
            continue;
        }
        let tok_end = scan_quoted_or_escaped_token(input, tok_start, |c: char| {
            c.is_whitespace() || matches!(c, '"' | '\'' | ')' | '}' | ']' | ',' | ';' | '\\')
        });
        if tok_end == tok_start {
            scan_pos = tok_start + 1;
            continue;
        }
        if out.is_empty() {
            out.reserve(input.len());
        }
        out.push_str(&input[flushed..tok_start]);
        out.push_str("***");
        flushed = tok_end;
        scan_pos = tok_end;
    }

    if out.is_empty() {
        Cow::Borrowed(input)
    } else {
        out.push_str(&input[flushed..]);
        Cow::Owned(out)
    }
}

const fn is_inline_secret_delim(c: char) -> bool {
    matches!(
        c,
        '{' | '}'
            | '['
            | ']'
            | '&'
            | '?'
            | ':'
            | '='
            | '"'
            | '\''
            | '('
            | ')'
            | ','
            | ';'
            | '\\'
            | '/'
            | '`'
            | '<'
            | '>'
            | '|'
    )
}

fn redact_prefixed_secrets(input: &str) -> Cow<'_, str> {
    const PREFIXES: &[&str] = &[
        "sk-",
        "sk_live_",
        "sk_test_",
        "pa-",
        "ghp_",
        "ghp-",
        "gho_",
        "ghs_",
        "github_pat_",
        "gbrain_",
        "xoxb-",
        "xoxp-",
        "AIza",
        "eyJ",
    ];
    let bytes = input.as_bytes();
    let mut next_pos: [Option<usize>; PREFIXES.len()] =
        std::array::from_fn(|i| input.find(PREFIXES[i]));
    if next_pos.iter().all(Option::is_none) {
        return Cow::Borrowed(input);
    }

    let mut out = String::new();
    let mut flushed = 0_usize;
    let mut scan_pos = 0_usize;

    while scan_pos < bytes.len() {
        let mut best: Option<(usize, usize)> = None;
        for (i, &prefix) in PREFIXES.iter().enumerate() {
            let Some(cached) = next_pos[i] else {
                continue;
            };
            let pos = if cached < scan_pos {
                if let Some(off) = input[scan_pos..].find(prefix) {
                    let abs = scan_pos + off;
                    next_pos[i] = Some(abs);
                    abs
                } else {
                    next_pos[i] = None;
                    continue;
                }
            } else {
                cached
            };
            let len = prefix.len();
            match best {
                None => best = Some((pos, len)),
                Some((bpos, blen)) if pos < bpos || (pos == bpos && len > blen) => {
                    best = Some((pos, len));
                }
                _ => {}
            }
        }
        let Some((pos, prefix_len)) = best else {
            break;
        };

        let boundary_ok = pos == 0
            || input[..pos]
                .chars()
                .next_back()
                .is_some_and(|c| c.is_whitespace() || is_inline_secret_delim(c));
        if !boundary_ok {
            scan_pos = pos + prefix_len;
            continue;
        }

        let is_eyj = bytes[pos..].starts_with(b"eyJ");
        let tok_end = input[pos + prefix_len..]
            .find(|c: char| {
                c.is_whitespace() || (is_inline_secret_delim(c) && !(is_eyj && c == '/'))
            })
            .map_or(bytes.len(), |off| pos + prefix_len + off);

        if tok_end - pos < 12 {
            scan_pos = tok_end;
            continue;
        }

        if out.is_empty() {
            out.reserve(input.len());
        }
        out.push_str(&input[flushed..pos]);
        out.push_str("***");
        flushed = tok_end;
        scan_pos = tok_end;
    }

    if out.is_empty() {
        Cow::Borrowed(input)
    } else {
        out.push_str(&input[flushed..]);
        Cow::Owned(out)
    }
}
