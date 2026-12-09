import { describe, test, expect } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { buildLlmsFiles, INTERNAL_ARTIFACT_PREFIXES, isInternalArtifactPath } from "../scripts/build-llms";
import { PROJECT, SECTIONS, FULL_SIZE_BUDGET } from "../scripts/llms-config";
import { INSTALL_PIN, INSTALL_RAW_BASE } from "../src/core/install-ref";

const repoRoot = join(import.meta.dir, "..");

describe("build-llms generator", () => {
  // Case 1 — every config path resolves on disk. Catches rename-induced 404s.
  test("every configured path exists on disk", () => {
    for (const section of SECTIONS) {
      for (const entry of section.entries) {
        const abs = join(repoRoot, entry.path);
        expect(existsSync(abs), `missing: ${entry.path}`).toBe(true);

        const st = statSync(abs);
        if (entry.path.endsWith("/")) {
          expect(st.isDirectory(), `${entry.path} should be a directory`).toBe(true);
        } else {
          expect(st.isFile(), `${entry.path} should be a file`).toBe(true);
        }
      }
    }
  });

  // Case 2 — generator is idempotent. Run twice in-memory, compare byte-for-byte.
  test("generator output is deterministic across runs", () => {
    const first = buildLlmsFiles();
    const second = buildLlmsFiles();
    expect(second.llmsTxt).toBe(first.llmsTxt);
    expect(second.llmsFullTxt).toBe(first.llmsFullTxt);
  });

  // Case 3 — llms.txt spec shape per llmstxt.org: H1 + blockquote + required H2s.
  test("llms.txt follows llmstxt.org spec shape", () => {
    const { llmsTxt } = buildLlmsFiles();
    const lines = llmsTxt.split("\n");

    expect(lines[0], "first line must be H1").toBe("# GBrain");

    // Blockquote summary on line 2 or 3 (spec allows blank line after H1).
    const hasEarlyBlockquote =
      lines.slice(1, 4).some((line) => line.startsWith("> "));
    expect(hasEarlyBlockquote, "needs > blockquote summary near top").toBe(true);

    // Required H2 sections for GBrain's user need (config/debug/migration).
    expect(llmsTxt).toContain("## Core entry points");
    expect(llmsTxt).toContain("## Configuration");
    expect(llmsTxt).toContain("## Debugging");
    expect(llmsTxt).toContain("## Migrations");
  });

  // Case 4 — checked-in files match generator output. Catches "forgot to rerun
  // generator" before ship. If this fails in CI, run `bun run build:llms` and
  // commit the result.
  test("committed llms.txt + llms-full.txt match current generator output", () => {
    const { llmsTxt, llmsFullTxt } = buildLlmsFiles();

    const committedLlms = readFileSync(join(repoRoot, "llms.txt"), "utf8");
    const committedFull = readFileSync(join(repoRoot, "llms-full.txt"), "utf8");

    const helpMsg =
      "Run `bun run build:llms` and commit the updated output before shipping.";
    expect(committedLlms, helpMsg).toBe(llmsTxt);
    expect(committedFull, helpMsg).toBe(llmsFullTxt);
  });

  // Case 5 — content contract. Prevents silent removal of critical sections or
  // entries from llms-config.ts. Catches "someone deleted the Debugging section."
  test("content contract: llms.txt references required entry points", () => {
    const { llmsTxt } = buildLlmsFiles();
    expect(llmsTxt).toContain("skills/RESOLVER.md");
    expect(llmsTxt).toContain("INSTALL_FOR_AGENTS.md");
    expect(llmsTxt).toContain("AGENTS.md");
    expect(llmsTxt).toContain("CLAUDE.md");
  });

  test("content contract: AGENTS.md mirrors README + INSTALL_FOR_AGENTS install path", () => {
    const agents = readFileSync(join(repoRoot, "AGENTS.md"), "utf8");
    expect(agents).toContain("CLAUDE.md");
    expect(agents).toContain("skills/RESOLVER.md");
    expect(agents).toContain("INSTALL_FOR_AGENTS.md");
    expect(agents).toContain("llms.txt");
    // Trust boundary is the non-obvious security concept agents need up-front.
    expect(agents.toLowerCase()).toContain("trust boundary");
  });

  test("llms-full.txt stays within size budget", () => {
    const { llmsFullTxt } = buildLlmsFiles();
    const bytes = Buffer.byteLength(llmsFullTxt, "utf8");
    expect(
      bytes,
      `llms-full.txt is ${bytes} bytes (budget ${FULL_SIZE_BUDGET}). Add includeInFull: false to large entries.`,
    ).toBeLessThan(FULL_SIZE_BUDGET);
  });
});

