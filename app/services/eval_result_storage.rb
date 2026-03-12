# Stores eval results (JSON + markdown summary) on S3 for tracking and comparison.
#
# Labels are auto-detected from git context:
#   - EVAL_LABEL env var (explicit override)
#   - On main → "main"
#   - On feature branch → sanitized branch name (e.g. "garrytan_fix-terseness")
#
# S3 key format:
#   eval-results/{label}/{YYYY-MM-DD_HHMMSS}_{passed}of{total}_{label}.json
#   eval-results/{label}/{YYYY-MM-DD_HHMMSS}_{passed}of{total}_{label}.md
#
class EvalResultStorage
  PREFIX = "eval-results"

  # Upload JSON results + markdown summary to S3.
  # Label auto-detected from git context, or pass explicit label.
  def self.upload(results, label: nil)
    label ||= auto_label
    timestamp = Time.current.strftime("%Y-%m-%d_%H%M%S")
    passed = val(results, :passed) || 0
    total = val(results, :total) || 0
    slug = "#{timestamp}_#{passed}of#{total}_#{label}"
    json_key = "#{PREFIX}/#{label}/#{slug}.json"
    md_key = "#{PREFIX}/#{label}/#{slug}.md"

    s3_client.put_object(
      bucket: bucket,
      key: json_key,
      body: JSON.pretty_generate(results),
      content_type: "application/json"
    )

    md = generate_markdown(results, label, timestamp)
    s3_client.put_object(
      bucket: bucket,
      key: md_key,
      body: md,
      content_type: "text/markdown"
    )

    { json_key: json_key, md_key: md_key, json_url: cdn_url(json_key), md_url: cdn_url(md_key) }
  end

  # List all JSON result keys for a label.
  def self.list(label)
    resp = s3_client.list_objects_v2(bucket: bucket, prefix: "#{PREFIX}/#{label}/")
    resp.contents.map(&:key).select { |k| k.end_with?(".json") }.sort
  end

  # Fetch and parse the latest JSON result for a label. Returns nil if none.
  def self.latest(label)
    keys = list(label)
    return nil if keys.empty?
    resp = s3_client.get_object(bucket: bucket, key: keys.last)
    JSON.parse(resp.body.read)
  end

  # Upload serialized post/version artifacts directory to S3.
  # Called from Minitest.after_run after eval completes.
  def self.upload_artifacts(label, dir_path)
    return unless Dir.exist?(dir_path)

    files = Dir.glob("#{dir_path}/*.json")
    return if files.empty?

    dir_name = File.basename(dir_path)
    files.each do |file|
      key = "#{PREFIX}/#{label}/serialized_posts/#{dir_name}/#{File.basename(file)}"
      s3_client.put_object(
        bucket: bucket,
        key: key,
        body: File.read(file),
        content_type: "application/json"
      )
    end

    puts "  [S3] Uploaded #{files.count} serialized artifacts to eval-results/#{label}/serialized_posts/#{dir_name}/"
  end

  # Deduplicate all_results: group by case name, keep entry with longest duration_ms
  # (real run beats cache hit). Returns new results hash with corrected counts.
  #
  #   all_results (23 entries, dupes from re-runs)
  #        │
  #        ▼
  #   group_by name → max_by duration_ms
  #        │
  #        ▼
  #   deduped (19 unique cases, correct total/passed/failed)
  #
  def self.deduplicate_results(results)
    all = val(results, :all_results) || []
    return results if all.empty?

    deduped = all
      .group_by { |r| val(r, :name) }
      .values
      .map { |entries| entries.max_by { |r| val(r, :duration_ms).to_f } }

    results.merge(
      "all_results" => deduped,
      "total" => deduped.size,
      "passed" => deduped.count { |r| val(r, :passed) },
      "failed" => deduped.count { |r| !val(r, :passed) }
    )
  end

  # Aggregate judge scores across all results into per-criterion means.
  # Deduplicates first so re-run duplicates don't skew averages.
  # Input: parsed JSON results hash (with "all_results" key).
  # Returns: { "pg_approval" => 0.62, "voice_fidelity" => 0.75, ... }
  def self.aggregate_scores(results)
    deduped = deduplicate_results(results)
    all_scores = {}
    (val(deduped, :all_results) || []).each do |r|
      (val(r, :judge_scores) || {}).each do |criterion, score|
        next unless score.is_a?(Numeric)
        (all_scores[criterion.to_s] ||= []) << score
      end
    end
    all_scores.transform_values { |scores| scores.sum / scores.size.to_f }
  end

  # Build a rich summary from S3 results for display in Voice Lab.
  # Returns a hash suitable for storing in VoiceLabRun#scores:
  #   {
  #     "averages" => { "pg_approval" => 0.68, ... },
  #     "summary"  => { "passed" => 17, "total" => 18, "duration" => 893.4, "cost" => 0.87 },
  #     "test_cases" => [
  #       { "name" => "...", "title" => "...", "passed" => true, "duration_s" => 25.7,
  #         "scores" => { "pg_approval" => 0.65, ... },
  #         "critiques" => { "pg_approval" => "The best...", ... },
  #         "failures" => [] }
  #     ],
  #     "s3_json_url" => "https://...",
  #     "git_sha" => "abc123", "git_branch" => "..."
  #   }
  def self.build_rich_results(results)
    deduped = deduplicate_results(results)
    all = val(deduped, :all_results) || []

    test_cases = all.map do |r|
      duration_ms = val(r, :duration_ms)
      {
        "name" => val(r, :name),
        "title" => val(r, :post_title),
        "passed" => val(r, :passed),
        "duration_s" => duration_ms ? (duration_ms / 1000.0).round(1) : nil,
        "scores" => (val(r, :judge_scores) || {}).select { |_, v| v.is_a?(Numeric) },
        "critiques" => val(r, :persona_critiques) || {},
        "failures" => (val(r, :failures) || []).map { |f| val(f, :description) || f.to_s }
      }
    end

    averages = aggregate_scores(results)

    {
      "averages" => averages,
      "summary" => {
        "passed" => val(deduped, :passed),
        "total" => val(deduped, :total),
        "duration" => val(deduped, :duration_seconds),
        "tier" => val(deduped, :tier),
        "type" => val(deduped, :type)
      },
      "test_cases" => test_cases,
      "git_sha" => val(deduped, :git_sha),
      "git_branch" => val(deduped, :git_branch)
    }
  end

  # Fetch the most recent prior result for a label, excluding the current one.
  # Returns nil if no prior baseline exists.
  def self.previous(label)
    keys = list(label)
    return nil if keys.size < 2
    resp = s3_client.get_object(bucket: bucket, key: keys[-2])
    JSON.parse(resp.body.read)
  rescue => e
    Rails.logger.warn "[EvalResultStorage] Failed to fetch previous baseline: #{e.message}"
    nil
  end

  # Compare two results and return per-criterion deltas.
  # Returns: { "pg_approval" => { "current" => 0.68, "baseline" => 0.62, "delta" => +0.06 }, ... }
  def self.compare(current_results, baseline_results)
    current_avgs = aggregate_scores(current_results)
    baseline_avgs = aggregate_scores(baseline_results)

    all_criteria = (current_avgs.keys + baseline_avgs.keys).uniq.sort
    all_criteria.each_with_object({}) do |criterion, hash|
      cur = current_avgs[criterion]
      base = baseline_avgs[criterion]
      hash[criterion] = {
        "current" => cur&.round(3),
        "baseline" => base&.round(3),
        "delta" => (cur && base) ? (cur - base).round(3) : nil
      }
    end
  end

  # Smart label detection:
  # 1. EVAL_LABEL env var (explicit override)
  # 2. Sanitized current git branch name
  # Appends judge tier suffix (_fast or _full) when not "standard" (the default).
  # Appends _control when VOICE_MODE=control (A/B eval comparison).
  def self.auto_label
    base = ENV["EVAL_LABEL"] || sanitize_branch(current_branch)
    suffix = judge_tier_suffix
    base = "#{base}#{suffix}" if suffix
    voice_mode = ENV.fetch("VOICE_MODE", "treatment")
    base += "_#{voice_mode}" if voice_mode != "treatment"
    base
  end

  # Returns "_fast" or "_full" when judge tier is non-default, nil otherwise.
  def self.judge_tier_suffix
    return nil unless defined?(EvalJudgeTier)

    tier = EvalJudgeTier.tier_label
    case tier
    when "fast" then "_fast"
    when "full" then "_full"
    end
  rescue
    nil
  end

  def self.sanitize_branch(branch)
    branch.gsub(/[^a-zA-Z0-9_\-]/, "_")
  end

  def self.current_branch
    `git rev-parse --abbrev-ref HEAD`.strip
  end

  private

  def self.generate_markdown(results, label, timestamp)
    md = "# Eval Results: #{label}\n"
    md += "**Date:** #{timestamp}\n"
    md += "**Git SHA:** #{val(results, :git_sha)}\n"
    md += "**Git Branch:** #{val(results, :git_branch)}\n"
    md += "**Hostname:** #{val(results, :hostname)}\n"
    md += "**Duration:** #{val(results, :duration_seconds)}s\n\n"
    md += "## Scores\n\n"
    md += "| Criterion | Score | Threshold | Pass? |\n"
    md += "|-----------|-------|-----------|-------|\n"

    all_results = val(results, :all_results) || []
    all_results.each do |r|
      scores = val(r, :judge_scores) || {}
      thresholds = val(r, :thresholds) || {}
      scores.each do |criterion, score|
        threshold = thresholds[criterion.to_s] || thresholds[criterion.to_sym] || "—"
        pass = score.is_a?(Numeric) && threshold.is_a?(Numeric) && score >= threshold ? "PASS" : "FAIL"
        md += "| #{criterion} | #{score} | #{threshold} | #{pass} |\n"
      end
    end

    persona_critiques = val(results, :persona_critiques) || val(results, :pg_critiques)
    if persona_critiques.present?
      md += "\n## Persona Critiques\n\n"
      persona_critiques.each do |name, critique|
        md += "### #{name}\n> #{critique}\n\n"
      end
    end

    md
  end

  # Access hash with either symbol or string key
  def self.val(hash, key)
    hash[key] || hash[key.to_s]
  end

  def self.cdn_url(key)
    CdnUrlService.url(key)
  end

  def self.s3_client
    @s3_client ||= Aws::S3::Client.new(
      region: Rails.application.credentials.dig(:aws, :region) || "us-west-2",
      access_key_id: Rails.application.credentials.dig(:aws, :access_key_id),
      secret_access_key: Rails.application.credentials.dig(:aws, :secret_access_key)
    )
  end

  def self.bucket
    Rails.application.credentials.dig(:aws, :bucket)
  end
end
