//! Which files are pages.

pub use gbrain_records::slug::{slug, without_ending};

/// Notes for whoever works on the folder, unless their fields make them a page.
pub fn is_note(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    matches!(
        name,
        "schema.md" | "index.md" | "log.md" | "README.md" | "RESOLVER.md"
    ) || matches!(path, "AGENTS.md" | "CLAUDE.md")
}
pub fn is_page(path: &str) -> bool {
    let odd = |c: char| matches!(c, '[' | ']') || c.is_control();
    let skipped = |part: &str| {
        part.starts_with('.')
            || part.ends_with(".raw")
            || matches!(part, "node_modules" | "vendor" | "dist" | "build" | "venv")
    };
    let mut folders = path.split('/').rev().skip(1);
    without_ending(path).is_some()
        && !path.contains(odd)
        && !path.split('/').any(|p| p.starts_with('.'))
        && !folders.any(skipped)
        && !(path.starts_with("atoms/") && path.split('/').any(|p| p.starts_with('_')))
        && !(is_note(path) && !path.contains('/'))
        && !slug(path).is_empty()
}