// Content contracts for the CLAUDE.md resolver restructure. The restructure moved
// the per-file index + testing discipline into on-demand docs and (per codex
// outside-voice) keeps the ship-critical IRON RULES inline. These pin that the
// safety-relevant content did NOT silently move out of CLAUDE.md, and that the
// new docs are wired into the bundle the way intended (KEY_FILES link-only,
// not inlined).
describe("CLAUDE.md restructure content contracts", () => {
  const claude = () => readFileSync(join(repoRoot, "CLAUDE.md"), "utf8");

  test("CLAUDE.md keeps the inline ship IRON RULES (must NOT move to a doc)", () => {
    const c = claude();
    // Version format — the table stays inline (CI version-gate depends on it).
    expect(c).toContain("MAJOR.MINOR.PATCH.MICRO");
    // Post-ship discipline — /document-release stays referenced inline.
    expect(c.toLowerCase()).toContain("document-release");
    // Never hand-roll ship.
    expect(c.toLowerCase()).toMatch(/hand-roll ship/);
  });

  test("CLAUDE.md carries the resolver + cross-cutting invariants (orientation survived)", () => {
    const c = claude();
    expect(c).toContain("## Reference map");
    expect(c).toContain("docs/architecture/KEY_FILES.md");
    // Invariants that used to live in the per-file index now load here.
    expect(c).toContain("sourceScopeOpts");
    expect(c).toContain("JSON.stringify"); // the JSONB trap rule
  });

  test("AGENTS.md keeps its boot order + points at the new docs (not reduced to a pointer)", () => {
    const agents = readFileSync(join(repoRoot, "AGENTS.md"), "utf8");
    expect(agents).toContain("Read this order");
    expect(agents).toContain("docs/architecture/KEY_FILES.md");
    expect(agents).toContain("docs/TESTING.md");
  });

  test("llms.txt indexes the relocated docs and docs/README.md", () => {
    const { llmsTxt } = buildLlmsFiles();
    expect(llmsTxt).toContain("docs/README.md");
    expect(llmsTxt).toContain("docs/architecture/KEY_FILES.md");
    expect(llmsTxt).toContain("docs/TESTING.md");
    expect(llmsTxt).toContain("docs/architecture/thin-client.md");
  });

  test("llms.txt and llms-full.txt exclude internal artifacts", () => {
    const { llmsTxt, llmsFullTxt } = buildLlmsFiles();
    for (const section of SECTIONS) {
      for (const entry of section.entries) {
        expect(isInternalArtifactPath(entry.path), `internal artifact in llms-config: ${entry.path}`).toBe(false);
      }
    }
    for (const prefix of INTERNAL_ARTIFACT_PREFIXES) {
      expect(llmsTxt, `internal prefix in llms.txt: ${prefix}`).not.toContain(`/${prefix}`);
      expect(llmsFullTxt, `internal section in llms-full.txt: ${prefix}`).not.toContain(`\n## ${prefix}`);
    }
  });

  test("llms-full.txt does NOT inline KEY_FILES.md (link-only; keeps the bundle lean)", () => {
    const { llmsFullTxt } = buildLlmsFiles();
    // This H1 appears only in KEY_FILES.md; if it were inlined the bundle would carry it.
    expect(llmsFullTxt).not.toContain("# Key files — per-file index (gbrain repo)");
  });

  test("llms.txt uses the stable raw base URL and current README positioning", () => {
    const { llmsTxt } = buildLlmsFiles();
    if (!process.env.LLMS_REPO_BASE) {
      expect(PROJECT.rawBaseUrl).toBe(INSTALL_RAW_BASE);
      expect(llmsTxt).not.toContain("https://raw.githubusercontent.com/garrytan/gbrain/master/");
    }
    expect(llmsTxt).toContain("shared, cited memory over plain Markdown");
    expect(llmsTxt).toContain("#stable");
    expect(llmsTxt).not.toContain("GStack mod");
    expect(llmsTxt).not.toContain("30-minute setup");
  });

  test("AGENTS.md and INSTALL_FOR_AGENTS.md align hosted setup with README.md", () => {
    for (const rel of ["AGENTS.md", "INSTALL_FOR_AGENTS.md"]) {
      const text = readFileSync(join(repoRoot, rel), "utf8");
      expect(text, rel).toContain("https://gbrain.io/mcp");
      expect(text, rel).not.toContain("terminalwire.sh");
      expect(text, rel).not.toContain("gbrainio terminal connect");
      expect(text, rel).not.toContain("gbrainio workspace new");
    }
  });

  test("README.md has a dedicated ## Privacy section right above ## Docs covering telemetry and network boundaries", () => {
    const readme = readFileSync(join(repoRoot, "README.md"), "utf8");
    const privacyIdx = readme.indexOf("\n## Privacy\n");
    const docsIdx = readme.indexOf("\n## Docs\n");
    expect(privacyIdx).toBeGreaterThan(-1);
    expect(docsIdx).toBeGreaterThan(privacyIdx);
    const section = readme.slice(privacyIdx, docsIdx);
    expect(section).toContain("off unless you opt in");
    expect(section).toContain("gbrain telemetry off");
    expect(section).toContain("GBRAIN_TELEMETRY=off");
    expect(section).toContain("docs/guides/telemetry.md");
    expect(section).toContain("gbrain transcripts archive off");
    expect(section).toContain("docs/guides/memory-boundaries.md");
    expect(section).toContain("docs/guides/conversation-archive.md");
  });

  test("canonical agent contract files stay lean (AGENTS.md + CLAUDE.md + INSTALL_FOR_AGENTS.md)", () => {
    const agentsBytes = Buffer.byteLength(readFileSync(join(repoRoot, "AGENTS.md"), "utf8"), "utf8");
    const claudeBytes = Buffer.byteLength(readFileSync(join(repoRoot, "CLAUDE.md"), "utf8"), "utf8");
    const installBytes = Buffer.byteLength(readFileSync(join(repoRoot, "INSTALL_FOR_AGENTS.md"), "utf8"), "utf8");
    const combined = agentsBytes + claudeBytes + installBytes;
    expect(agentsBytes, `AGENTS.md is ${agentsBytes} bytes`).toBeLessThan(18_000);
    expect(claudeBytes, `CLAUDE.md is ${claudeBytes} bytes`).toBeLessThan(16_000);
    expect(installBytes, `INSTALL_FOR_AGENTS.md is ${installBytes} bytes`).toBeLessThan(22_000);
    expect(combined, `combined agent docs are ${combined} bytes`).toBeLessThan(54_000);
  });
});

