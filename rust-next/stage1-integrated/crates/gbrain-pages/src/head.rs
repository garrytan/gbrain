//! The fields at the top of a file.

use crate::text::{lines, trim};
use saphyr_parser::{Event, Parser, ScalarStyle, Tag};
use serde_json::{Map, Number, Value};
use std::borrow::Cow;
use std::collections::HashMap;
use std::ops::Range;

/// More would be read back from the store by nobody: `serde_json` stops at 128.
const DEEPEST: usize = 64;
/// How much longer than its text a head can get by repeating parts of itself.
const REPEATED_MOST: usize = 65_536;

/// Where a file's fields are.
pub struct Fields {
    pub json: bool,
    pub at: Range<usize>,
    /// Where the text below them begins.
    pub body: usize,
}
/// `None` if the file has none, also if it only looks like it.
pub fn fields(file: &str) -> Option<Fields> {
    let text = file.strip_prefix('\u{feff}').unwrap_or(file);
    let b = block(text).ok()??;
    let mark = file.len() - text.len();
    let is_text = split(text).is_ok_and(|(_, body)| body.len() == text.len());
    (!is_text).then(|| Fields {
        json: b.json,
        at: b.at.start + mark..b.at.end + mark,
        body: b.body + mark,
    })
}
fn block(text: &str) -> Result<Option<Fields>, String> {
    let mut all =
        lines(text).skip_while(|(_, l)| l.trim_matches([' ', '\t', '\r', '\n']).is_empty());
    let Some((at, first)) = all.next() else {
        return Ok(None);
    };
    let Some(language) = first.strip_prefix("---").map(|l| trim(l).to_lowercase()) else {
        return Ok(None);
    };
    if language.starts_with('-') || language.ends_with("---") {
        return Ok(None);
    }
    if !matches!(&*language, "" | "yaml" | "yml" | "json") {
        return Err(format!(
            "its fields are in {language:?}, and only YAML and JSON can be read"
        ));
    }
    let from = at + first.len();
    let Some((end, last)) = all.find(|(_, l)| l.trim_end_matches([' ', '\t', '\r', '\n']) == "---")
    else {
        // Nobody knows where they end. That it's private must not get lost.
        return if lines(text).any(|(_, l)| is_mark(l)) {
            Err("the --- line after its fields is missing".into())
        } else {
            Ok(None)
        };
    };
    Ok(Some(Fields {
        json: language == "json",
        at: from..end,
        body: end + last.len(),
    }))
}
pub fn is_mark(line: &str) -> bool {
    let key = line
        .split_once(':')
        .map(|(k, _)| trim(k).trim_matches(['"', '\'']));
    key.is_some_and(|k| k.eq_ignore_ascii_case("visibility") || k == crate::READERS)
}

/// The fields of a file and the text below them.
pub fn split(text: &str) -> Result<(Map<String, Value>, &str), String> {
    let Some(b) = block(text)? else {
        return Ok((Map::new(), text));
    };
    let (fields, body) = (&text[b.at], &text[b.body..]);
    let read = if b.json {
        serde_json::from_str(fields).map_err(|e| format!("its fields can't be read: {e}"))
    } else {
        let fields = quoted(fields);
        yaml(&fields).or_else(|why| yaml(&repaired(&fields)).map_err(|_| why))
    };
    let all = match read {
        Ok(Value::Object(all)) => Ok(all),
        Ok(Value::Null) => Ok(Map::new()),
        Ok(_) => Err("its fields aren't fields".into()),
        Err(why) => Err(why),
    };
    match all {
        Ok(all) if all.values().any(|v| deeper_than(v, DEEPEST)) => {
            Err("its fields are nested too deep".into())
        }
        Ok(all) => Ok((all, body)),
        // Two lines across the page with a saying between them are no fields.
        Err(_) if !fields.lines().any(is_field) => Ok((Map::new(), text)),
        Err(why) => Err(why),
    }
}
/// The same text with `visibility: private` in its head. All else stays as it is written.
pub fn marked_private(text: &str) -> Result<String, String> {
    const MARK: &str = "visibility: private";
    let (mut fields, body) = split(text)?;
    let end = if text
        .lines()
        .next()
        .is_some_and(|l| text[l.len()..].starts_with("\r\n"))
    {
        "\r\n"
    } else {
        "\n"
    };
    let new = match block(text)? {
        Some(b) if body.len() < text.len() => {
            let from = b.at.start;
            let mark = format!("{MARK}{end}");
            let had = lines(&text[b.at]).find(|(_, l)| l.starts_with("visibility:"));
            let (at, long) = had.map_or((from, 0), |(at, l)| (from + at, l.len()));
            [&text[..at], &mark, &text[at + long..]].concat()
        }
        _ => format!("---{end}{MARK}{end}---{end}{text}"),
    };
    fields.insert("visibility".into(), "private".into());
    match split(&new) {
        Ok(now) if now == (fields, body) => Ok(new),
        _ => Err("nothing can be added to its fields without changing them".into()),
    }
}
fn is_field(line: &str) -> bool {
    let line = trim(line);
    let quoted = line
        .strip_prefix(['"', '\''])
        .and_then(|l| l.split_once(['"', '\'']))
        .map(|(_, rest)| rest);
    let name = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-');
    let bare = line
        .starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        .then(|| line.trim_start_matches(name));
    quoted
        .or(bare)
        .is_some_and(|rest| trim(rest).starts_with(':') || rest.trim_start().starts_with(':'))
}
fn deeper_than(v: &Value, most: usize) -> bool {
    match v {
        Value::Array(a) => most == 0 || a.iter().any(|v| deeper_than(v, most - 1)),
        Value::Object(o) => most == 0 || o.values().any(|v| deeper_than(v, most - 1)),
        _ => false,
    }
}
/// The `title:` of a second head that a save has put below the first by mistake.
pub fn title_below(body: &str) -> Option<String> {
    let fields = &body[block(body).ok()??.at];
    let value = fields.lines().find_map(|l| {
        l.strip_prefix("title:")
            .filter(|v| v.starts_with([' ', '\t']))
            .map(trim)
    })?;
    let bare = ['"', '\'']
        .iter()
        .find_map(|q| value.strip_prefix(*q)?.strip_suffix(*q));
    Some(trim(bare.unwrap_or(value)).to_string()).filter(|t| !t.is_empty())
}

