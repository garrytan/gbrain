#!/usr/bin/env python3
"""Check protected documentation bytes, tested prompt fences, local links and anchors."""
import functools
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import urllib.parse

ROOT = Path(__file__).resolve().parent.parent
MANIFEST = ROOT / "docs/benchmarks/2026-09-09-retrieval-refresh/documentation-integrity.json"


@functools.cache
def tracked_paths():
    out = subprocess.run(["git", "ls-files", "-z"], cwd=ROOT, check=True, capture_output=True, text=True).stdout
    files = [f for f in out.split("\0") if f]
    return set(files) | {p.as_posix() for f in files for p in Path(f).parents}


def present(destination):
    return destination.exists() or (destination.is_relative_to(ROOT) and destination.relative_to(ROOT).as_posix() in tracked_paths())


def anchors(text):
    text = re.sub(r"```.*?```", "", text, flags=re.S)
    counts = {}
    found = set(re.findall(r"<a\s+(?:[^>]*?)(?:id|name)=[\"']([^\"']+)", text))
    for title in re.findall(r"^#{1,6}\s+(.+?)\s*#*$", text, re.M):
        title = re.sub(r"\[([^]]+)\]\([^)]+\)", r"\1", title)
        title = re.sub(r"<[^>]*>", "", title).lower()
        slug = re.sub(r"[^\w\-\s]", "", title).replace(" ", "-")
        count = counts.get(slug, 0)
        counts[slug] = count + 1
        found.add(slug + ("-" + str(count) if count else ""))
    return found


def candidate_references(root=ROOT):
    # The situation-recall candidate is the memory-cue build, installed as
    # the gbrain-cues alias since 2026-09-29; `gbrain` is the product pin,
    # checked by product_pin_references.
    pin = json.loads((root / "package.json").read_text())["dependencies"]["gbrain-cues"]
    match = re.fullmatch(r"github:garrytan/gbrain#([a-f0-9]{40})", pin)
    if not match:
        return [["package.json", "Current candidate must have an exact 40-character Git pin"]]
    sha = match.group(1)
    errors = []
    markers = {
        "CHANGELOG.md": [r"Pin the candidate product to `([^`]+)`"],
        "eval/RUNBOOK.md": [r"The declared candidate is `([^`]+)`"],
        "docs/benchmarks/2026-09-23-situation-recall-protocol.md": [
            r"The declared dependency now pins candidate `([^`]+)`",
            r"\| Declared candidate C0/C1 \| `([^`]+)`",
        ],
    }
    for file, patterns in markers.items():
        text = (root / file).read_text()
        for pattern in patterns:
            reference = re.search(pattern, text)
            if not reference or reference.group(1) != sha:
                errors.append([file, "Current candidate reference differs from package.json pin"])
    lock = re.search(r'"gbrain-cues"\s*:\s*"([^\"]+)"', (root / "bun.lock").read_text())
    if not lock or lock.group(1) != pin:
        errors.append(["bun.lock", "Declared candidate differs from package.json pin"])
    files = [root / file for file in ["package.json", "bun.lock", *markers]]
    files += list((root / "eval/runner").rglob("*.ts"))
    files += list((root / "test/eval").rglob("*.ts"))
    for path in files:
        for reference in re.findall(r"\b" + re.escape(sha[:7]) + r"[a-f0-9]*\b", path.read_text(), re.I):
            if not sha.startswith(reference):
                errors.append([str(path.relative_to(root)), reference, "Malformed current-candidate reference"])
    return errors


# The one page that names the product pin; every other page links to it (CLAUDE.md, "Shape of a top-level document").
# eval/runner/gbrain-pin.ts rewrites this sentence when it moves the pin.
PRODUCT_PIN_SENTENCES = {
    "docs/gbrain-under-test.md": [
        r"This repository installs gbrain v(?P<version>[\d.]+) \(\[`(?P<sha>[a-f0-9]{7,40})`\]\(https://github\.com/garrytan/gbrain/tree/(?P<full>[a-f0-9]{40})\)\)",
    ],
}