interface InstallCanaryContract {
  id: string;
  marker: string;
  requireFence: boolean;
  expectedPatterns: readonly RegExp[];
}

const escapedInstallPin = INSTALL_PIN.replace(/[.*+?^$()|[\]\\]/g, "\\$&");

const INSTALL_CANARY_MARKERS: readonly InstallCanaryContract[] = [
  {
    id: "step1-default",
    marker: "<!-- install-canary:step1-default -->",
    requireFence: true,
    expectedPatterns: [
      /^curl\b.*https:\/\/bun\.sh\/install/,
      /^export PATH=/,
      new RegExp("bun install -g " + escapedInstallPin + "\\b.*\\bgbrain --version"),
    ],
  },
  {
    id: "step3-claude-code-codex",
    marker: "<!-- install-canary:step3-claude-code-codex -->",
    requireFence: true,
    expectedPatterns: [
      /^gbrain setup claude-code --dry-run --json$/,
      /^gbrain setup claude-code --json$/,
    ],
  },
  {
    id: "step3-otherwise",
    marker: "<!-- install-canary:step3-otherwise -->",
    requireFence: false,
    expectedPatterns: [
      /\bgbrain init --pglite --no-embedding\b/,
      /\bgbrain doctor --json\b/,
    ],
  },
  {
    id: "release-binary",
    marker: "<!-- install-canary:release-binary -->",
    requireFence: true,
    expectedPatterns: [
      /^curl\b.*https:\/\/github\.com\/garrytan\/gbrain\/releases\/latest\/download\/gbrain-linux-x64$/,
      /^chmod \+x ~\/\.local\/bin\/gbrain$/,
      /^~\/\.local\/bin\/gbrain --version$/,
      /^~\/\.local\/bin\/gbrain init --pglite --no-embedding$/,
    ],
  },
  {
    id: "if-openclaw",
    marker: "<!-- install-canary:if-openclaw -->",
    requireFence: true,
    expectedPatterns: [
      /^openclaw mcp add gbrain\b.*--arg serve\b/,
      /^gbrain setup openclaw$/,
    ],
  },
  {
    id: "if-hermes",
    marker: "<!-- install-canary:if-hermes -->",
    requireFence: false,
    expectedPatterns: [
      /^~\/\.local\/bin\/gbrain setup hermes$/,
    ],
  },
];

