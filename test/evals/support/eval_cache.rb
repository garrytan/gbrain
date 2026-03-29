# Shared eval cache helpers — used by all eval test suites.
#
# Cache location: ~/.garryslist_eval_cache/ (shared across Conductor workspaces/worktrees)
# Cache keys are content-based (prompt SHA), so results are valid across worktrees.
#
#                      CACHE ENTRY FORMAT
#                      ══════════════════
#   {key}.json
#   ┌──────────────────────────────┐
#   │ _cache_version: 1            │  ← bump CACHE_VERSION to invalidate all
#   │ _cached_at: "ISO8601"        │
#   │ _suite: "post_gen"           │
#   │ _case_name: "my_test_case"   │  ← optional, for targeted cache clearing
#   │ data: { ... }                │  ← service output (runner-specific)
#   └──────────────────────────────┘
#
#   Atomic writes: .{key}.tmp.{pid} → File.rename → {key}.json
#   Validation: optional block on read rejects garbage data
#
# Env vars:
#   EVAL_CACHE=0             — disable caching for this run (on by default)
#   EVAL_CACHE_CLEAR=1       — clear all cached results before running
#   EVAL_JUDGE_CACHE=0       — skip cached judge scores (rerun judges fresh)
module EvalCache
  CACHE_DIR = Pathname.new(Dir.home).join(".garryslist_eval_cache")
  CACHE_VERSION = 1  # Bump to globally invalidate all cached eval results

  module_function

  def enabled?
    ENV["EVAL_CACHE"] != "0"
  end

  # NOTE: EVAL_JUDGE_CACHE is currently dead code — no judges cache their scores.
  # If ever implemented, cache keys MUST include EvalJudgeTier.tier_label to prevent
  # cross-tier cache poisoning (e.g. a Haiku score served as if it were Opus).
  def judge_cache_enabled?
    ENV["EVAL_JUDGE_CACHE"] != "0"
  end

  # Print eval config state once at the start of a run.
  # Called from each eval test's setup via @@config_printed ||= pattern.
  def print_config_banner
    tier = defined?(EvalJudgeTier) ? EvalJudgeTier.tier_label : "unknown"
    puts ""
    puts "[EVAL CONFIG] Cache: #{enabled? ? 'ON' : 'OFF'} | " \
         "Judge cache: #{judge_cache_enabled? ? 'ON' : 'OFF'} | " \
         "Judge tier: #{tier} | " \
         "Clear: #{ENV['EVAL_CACHE_CLEAR'] == '1' ? 'ON' : 'OFF'} | " \
         "Verbose: #{ENV['EVAL_VERBOSE'] == '1' ? 'ON' : 'OFF'}"
    puts ""
  end

  def cache_dir
    CACHE_DIR
  end

  def suite_dir(suite)
    CACHE_DIR.join(suite.to_s)
  end

  # Call at start of each eval suite's setup. Clears cache if EVAL_CACHE_CLEAR=1.
  def maybe_clear!
    return unless ENV["EVAL_CACHE_CLEAR"] == "1"

    clear_all!
    puts "[EVAL CACHE] Cleared all cached results from #{CACHE_DIR}"
  end

  def clear_all!
    Dir.glob(CACHE_DIR.join("**/*.json")).each do |f|
      # Preserve manifest files (leading underscore, e.g. _traced_deps.json)
      next if File.basename(f).start_with?("_")

      File.delete(f)
    rescue Errno::ENOENT
      # Already deleted by parallel process — safe to ignore
    end
  end

  # ─── Shared Read/Write ────────────────────────────────────

  # Read a cached entry. Returns parsed data hash or nil.
  # Optional block validates the data before returning — return false to reject.
  #
  #   EvalCache.read("x_threads", key) { |d| d[:tweets].is_a?(Array) }
  #
  def read(suite, key)
    return nil unless enabled?

    cache_file = suite_dir(suite).join("#{key}.json")
    return nil unless File.exist?(cache_file)

    raw = File.read(cache_file)
    wrapper = JSON.parse(raw, symbolize_names: true)

    # Reject entries from older cache format or different version
    return nil if wrapper[:_cache_version] != CACHE_VERSION

    data = wrapper[:data]

    # Run optional validation block
    if block_given? && !yield(data)
      puts "  [EVAL CACHE] Validation failed for #{suite}/#{key}, treating as miss"
      return nil
    end

    data
  rescue JSON::ParserError
    puts "  [EVAL CACHE] Corrupt JSON in #{suite}/#{key}, treating as miss"
    nil
  rescue Errno::ENOENT
    nil
  end

  # Write a cached entry atomically with metadata envelope.
  # Uses tmp file + File.rename for atomicity (same-filesystem guarantee).
  #
  #   EvalCache.write("x_threads", key, { tweets: [...] })
  #   EvalCache.write("chat", key, data, case_name: "must_cite_sources")
  #
  def write(suite, key, data, case_name: nil)
    return unless enabled?

    dir = suite_dir(suite)
    FileUtils.mkdir_p(dir)

    cache_file = dir.join("#{key}.json")
    tmp_file = dir.join(".#{key}.tmp.#{Process.pid}")

    wrapper = {
      _cache_version: CACHE_VERSION,
      _cached_at: Time.now.iso8601,
      _suite: suite.to_s,
      _case_name: case_name,
      data: data
    }

    File.write(tmp_file, JSON.pretty_generate(wrapper))
    File.rename(tmp_file, cache_file)
  rescue => e
    # Clean up tmp file on failure
    File.delete(tmp_file) if tmp_file && File.exist?(tmp_file)
    puts "  [EVAL CACHE] Write failed for #{suite}/#{key}: #{e.message}"
  end

  # ─── SHA Helpers ──────────────────────────────────────────

  # Compute a SHA from the contents of multiple source files.
  # Returns an 8-char hex string. Changes to ANY listed file invalidate the cache.
  def files_sha(file_paths)
    content = file_paths.map do |f|
      File.read(Rails.root.join(f))
    rescue Errno::ENOENT
      ""
    end.join
    Digest::SHA256.hexdigest(content)[0..7]
  end

  # Alias for clarity when computing judge file SHAs
  def judge_sha(file_paths)
    files_sha(file_paths)
  end

  # ─── Cache Validity (startup banner) ─────────────────────

  # Check if cached results are still valid for this suite.
  # Compares per-file SHAs from the last run's manifest against current source files.
  # Returns { valid: true|false|:unknown, current_sha:, changed_files: [...] }
  def check_cache_validity(suite, prompt_source_files)
    current_sha = files_sha(prompt_source_files)
    manifest_path = suite_dir(suite).join("_prompt_shas.json")

    unless File.exist?(manifest_path)
      return { valid: :unknown, current_sha: current_sha }
    end

    manifest = JSON.parse(File.read(manifest_path), symbolize_names: true)
    return { valid: true, current_sha: current_sha } if manifest[:composite_sha] == current_sha

    per_file = manifest[:per_file] || {}
    changed = prompt_source_files.select do |f|
      content = File.read(Rails.root.join(f)) rescue ""
      Digest::SHA256.hexdigest(content)[0..7] != per_file[f.to_sym]&.to_s
    end

    { valid: false, current_sha: current_sha, cached_sha: manifest[:composite_sha], changed_files: changed }
  rescue JSON::ParserError
    { valid: :unknown, current_sha: current_sha }
  end

  # Write per-file SHA manifest for the next run's startup banner.
  # Called after cache writes to persist which source files were used.
  def write_prompt_sha_manifest(suite, prompt_source_files)
    dir = suite_dir(suite)
    FileUtils.mkdir_p(dir)
    per_file = prompt_source_files.to_h do |f|
      content = File.read(Rails.root.join(f)) rescue ""
      [f, Digest::SHA256.hexdigest(content)[0..7]]
    end
    File.write(dir.join("_prompt_shas.json"), JSON.pretty_generate({
      composite_sha: files_sha(prompt_source_files),
      per_file: per_file,
      written_at: Time.now.iso8601
    }))
  end

  # ─── Cache Verification ──────────────────────────────────

  # Verify all cache entries. Returns { valid:, invalid:, orphaned:, entries: [] }
  def verify_all
    results = { valid: 0, invalid: 0, orphaned: 0, entries: [] }

    Dir.glob(CACHE_DIR.join("**/*.json")).each do |file|
      # Skip manifest files (leading underscore)
      next if File.basename(file).start_with?("_")

      entry = verify_entry(file)
      results[:entries] << entry
      results[entry[:status]] += 1
    end

    results
  end

  def verify_entry(file)
    parsed = JSON.parse(File.read(file), symbolize_names: true)

    if parsed[:_cache_version].nil?
      { file: file, status: :orphaned, reason: "No version (pre-migration format)" }
    elsif parsed[:_cache_version] != CACHE_VERSION
      { file: file, status: :invalid, reason: "Version #{parsed[:_cache_version]} != #{CACHE_VERSION}" }
    elsif parsed[:data].nil?
      { file: file, status: :invalid, reason: "No data key" }
    else
      { file: file, status: :valid, cached_at: parsed[:_cached_at], suite: parsed[:_suite] }
    end
  rescue JSON::ParserError
    { file: file, status: :invalid, reason: "Corrupt JSON" }
  rescue Errno::ENOENT
    { file: file, status: :invalid, reason: "File disappeared" }
  end
end
