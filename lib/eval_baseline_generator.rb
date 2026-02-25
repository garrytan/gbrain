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
#   │  Deduplicate (group by case name, keep longest duration_ms)      │
#   └──────────────┬───────────────────────────────────────────────────┘
#                   ▼
#   ┌──────────────────────────────────────────────────────────────────┐
#   │  Generate sections:                                              │
#   │    1. Tier Summary (pass rate, pg_approval, median timing)       │
#   │    2. Generation Timing (real runs only, >5s threshold)          │
#   │    3. Per-tier results + failures                                │
#   │    4. Cross-tier comparison (score deltas + regressions)         │
#   │    5. Per-case cross-tier comparison (pg_approval per case)      │
#   │    6. Comparator output (MEGA synthesis analysis)                │
#   └──────────────┬───────────────────────────────────────────────────┘
#                   ▼
#   ┌──────────────────────────────────────────────────────────────────┐
#   │  Output: docs/evals/POST_GEN_BASELINES_{date}.md                 │
#   └──────────────────────────────────────────────────────────────────┘
#
class EvalBaselineGenerator
  TIERS = %w[quick lfg mega].freeze
  TIER_LABELS = { "quick" => "Quick (Sonnet 4.6)", "lfg" => "LFG (Opus 4.6)", "mega" => "MEGA (Version Synthesis + Opus 4.6)" }.freeze

  # Cache hits complete in <1s; real generation runs take >5s.
  CACHE_HIT_THRESHOLD_MS = 5_000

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
    # Deduplicate all tier results up front — re-runs with cache produce duplicates
    raw_tier_results = tier_results.dup
    tier_results = tier_results.transform_values { |r| r ? EvalResultStorage.deduplicate_results(r) : nil }

    md = "# Post Generation Eval Baselines \u2014 #{@date}\n\n"
    md += "Branch: `#{EvalResultStorage.current_branch}` (#{`git rev-parse --short HEAD 2>/dev/null`.strip})\n\n"

    md += build_tier_summary(tier_results)
    md += build_generation_timing(tier_results)

    TIERS.each do |tier|
      next unless tier_results[tier]
      raw_count = (raw_tier_results[tier]["all_results"] || []).size rescue 0
      deduped_count = (tier_results[tier]["all_results"] || []).size
      md += build_tier_section(tier, tier_results[tier], raw_count: raw_count, deduped_count: deduped_count)
    end

    if tier_results["quick"] && tier_results["lfg"]
      md += build_cross_tier_comparison(tier_results)
      md += build_per_case_comparison(tier_results)
    end

    md += build_comparator_section

    md
  end

  def build_tier_summary(tier_results)
    md = "## Tier Summary\n\n"
    md += "| Tier | Pass Rate | Mean pg_approval | Median Gen Time |\n"
    md += "|------|-----------|-----------------|------------------|\n"

    TIERS.each do |tier|
      r = tier_results[tier]
      if r
        passed = r["passed"] || 0
        total = r["total"] || 0
        scores = EvalResultStorage.aggregate_scores(r)
        pg = scores["pg_approval"] ? scores["pg_approval"].round(3) : "N/A"
        median = median_generation_time(r)
        md += "| #{TIER_LABELS[tier]} | #{passed}/#{total} | #{pg} | #{median} |\n"
      else
        md += "| #{TIER_LABELS[tier]} | \u2014 | \u2014 | \u2014 |\n"
      end
    end

    md += "\n"
    md
  end

  def build_generation_timing(tier_results)
    md = "## Generation Timing\n\n"
    md += "_Only real runs shown (cache hits with duration <5s excluded)._\n\n"
    md += "| Tier | Cases | Real Runs | Median | Min | Max |\n"
    md += "|------|-------|-----------|--------|-----|-----|\n"

    TIERS.each do |tier|
      r = tier_results[tier]
      next unless r

      all = r["all_results"] || []
      real_runs = all.select { |e| (e["duration_ms"] || 0) > CACHE_HIT_THRESHOLD_MS }
      durations = real_runs.map { |e| e["duration_ms"] / 1000.0 }

      if durations.any?
        sorted = durations.sort
        median_val = sorted[sorted.size / 2]
        md += "| #{TIER_LABELS[tier]} | #{all.size} | #{real_runs.size} | #{median_val.round(0)}s | #{sorted.first.round(0)}s | #{sorted.last.round(0)}s |\n"
      else
        md += "| #{TIER_LABELS[tier]} | #{all.size} | 0 | \u2014 | \u2014 | \u2014 |\n"
      end
    end

    md += "\n"
    md
  end

  def build_tier_section(tier, results, raw_count: nil, deduped_count: nil)
    md = "---\n\n## #{TIER_LABELS[tier]}\n\n"

    # Dedup note
    if raw_count && deduped_count && raw_count != deduped_count
      md += "> #{raw_count} raw entries deduped to #{deduped_count} unique cases\n\n"
    end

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

    regressions = []

    all_criteria.each do |c|
      q = quick_scores[c]
      l = lfg_scores[c]
      m = mega_scores[c]
      q_str = q ? q.round(3).to_s : "\u2014"
      l_str = l ? l.round(3).to_s : "\u2014"
      m_str = m ? m.round(3).to_s : "\u2014"
      ql_delta = q && l ? (l - q) : nil
      lm_delta = l && m ? (m - l) : nil
      ql_str = ql_delta ? sprintf("%+.3f", ql_delta) : "\u2014"
      lm_str = lm_delta ? sprintf("%+.3f", lm_delta) : "\u2014"
      md += "| #{c} | #{q_str} | #{l_str} | #{m_str} | #{ql_str} | #{lm_str} |\n"

      regressions << { criterion: c, transition: "Quick\u2192LFG", delta: ql_delta } if ql_delta && ql_delta < -0.1
      regressions << { criterion: c, transition: "LFG\u2192MEGA", delta: lm_delta } if lm_delta && lm_delta < -0.1
    end

    # Timing row
    q_median = median_generation_time_raw(tier_results["quick"])
    l_median = median_generation_time_raw(tier_results["lfg"])
    m_median = tier_results["mega"] ? median_generation_time_raw(tier_results["mega"]) : nil
    q_t = q_median ? "#{q_median.round(0)}s" : "\u2014"
    l_t = l_median ? "#{l_median.round(0)}s" : "\u2014"
    m_t = m_median ? "#{m_median.round(0)}s" : "\u2014"
    ql_mult = q_median && l_median && q_median > 0 ? sprintf("%.1fx", l_median / q_median) : "\u2014"
    lm_mult = l_median && m_median && l_median > 0 ? sprintf("%.1fx", m_median / l_median) : "\u2014"
    md += "| _median\\_gen\\_time_ | #{q_t} | #{l_t} | #{m_t} | #{ql_mult} | #{lm_mult} |\n"

    md += "\n"

    # Regression warnings
    if regressions.any?
      md += "### Regressions (delta < -0.1)\n\n"
      regressions.each do |reg|
        md += "- **#{reg[:criterion]}** #{reg[:transition]}: #{sprintf('%+.3f', reg[:delta])}\n"
      end
      md += "\n"
    end

    md
  end

  def build_per_case_comparison(tier_results)
    md = "---\n\n## Per-Case Cross-Tier Comparison (pg_approval)\n\n"
    md += "| Case | Quick | LFG | MEGA | Q\u2192L | L\u2192M |\n"
    md += "|------|-------|-----|------|-----|-----|\n"

    # Build lookup: case_name → { tier → pg_approval }
    case_scores = {}
    TIERS.each do |tier|
      next unless tier_results[tier]
      (tier_results[tier]["all_results"] || []).each do |r|
        name = r["name"]
        next unless name
        case_scores[name] ||= {}
        case_scores[name][tier] = r.dig("judge_scores", "pg_approval")
      end
    end

    case_scores.keys.sort.each do |name|
      scores = case_scores[name]
      q = scores["quick"]
      l = scores["lfg"]
      m = scores["mega"]
      q_str = q ? q.round(2).to_s : "\u2014"
      l_str = l ? l.round(2).to_s : "\u2014"
      m_str = m ? m.round(2).to_s : "\u2014"

      ql_delta = q && l ? (l - q) : nil
      lm_delta = l && m ? (m - l) : nil
      ql_str = ql_delta ? sprintf("%+.2f", ql_delta) : "\u2014"
      lm_str = lm_delta ? sprintf("%+.2f", lm_delta) : "\u2014"

      # Flag regressions > 0.1
      ql_str += " \u26A0" if ql_delta && ql_delta < -0.1
      lm_str += " \u26A0" if lm_delta && lm_delta < -0.1

      md += "| #{name} | #{q_str} | #{l_str} | #{m_str} | #{ql_str} | #{lm_str} |\n"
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

  # Helpers

  # Median generation time as a display string, excluding cache hits.
  def median_generation_time(results)
    val = median_generation_time_raw(results)
    val ? "~#{val.round(0)}s" : "N/A"
  end

  # Median generation time in seconds (Float), excluding cache hits (<5s).
  # Returns nil if no real runs.
  def median_generation_time_raw(results)
    all = results["all_results"] || []
    durations = all
      .select { |r| (r["duration_ms"] || 0) > CACHE_HIT_THRESHOLD_MS }
      .map { |r| r["duration_ms"] / 1000.0 }
    return nil if durations.empty?
    durations.sort[durations.size / 2]
  end
end