def product_pin_references(root=ROOT):
    """The `gbrain` product pin: bun.lock and the pin sentence agree with package.json, and the sentence names the installed release."""
    pin = json.loads((root / "package.json").read_text())["dependencies"]["gbrain"]
    match = re.fullmatch(r"github:garrytan/gbrain#([a-f0-9]{40})", pin)
    if not match:
        return [["package.json", "Product pin must have an exact 40-character Git pin"]]
    sha = match.group(1)
    errors = []
    lock = re.search(r'"gbrain"\s*:\s*"([^"]+)"', (root / "bun.lock").read_text())
    if not lock or lock.group(1) != pin:
        errors.append(["bun.lock", "Declared product pin differs from package.json pin"])
    versions = {}
    for file, patterns in PRODUCT_PIN_SENTENCES.items():
        text = re.sub(r"\s+", " ", (root / file).read_text())
        for pattern in patterns:
            reference = re.search(pattern, text)
            if not reference:
                errors.append([file, "Product pin sentence missing: " + pattern])
            elif not sha.startswith(reference.group("sha")) or reference.groupdict().get("full", sha) != sha:
                errors.append([file, reference.group(0), "Product pin reference differs from package.json pin"])
            else:
                versions.setdefault(reference.group("version"), []).append(file)
    installed = root / "node_modules" / "gbrain" / "package.json"
    if installed.exists():
        version = json.loads(installed.read_text())["version"]
        stale = sorted(f for v, files in versions.items() if v != version for f in files)
        if stale:
            errors.append([", ".join(stale), "Product pin sentences name a release other than the installed gbrain v" + version + " (run bun install if package.json moved)"])
    return errors


SCOREBOARD_PUBLICATION = "docs/benchmarks/2026-10-06-scoreboard/publication.json"
SCOREBOARD_RENDER = "docs/benchmarks/2026-10-06-scoreboard/scoreboard.md"
SCOREBOARD_REPORT = "docs/benchmarks/2026-10-06-scoreboard-report.md"
SCOREBOARD_BEGIN = "<!-- scoreboard:headline:begin -->"
SCOREBOARD_END = "<!-- scoreboard:headline:end -->"