/// `subject: Re: lunch` isn't YAML, and people write it all the time.
fn quoted(fields: &str) -> String {
    let one = |line: &str| {
        let bare = line.trim_end_matches(['\n', '\r']);
        let name = |c: char| c.is_ascii_alphanumeric() || c == '_';
        let (key, value) = bare.split_once(':')?;
        let is_key = key.chars().all(name)
            && !key.starts_with(|c: char| c.is_ascii_digit())
            && !key.is_empty();
        let text = value.trim_start_matches([' ', '\t']);
        let is_odd = is_key
            && text.len() < value.len()
            && !text.is_empty()
            && !text.starts_with(['\'', '"', '[', '{', '|', '>']);
        (is_odd && (text.contains(": ") || text.ends_with(':'))).then(|| {
            let text = text.replace('\\', "\\\\").replace('"', "\\\"");
            format!("{key}: \"{text}\"{}", &line[bare.len()..])
        })
    };
    let mut out = String::with_capacity(fields.len());
    for (_, line) in lines(fields) {
        out += &one(line).map_or(Cow::Borrowed(line), Cow::Owned);
    }
    out
}

/// Lines such as `title: @home`, `title: [Draft] Plan` and `in-reply-to: Re: budget` in fields that are no YAML, by the rules of
/// src/core/frontmatter-recovery.ts. One that says who may read the page is never guessed.
fn repaired(fields: &str) -> String {
    let all: Vec<&str> = lines(fields).map(|(_, l)| l).collect();
    let mut out = String::with_capacity(fields.len());
    for (i, line) in all.iter().enumerate() {
        let more = all[i + 1..].iter().take_while(|l| key_of(l).is_none());
        let is_alone = more.clone().all(|l| trim(l).is_empty());
        let text = key_of(line).filter(|(key, _)| is_alone && !NEVER_GUESSED.contains(key));
        match text.and_then(|(key, value)| Some((key, meant(key, value)?))) {
            Some((key, value)) => {
                out += &format!("{key}: {}", Value::from(value));
                out += &line[line.trim_end_matches(['\n', '\r']).len()..];
            }
            None => out += line,
        }
    }
    out
}
const NEVER_GUESSED: [&str; 12] = [
    "visibility",
    "derived_from",
    "source_slug",
    "synthesized_by",
    "concepts",
    "captured_via",
    "event",
    "pinned_question",
    "access",
    "confidentiality",
    "readable_by",
    "trust_tier",
];
fn key_of(line: &str) -> Option<(&str, &str)> {
    let (key, value) = line.split_once(':')?;
    let key = key.trim_end_matches([' ', '\t']);
    let name = |c: char| c.is_alphanumeric() || matches!(c, '_' | '.' | '-' | ' ') || !c.is_ascii();
    let is_key = key.starts_with(|c: char| c.is_alphabetic() || c == '_') && key.chars().all(name);
    let is_apart = value.is_empty() || value.starts_with([' ', '\t', '\r', '\n']);
    (is_key && is_apart).then(|| (key, trim(value)))
}
/// What somebody meant with a value that isn't YAML, if there is no doubt about it.
fn meant<'a>(key: &str, value: &'a str) -> Option<&'a str> {
    if value.is_empty() || yaml(&format!("{key}: {value}")).is_ok() {
        return None;
    }
    match value.chars().next()? {
        q @ ('"' | '\'') => {
            let inner = value[1..].strip_suffix(q).filter(|inner| {
                let mut before = ' ';
                inner.chars().any(|c| {
                    let is_end = c == q && (q == '\'' || before != '\\');
                    before = c;
                    is_end
                })
            });
            Some(inner.unwrap_or(value))
        }
        '[' | '{' => is_closed(value).then_some(value),
        '@' | '`' | '%' => Some(value),
        _ => (value.contains(": ") || value.ends_with(':')).then_some(value),
    }
}
/// `[Draft] Plan` and `{{name}}`, but not a list or fields that somebody didn't finish.
fn is_closed(value: &str) -> bool {
    let (mut open, mut end, mut quote) = (Vec::new(), None, None);
    let (mut before, mut skip) = (' ', false);
    for (at, c) in value.char_indices() {
        let was = std::mem::replace(&mut before, c);
        if std::mem::take(&mut skip) {
            continue;
        }
        if let Some(q) = quote {
            let is_double = q == '\'' && c == q && value[at + 1..].starts_with(q);
            skip = is_double || (q == '"' && c == '\\');
            if c == q && !skip {
                quote = None;
            }
            continue;
        }
        match c {
            '#' if matches!(was, ' ' | '\t') => {
                if !open.is_empty() {
                    return false;
                }
                break;
            }
            '"' | '\'' if !open.is_empty() && (was.is_whitespace() || ",:[{".contains(was)) => {
                quote = Some(c);
            }
            '{' => open.push('}'),
            '[' => open.push(']'),
            '}' | ']' => {
                if open.pop() != Some(c) {
                    return false;
                }
                if open.is_empty() && end.is_none() {
                    end = Some(at + 1);
                }
            }
            _ => {}
        }
    }
    let Some(rest) = end
        .filter(|_| quote.is_none() && open.is_empty())
        .map(|at| &value[at..])
    else {
        return false;
    };
    let is_note =
        rest.starts_with([' ', '\t']) && rest.trim_start_matches([' ', '\t']).starts_with('#');
    let is_template = value.starts_with('{') && value[1..].starts_with(['@', '#', '%', '!', '{']);
    !is_note && (!trim(rest).is_empty() || is_template)
}

