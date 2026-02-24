# frozen_string_literal: true

# EvalBaselineGenerator — generates a markdown baselines document from eval results.
#
# Data flow:
#
#   ┌──────────────────────────────────────────────────────────────────┐
#   │  Inputs                                                          │
#   │                                                                  │
#   │  Local results (test/evals/results/*.json)                       │
#   │    ↓ fallback                                                    │
#   │  S3 results (EvalResultStorage.latest)                           │
#   │    ↓                                                             │
#   │  Serialized posts (test/evals/serialized_posts/*_comparator.json)│
#   └──────────────┬───────────────────────────────────────────────────┘
#                   ▼
#   ┌──────────────────────────────────────────────────────────────────┐
#   │  Generate sections:                                              │
#   │    1. Tier Summary table (Quick/LFG/MEGA)                        │
#   │    2. Per-tier results + failures                                │
#   │    3. Cross-tier comparison (score deltas)                       │
#   │    4. Comparator output (MEGA synthesis analysis)                │
#   └──────────────┬───────────────────────────────────────────────────┘
#                   ▼
#   ┌──────────────────────────────────────────────────────────────────┐
#   │  Output: docs/evals/POST_GEN_BASELINES_{date}.md                 │
#   └──────────────────────────────────────────────────────────────────┘
#
class EvalBaselineGenerator
  TIERS = %w[quick lfg mega].freeze
  TIER_LABELS = { "quick" => "Quick (Sonnet 4.6)", "lfg" => "LFG (Opus 4.6)", "mega" => "MEGA (Version Synthesis + Opus 4.6)" }.freeze

  def initialize(date: Date.current.to_s, label: nil)
    @date = date
    @label = label || EvalResultStorage.auto_label
  end

  def generate!
    tier_results = load_tier_results
    abort "No eval results found for label '#{@label}'" if tier_results.values.all?(&:nil?)

    md = build_markdown(tier_results)
    output_path = Rails.root.join("docs/evals/POST_GEN_BASELINES_#{@date}.md")
    FileUtils.mkdir_p(File.dirname(output_path))
    File.write(output_path, md)
    puts "Baselines written to #{output_path}"
    output_path
  end

  private

  def load_tier_results
    results = {}
    TIERS.each do |tier|
      tier_label = tier == "quick" ? @label : "#{@label}_#{tier}"
      results[tier] = load_results(tier_label)
    end
    results
  end

  # Load from local results dir first, fallback to S3
  def load_results(label)
    local = find_local_results(label)
    return local if local

    begin
      EvalResultStorage.latest(label)
    rescue => e
      puts "  S3 fetch failed for '#{label}': #{e.message}"
      nil
    end
  end

  def find_local_results(label)
    results_dir = Rails.root.join("test/evals/results")
    return nil unless Dir.exist?(results_dir)

    # Find most recent result file matching this label
    candidates = Dir.glob(results_dir.join("post_generation_*_#{label}.json")).sort
    return nil if candidates.empty?

    JSON.parse(File.read(candidates.last))
  end

  def build_markdown(tier_results)
    md = "# Post Generation Eval Baselines \u2014 #{@date}\n\n"
    md += "Branch: `#{EvalResultStorage.current_branch}` (#{`git rev-parse --short HEAD 2>/dev/null`.strip})\n\n"

    md += build_tier_summary(tier_results)

    TIERS.each do |tier|
      next unless tier_results[tier]
      md += build_tier_section(tier, tier_results[tier])
    end

    if tier_results["quick"] && tier_results["lfg"]
      md += build_cross_tier_comparison(tier_results)
    end

    md += build_comparator_section

    md
  end

  def build_tier_summary(tier_results)
    md = "## Tier Summary\n\n"
    md += "| Tier | Pass Rate | Mean pg_approval | Duration |\n"
    md += "|------|-----------|-----------------|----------|\n"

    TIERS.each do |tier|
      r = tier_results[tier]
      if r
        passed = r["passed"] || 0
        total = r["total"] || 0
        scores = EvalResultStorage.aggregate_scores(r)
        pg = scores["pg_approval"] ? scores["pg_approval"].round(3) : "N/A"
        duration = r["duration_seconds"] ? "#{r['duration_seconds']}s" : "N/A"
        md += "| #{TIER_LABELS[tier]} | #{passed}/#{total} | #{pg} | #{duration} |\n"
      else
        md += "| #{TIER_LABELS[tier]} | \u2014 | \u2014 | \u2014 |\n"
      end
    end

    md += "\n"
    md
  end

  def build_tier_section(tier, results)
    md = "---\n\n## #{TIER_LABELS[tier]}\n\n"

    all_results = results["all_results"] || []

    # Per-case table
    md += "### Per-Case Results\n\n"
    md += "| Status | Case | pg_approval | Duration | Title |\n"
    md += "|--------|------|-------------|----------|-------|\n"

    all_results.each do |r|
      status = r["passed"] ? "PASS" : "FAIL"
      pg = r.dig("judge_scores", "pg_approval")
      pg_str = pg ? pg.round(2).to_s : "n/a"
      duration = r["duration_ms"] ? "#{(r['duration_ms'] / 1000.0).round(1)}s" : "N/A"
      title = (r["post_title"] || "").to_s[0..50]
      md += "| #{status} | #{r['name']} | #{pg_str} | #{duration} | #{title} |\n"
    end

    # Failures
    failures = all_results.select { |r| !r["passed"] }
    if failures.any?
      md += "\n### Failures\n\n"
      failures.each_with_index do |r, i|
        md += "#{i + 1}. **#{r['name']}** \u2014 "
        (r["failures"] || []).each do |f|
          if f["type"] == "quality_check"
            md += "#{f['criterion']} scored #{f['score']} (threshold: #{f['threshold']}). "
          else
            md += "#{f['type']}: #{f['error']}. "
          end
        end
        md += "\n"
      end
    end

    md += "\n"
    md
  end

  def build_cross_tier_comparison(tier_results)
    md = "---\n\n## Cross-Tier Comparison\n\n"

    quick_scores = EvalResultStorage.aggregate_scores(tier_results["quick"])
    lfg_scores = EvalResultStorage.aggregate_scores(tier_results["lfg"])
    mega_scores = tier_results["mega"] ? EvalResultStorage.aggregate_scores(tier_results["mega"]) : {}

    all_criteria = (quick_scores.keys | lfg_scores.keys | mega_scores.keys).sort

    md += "| Criterion | Quick | LFG | MEGA | Quick\u2192LFG | LFG\u2192MEGA |\n"
    md += "|-----------|-------|-----|------|-----------|----------|\n"

    all_criteria.each do |c|
      q = quick_scores[c]
      l = lfg_scores[c]
      m = mega_scores[c]
      q_str = q ? q.round(3).to_s : "\u2014"
      l_str = l ? l.round(3).to_s : "\u2014"
      m_str = m ? m.round(3).to_s : "\u2014"
      ql_delta = q && l ? sprintf("%+.3f", l - q) : "\u2014"
      lm_delta = l && m ? sprintf("%+.3f", m - l) : "\u2014"
      md += "| #{c} | #{q_str} | #{l_str} | #{m_str} | #{ql_delta} | #{lm_delta} |\n"
    end

    md += "\n"
    md
  end

  def build_comparator_section
    base = Rails.root.join("test/evals/serialized_posts")
    return "" unless Dir.exist?(base)

    comparator_files = Dir.glob(base.join("*/*_mega_comparator.json")).sort
    return "" if comparator_files.empty?

    md = "---\n\n## MEGA Comparator Output\n\n"
    comparator_files.each do |file|
      case_name = File.basename(file).sub("_mega_comparator.json", "")
      data = JSON.parse(File.read(file))
      md += "### #{case_name}\n\n"
      md += "```json\n#{JSON.pretty_generate(data)[0..2000]}\n```\n\n"
    end

    md
  end
end