def scoreboard_publication_reference(root=ROOT):
    """Verify the published October 2026 scoreboard provenance. When README.md embeds the generated scoreboard block
    between SCOREBOARD_BEGIN and SCOREBOARD_END, check the paragraph above it against publication.json's commit and
    the rendered figures. Once the frozen October block is archived out of README.md, verify that scoreboard.md and
    any archived render target stay intact, that README's archived scoreboard prose paragraph links scoreboard.md,
    cites publication.json's commit and quotes only figures present in scoreboard.md or its linked sources, and that
    scoreboard-report.md's provenance table matches publication.json's commit."""
    pub_doc = json.loads((root / SCOREBOARD_PUBLICATION).read_text())
    published = pub_doc.get("published")
    if not isinstance(published, dict):
        return [[SCOREBOARD_PUBLICATION, "published is not an object, so the publication commit cannot be read"]]
    if "commit" not in published:
        return [[SCOREBOARD_PUBLICATION, "published has no commit; a publication pending its commit records null"]]
    commit = published["commit"]
    if commit is None:
        return []
    if not isinstance(commit, str):
        return [[SCOREBOARD_PUBLICATION, "published.commit is " + json.dumps(commit) + ", not a commit or null"]]
    readme = (root / "README.md").read_text()
    has_begin = SCOREBOARD_BEGIN in readme
    has_end = SCOREBOARD_END in readme
    if has_begin != has_end:
        if not has_begin:
            return [["README.md", "README.md has no " + SCOREBOARD_BEGIN + " line, so the paragraph above the scoreboard block cannot be found"]]
        return [["README.md", "README.md has no " + SCOREBOARD_END + " line, so the scoreboard block cannot be told from the rest of README"]]
    if has_begin:
        above, _, rest = readme.partition(SCOREBOARD_BEGIN)
        block, end, _ = rest.partition(SCOREBOARD_END)
        if not end:
            return [["README.md", "README.md has no " + SCOREBOARD_END + " line, so the scoreboard block cannot be told from the rest of README"]]
        explanation = above.rsplit("\n## ", 1)[-1]
        named = [c.strip("`'\"()[],.;:") for c in re.findall(r"check --commit\s+(\S+)", explanation)]
        if not named:
            return [["README.md", "The paragraph above the scoreboard block names no publication commit"]]
        stale = [["README.md", c, "The paragraph above the scoreboard block describes a publication other than " + SCOREBOARD_PUBLICATION + " records (" + commit + "); update it with the new render"] for c in named if c != commit]
        if stale:
            return stale
        render = block + (root / SCOREBOARD_RENDER).read_text()
        figures = re.findall(r"(?<![\w.])\d+\.\d+(?!\w|\.\d)", explanation)
        return [["README.md", f, "The paragraph above the scoreboard block quotes a figure that neither the block nor " + SCOREBOARD_RENDER + " shows; update it with the new render"]
                for f in figures if not re.search(r"(?<![\w.])" + re.escape(f) + r"(?!\d)", render)]
    errors = []
    root_resolved = root.resolve()
    render_sources = ""
    if not (root / SCOREBOARD_RENDER).exists():
        errors.append([SCOREBOARD_RENDER, "Archived scoreboard table is missing"])
    else:
        render_sources += (root / SCOREBOARD_RENDER).read_text() + "\n"
    archived_targets = pub_doc.get("archived_render_targets")
    if not isinstance(archived_targets, dict) or not isinstance(archived_targets.get("README.md"), str) or not archived_targets["README.md"].strip():
        errors.append([SCOREBOARD_PUBLICATION, "README.md has no scoreboard markers and " + SCOREBOARD_PUBLICATION + " declares no archived_render_targets entry for README.md"])
    else:
        for orig, archived_rel in archived_targets.items():
            if not isinstance(archived_rel, str) or not archived_rel.strip():
                errors.append([SCOREBOARD_PUBLICATION, "archived_render_targets entry for " + str(orig) + " is not a non-empty path"])
                continue
            archived_path = (root / archived_rel).resolve()
            if not archived_path.is_relative_to(root_resolved):
                errors.append([archived_rel, "Archived render target for " + orig + " escapes repository root"])
                continue
            if not archived_path.exists():
                errors.append([archived_rel, "Archived render target for " + orig + " is missing"])
            else:
                archived_text = archived_path.read_text()
                if SCOREBOARD_BEGIN not in archived_text or SCOREBOARD_END not in archived_text:
                    errors.append([archived_rel, "Archived render target for " + orig + " is missing its scoreboard markers"])
                else:
                    render_sources += archived_text + "\n"
    current_state = readme.split("\n## Changelog\n", 1)[0]
    link_pattern = r'(?:\]\(|href=")' + re.escape(SCOREBOARD_RENDER) + r'(?:#[^)"]*)?[)"]'
    if not re.search(link_pattern, current_state):
        errors.append(["README.md", "README.md must link the archived October scoreboard (" + SCOREBOARD_RENDER + ") above Changelog"])
    else:
        prose_paras = []
        for section in re.split(r"(?m)(?=^#{2,6}\s)", current_state):
            sec_prose = [
                p for p in re.split(r"\n\s*\n", section)
                if p.strip()
                and not re.match(r"^#{1,6}\s", p.lstrip())
                and not p.lstrip().startswith(("|", "<table"))
                and not re.match(r"^\d+\.\s", p.lstrip())
            ]
            if any(re.search(link_pattern, p) for p in sec_prose):
                prose_paras.extend(sec_prose)
        if not prose_paras:
            errors.append(["README.md", "README.md must explain the archived October scoreboard (" + SCOREBOARD_RENDER + ") in prose above Changelog"])
        else:
            explanation = "\n\n".join(prose_paras)
            named = [c.strip("`'\"()[],.;:") for c in re.findall(r"(?:check --commit|results commit)\s+(\S+)", explanation)]
            if not named:
                errors.append(["README.md", "The archived scoreboard paragraph names no publication commit"])
            else:
                for c in named:
                    if c != commit:
                        errors.append(["README.md", c, "The archived scoreboard paragraph describes a publication other than " + SCOREBOARD_PUBLICATION + " records (" + commit + "); update it with the new render"])
            for para in prose_paras:
                flat = " ".join(para.split())
                for sent in re.split(r'(?<=[.!?])\s+(?=[A-Z0-9\[`"\x27(])', flat):
                    allowed_text = render_sources
                    for href in re.findall(r"\]\(([^)#\s]+)(?:#[^)]*)?\)", sent):
                        if re.match(r"^https?://", href):
                            continue
                        doc_path = (root / href).resolve()
                        if not doc_path.is_relative_to(root_resolved):
                            errors.append(["README.md", href, "Archived scoreboard prose links outside repository root"])
                            continue
                        if doc_path.exists() and doc_path.is_file():
                            allowed_text += doc_path.read_text() + "\n"
                    figures = re.findall(r"(?<![\w.])\d+\.\d+(?!\w|\.\d)", sent)
                    for f in figures:
                        if not re.search(r"(?<![\w.])" + re.escape(f) + r"(?!\d)", allowed_text):
                            errors.append(["README.md", f, "The archived scoreboard paragraph quotes a figure that neither " + SCOREBOARD_RENDER + " nor its linked sources show; update it with the new render"])
    report_path = root / SCOREBOARD_REPORT
    if not report_path.exists():
        errors.append([SCOREBOARD_REPORT, "Archived scoreboard provenance report is missing"])
    else:
        report_commits = re.findall(r"\|\s*Commit\s*\|\s*`([^`]+)`", report_path.read_text())
        if not report_commits:
            errors.append([SCOREBOARD_REPORT, "Archived scoreboard report names no publication commit in its provenance table"])
        else:
            for c in report_commits:
                if c != commit:
                    errors.append([SCOREBOARD_REPORT, c, "Archived scoreboard report records a publication commit other than " + SCOREBOARD_PUBLICATION + " records (" + commit + ")"])
    return errors