struct Yaml<'a, I: saphyr_parser::Input> {
    events: Parser<'a, I>,
    /// What an anchor stands for, and how long that is.
    named: HashMap<usize, (Value, usize)>,
    left: usize,
}
/// By the same rules as today, except that a date stays as it was written.
fn yaml(text: &str) -> Result<Value, String> {
    let mut y = Yaml {
        events: Parser::new_from_str(text),
        named: HashMap::new(),
        left: text.len() + REPEATED_MOST,
    };
    let mut out = None;
    loop {
        match y.next()? {
            Event::StreamEnd => return Ok(out.unwrap_or_default()),
            Event::StreamStart | Event::DocumentStart(_) | Event::DocumentEnd | Event::Nothing => {}
            _ if out.is_some() => return Err("its fields are more than one YAML document".into()),
            e => out = Some(y.value(e, DEEPEST)?.0),
        }
    }
}
impl<'a, I: saphyr_parser::Input> Yaml<'a, I> {
    fn next(&mut self) -> Result<Event<'a>, String> {
        match self.events.next_event() {
            None => Ok(Event::StreamEnd),
            Some(Ok((e, _))) => Ok(e),
            // The parser's words can hold the text itself, which may be private.
            Some(Err(e)) => Err(format!(
                "its fields can't be read at line {}",
                e.marker().line() + 1
            )),
        }
    }
    /// And how long it is.
    fn value(&mut self, e: Event<'a>, deep: usize) -> Result<(Value, usize), String> {
        if deep == 0 {
            return Err("its fields are nested too deep".into());
        }
        let (name, out) = match e {
            Event::Alias(n) => {
                let Some((value, long)) = self.named.get(&n).filter(|(_, long)| *long <= self.left)
                else {
                    return Err("its fields repeat themselves too often".into());
                };
                self.left -= long;
                return Ok((value.clone(), *long));
            }
            Event::Scalar(text, style, name, tag) => {
                let long = text.len() + 1;
                (name, (scalar(&text, style, tag.as_deref())?, long))
            }
            Event::SequenceStart(name, tag) => {
                known(tag.as_deref(), "seq")?;
                let (mut all, mut long) = (Vec::new(), 1);
                loop {
                    match self.next()? {
                        Event::SequenceEnd => break,
                        e => {
                            let (v, n) = self.value(e, deep - 1)?;
                            all.push(v);
                            long += n;
                        }
                    }
                }
                (name, (Value::Array(all), long))
            }
            Event::MappingStart(name, tag) => {
                known(tag.as_deref(), "map")?;
                (name, self.fields(deep)?)
            }
            _ => return Err("its fields can't be read".into()),
        };
        if name != 0 {
            self.named.insert(name, out.clone());
        }
        Ok(out)
    }
    fn fields(&mut self, deep: usize) -> Result<(Value, usize), String> {
        let (mut all, mut more, mut long) = (Map::new(), Vec::new(), 1);
        loop {
            let e = self.next()?;
            if matches!(e, Event::MappingEnd) {
                break;
            }
            let takes_over =
                matches!(&e, Event::Scalar(k, ScalarStyle::Plain, _, None) if k == "<<");
            let (key, n) = self.value(e, deep - 1)?;
            let next = self.next()?;
            let (value, m) = self.value(next, deep - 1)?;
            long += n + m;
            let key = match key {
                _ if takes_over => {
                    more.push(value);
                    continue;
                }
                Value::String(k) => k,
                Value::Array(_) | Value::Object(_) => {
                    return Err("a field's name isn't text".into());
                }
                k => k.to_string(),
            };
            if all.insert(key.clone(), value).is_some() {
                return Err(format!("it has the field {key:?} twice"));
            }
        }
        for m in more {
            for m in if let Value::Array(a) = m { a } else { vec![m] } {
                let Value::Object(m) = m else {
                    return Err("<< needs fields to take over".into());
                };
                for (k, v) in m {
                    all.entry(k).or_insert(v);
                }
            }
        }
        Ok((Value::Object(all), long))
    }
}
/// Another tag would mean a value that JSON doesn't have.
fn known(tag: Option<&Tag>, usual: &str) -> Result<(), String> {
    match tag {
        Some(t) if !(t.is_yaml_core_schema() && t.suffix == usual) => {
            Err("a field has a tag that isn't known".into())
        }
        _ => Ok(()),
    }
}
fn scalar(text: &str, style: ScalarStyle, tag: Option<&Tag>) -> Result<Value, String> {
    let string = || Value::String(text.replace('\0', ""));
    let plain = match tag {
        None => style == ScalarStyle::Plain,
        Some(t)
            if t.is_yaml_core_schema()
                && matches!(&*t.suffix, "int" | "float" | "bool" | "null" | "timestamp") =>
        {
            true
        }
        Some(t) => return known(Some(t), "str").map(|()| string()),
    };
    if !plain {
        return Ok(string());
    }
    Ok(match text {
        "" | "~" | "null" | "Null" | "NULL" => Value::Null,
        "true" | "True" | "TRUE" => true.into(),
        "false" | "False" | "FALSE" => false.into(),
        _ => number(text).unwrap_or_else(string),
    })
}
/// `None` if it isn't one, or is too long to be exact, like the number of a message in a chat.
fn number(text: &str) -> Option<Value> {
    const EXACT: i64 = (1 << 53) - 1;
    let (minus, digits) = text.strip_prefix('-').map_or_else(
        || (false, text.strip_prefix('+').unwrap_or(text)),
        |d| (true, d),
    );
    let whole = |digits: &str, base: u32| {
        if !digits.chars().all(|c| c.is_digit(base)) {
            return None;
        }
        let n = i64::from_str_radix(digits, base)
            .ok()
            .filter(|n| *n <= EXACT)?;
        Some(Value::from(if minus { -n } else { n }))
    };
    for (mark, base) in [("0b", 2), ("0o", 8), ("0x", 16)] {
        if let Some(digits) = digits.strip_prefix(mark) {
            return whole(digits, base);
        }
    }
    if digits.bytes().all(|b| b.is_ascii_digit()) {
        return whole(digits, 10);
    }
    if matches!(&*digits.to_lowercase(), ".inf" | ".nan") {
        return Some(Value::Null);
    }
    let (front, power) = digits.split_once(['e', 'E']).unwrap_or((digits, "0"));
    let (a, b) = front.split_once('.').unwrap_or((front, ""));
    let all = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
    let power = power.strip_prefix(['+', '-']).unwrap_or(power);
    // `.5` can't have a sign.
    let is_one = all(a)
        && all(b)
        && all(power)
        && !power.is_empty()
        && (!a.is_empty() || !b.is_empty() && digits == text);
    let n: f64 = text
        .parse()
        .ok()
        .filter(|n: &f64| is_one && n.is_finite())?;
    #[allow(clippy::cast_possible_truncation, clippy::cast_precision_loss)]
    if n.fract() == 0.0 && n.abs() <= EXACT as f64 {
        return Some((n as i64).into());
    }
    Number::from_f64(n).map(Value::Number)
}