const CANARY_HEADING_RE = /^[ ]{0,3}#{1,6}(?:\s|$)/;
const CANARY_MARKER_RE = /<!--\s*install-canary:([^\s>]+)\s*-->/g;
const CANARY_MARKER_LINE_RE = /<!--\s*install-canary:[^>]+-->/;
const CANARY_SHELL_FENCE_RE = /^(\s*)```(?:bash|sh|shell)?\s*$/i;
const CANARY_ANY_FENCE_RE = /^\s*```/;
const CANARY_CLOSE_FENCE_RE = /^\s*```\s*$/;

function extractInlineBacktickCommand(line: string): string | null {
  const withoutCodeLinks = line.replace(/\[`[^`\r\n]+`\]\([^)\r\n]*\)/g, "");
  const match = /(?<!`)`([^`\r\n]+)`(?!`)/.exec(withoutCodeLinks);
  const cmd = match?.[1]?.trim() ?? "";
  return cmd ? cmd : null;
}

function extractCanaryCommandAfterMarker(
  doc: string,
  marker: string,
): { kind: "fence" | "inline"; lines: string[] } | null {
  const at = doc.indexOf(marker);
  if (at < 0) return null;
  const lines = doc.slice(at + marker.length).split(/\r?\n/);

  const sameLine = lines[0]!.trim();
  if (sameLine) {
    if (CANARY_HEADING_RE.test(sameLine) || CANARY_MARKER_LINE_RE.test(sameLine)) return null;
    const inlineCmd = extractInlineBacktickCommand(sameLine);
    return inlineCmd ? { kind: "inline", lines: [inlineCmd] } : null;
  }

  let firstIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (CANARY_HEADING_RE.test(line) || CANARY_MARKER_LINE_RE.test(line)) return null;
    if (line.trim() === "") continue;
    firstIdx = i;
    break;
  }
  if (firstIdx < 0) return null;

  const firstLine = lines[firstIdx]!;
  const openFence = CANARY_SHELL_FENCE_RE.exec(firstLine);
  if (openFence) {
    const indent = openFence[1]!;
    const closeIdx = lines.findIndex((line, idx) => idx > firstIdx && CANARY_CLOSE_FENCE_RE.test(line));
    if (closeIdx < 0) return null;
    const body = lines
      .slice(firstIdx + 1, closeIdx)
      .map((line) => {
        const trimmedRight = line.replace(/\s+$/, "");
        if (!indent) return trimmedRight;
        if (trimmedRight.startsWith(indent)) return trimmedRight.slice(indent.length);
        return trimmedRight.replace(/^[ \t]+/, (prefix) => prefix.slice(indent.length));
      })
      .filter((line) => line.trim() !== "" && !/^\s*#/.test(line));
    return body.length > 0 ? { kind: "fence", lines: body } : null;
  }
  if (CANARY_ANY_FENCE_RE.test(firstLine)) return null;

  const inlineCmd = extractInlineBacktickCommand(firstLine);
  return inlineCmd ? { kind: "inline", lines: [inlineCmd] } : null;
}

function validateInstallCanaryMarkers(doc: string): string[] {
  const errors: string[] = [];
  const expectedIds = new Set(INSTALL_CANARY_MARKERS.map((entry) => entry.id));
  const seenIds = [...doc.matchAll(CANARY_MARKER_RE)].map((match) => match[1]!);

  for (const id of seenIds) {
    if (!expectedIds.has(id)) errors.push(`unexpected install-canary marker id: ${id}`);
  }

  for (const spec of INSTALL_CANARY_MARKERS) {
    const exactMatches = doc.split(spec.marker).length - 1;
    const idMatches = seenIds.filter((id) => id === spec.id).length;
    if (exactMatches !== 1 || idMatches !== 1) {
      errors.push(`${spec.marker} must appear exactly once (found ${exactMatches} exact, ${idMatches} total)`);
      continue;
    }
    const extracted = extractCanaryCommandAfterMarker(doc, spec.marker);
    if (!extracted || extracted.lines.length === 0) {
      errors.push(`${spec.marker} must be immediately followed by a fenced bash block or inline backtick command`);
      continue;
    }
    if (spec.requireFence && extracted.kind !== "fence") {
      errors.push(`${spec.marker} must be immediately followed by a fenced bash block (found ${extracted.kind})`);
    }
    const joined = extracted.lines.join("\n");
    for (const pattern of spec.expectedPatterns) {
      if (!extracted.lines.some((line) => pattern.test(line)) && !pattern.test(joined)) {
        errors.push(`${spec.marker} extracted command missing expected entrypoint ${pattern}: ${JSON.stringify(extracted.lines)}`);
      }
    }
  }

  return errors;
}

describe("INSTALL_FOR_AGENTS.md install-canary markers", () => {
  test("every required install-canary HTML marker exists once and precedes an extractable command", () => {
    const doc = readFileSync(join(repoRoot, "INSTALL_FOR_AGENTS.md"), "utf8");
    expect(validateInstallCanaryMarkers(doc)).toEqual([]);
  });

  test("validator catches missing, duplicate, unknown, empty, or detached markers", () => {
    const validDoc = [
      "<!-- install-canary:step1-default -->",
      "```bash",
      "curl -fsSL https://bun.sh/install | bash",
      'export PATH="$HOME/.bun/bin:$PATH"',
      `bun install -g ${INSTALL_PIN} && gbrain --version`,
      "```",
      "<!-- install-canary:step3-claude-code-codex -->",
      "```bash",
      "gbrain setup claude-code --dry-run --json",
      "gbrain setup claude-code --json",
      "```",
      "<!-- install-canary:step3-otherwise -->",
      "**Other harnesses:** `gbrain init --pglite --no-embedding && gbrain doctor --json`.",
      "<!-- install-canary:release-binary -->",
      "```bash",
      "curl -fL --create-dirs -o ~/.local/bin/gbrain https://github.com/garrytan/gbrain/releases/latest/download/gbrain-linux-x64",
      "chmod +x ~/.local/bin/gbrain",
      "~/.local/bin/gbrain --version",
      "~/.local/bin/gbrain init --pglite --no-embedding",
      "```",
      "- **OpenClaw:** run both lines:",
      "  <!-- install-canary:if-openclaw -->",
      "  ```bash",
      '  openclaw mcp add gbrain --command "$(command -v gbrain)" --arg serve --arg --surface --arg full',
      "  gbrain setup openclaw",
      "  ```",
      "<!-- install-canary:if-hermes -->",
      "- **Hermes:** `~/.local/bin/gbrain setup hermes` ([HERMES.md](docs/mcp/HERMES.md)).",
    ].join("\n");

    expect(validateInstallCanaryMarkers(validDoc)).toEqual([]);

    const missingOne = validDoc.replace("<!-- install-canary:if-hermes -->", "");
    expect(validateInstallCanaryMarkers(missingOne)).toContain(
      "<!-- install-canary:if-hermes --> must appear exactly once (found 0 exact, 0 total)",
    );

    const duplicated = `${validDoc}\n<!-- install-canary:if-hermes -->\n`;
    expect(validateInstallCanaryMarkers(duplicated)).toContain(
      "<!-- install-canary:if-hermes --> must appear exactly once (found 2 exact, 2 total)",
    );

    const paddedDuplicate = `${validDoc}\n<!--  install-canary:if-hermes  -->\n`;
    expect(validateInstallCanaryMarkers(paddedDuplicate)).toContain(
      "<!-- install-canary:if-hermes --> must appear exactly once (found 1 exact, 2 total)",
    );

    const unknown = `${validDoc}\n<!-- install-canary:typo-route -->\n`;
    expect(validateInstallCanaryMarkers(unknown)).toContain(
      "unexpected install-canary marker id: typo-route",
    );

    expect(
      extractCanaryCommandAfterMarker(
        "<!-- install-canary:step1-default -->\n## Next Heading\n```bash\necho no\n```",
        "<!-- install-canary:step1-default -->",
      ),
    ).toBeNull();

    expect(
      extractCanaryCommandAfterMarker(
        "<!-- install-canary:step1-default -->\n<!-- install-canary:step3-otherwise -->\n```bash\necho no\n```",
        "<!-- install-canary:step1-default -->",
      ),
    ).toBeNull();

    expect(
      extractCanaryCommandAfterMarker(
        '<!-- install-canary:step1-default -->\n```json\n{"a": 1}\n```',
        "<!-- install-canary:step1-default -->",
      ),
    ).toBeNull();

    expect(
      extractCanaryCommandAfterMarker(
        "<!-- install-canary:step1-default -->\n```bash\n# comment only\n```",
        "<!-- install-canary:step1-default -->",
      ),
    ).toBeNull();

    expect(
      extractCanaryCommandAfterMarker(
        "<!-- install-canary:if-hermes -->\nRead [`HERMES.md`](docs/mcp/HERMES.md) for details.",
        "<!-- install-canary:if-hermes -->",
      ),
    ).toBeNull();
  });
});