def verify():
    manifest = json.loads(MANIFEST.read_text())
    errors = candidate_references() + product_pin_references() + scoreboard_publication_reference()
    if not (ROOT / "node_modules" / "gbrain" / "package.json").exists():
        print("verify-documentation-refresh: node_modules/gbrain is not installed, so the hubs' release was not checked against it", file=sys.stderr)
    for file, expected in manifest["protected_sha256"].items():
        path = ROOT / file
        if not path.exists() or hashlib.sha256(path.read_bytes()).hexdigest() != expected:
            errors.append([file, "Protected bytes changed"])
    for file, expected in manifest["protected_prompt_blocks"].items():
        fences = re.findall(r"```[^\n]*\n.*?```", (ROOT / file).read_text(), re.S)
        actual = [hashlib.sha256(f.encode()).hexdigest() for f in fences]
        if actual != expected:
            errors.append([file, "Tested prompt fence changed"])
    files = manifest["authored_documents"] + manifest["new_documents"]
    files += ["docs/benchmarks/2026-09-09-retrieval-refresh/tables.md"]
    for file in files:
        path = ROOT / file
        if not path.exists():
            errors.append([file, "Missing document"])
            continue
        text = re.sub(r"```.*?```", "", path.read_text(), flags=re.S)
        for raw in re.findall(r"!?\[[^\]]*\]\(([^\n]+?)\)", text):
            link = raw.strip().split(' "')[0].strip("<>")
            if re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", link):
                continue
            target, _, anchor = urllib.parse.unquote(link).partition("#")
            destination = (path.parent / target).resolve() if target else path
            if not present(destination):
                errors.append([file, link, "Missing local target"])
            elif anchor and destination.suffix.lower() == ".md" and anchor not in anchors(destination.read_text()):
                errors.append([file, link, "Missing heading anchor"])
    return dict(authored_original=len(manifest["authored_documents"]), documents_checked=len(files),
                protected_inputs=len(manifest["protected_benchmark_inputs"]),
                protected_generated=len(manifest["protected_generated_evidence"]),
                tested_prompts=sum(map(len, manifest["protected_prompt_blocks"].values())), errors=errors)


if __name__ == "__main__":
    result = verify()
    print(json.dumps(result, indent=2))
    raise SystemExit(bool(result["errors"]))
