# frozen_string_literal: true

# Auto-discovers which source files influence an eval suite's output.
#
# Spawns a fresh Ruby/Rails subprocess that references the service class to
# trigger Zeitwerk autoloading, captures the $LOADED_FEATURES diff, and returns
# the list of project files that were loaded. A fresh subprocess is required
# because the parent test process has already loaded the service classes —
# fork() inherits the parent's $LOADED_FEATURES, making the diff empty.
#
#                      HOW IT WORKS
#                      ════════════
#   Parent process                  Spawned subprocess (bin/rails runner)
#   ──────────────                  ────────────────────────────────────
#   FileTracer.trace(["PostGen"])
#       │                           snapshot $LOADED_FEATURES (before)
#       │                           Object.const_get("PostGen")  ← triggers Zeitwerk
#       │                           snapshot $LOADED_FEATURES (after)
#       │                           diff → write JSON to stdout
#       │   ◄──── stdout ────       exit
#       │
#       ▼
#   ["app/services/post_generation_service.rb", ...]
#
# The traced files are stored per-suite in _traced_deps.json and compared
# against PROMPT_SOURCE_FILES to catch missing invalidation dependencies.
#
# ~2-3s per trace (Rails boot). Runs once per suite on cache miss, not per test.

require "json"
require "open3"
require_relative "eval_cache"

module FileTracer
  module_function

  # Spawn a fresh subprocess to trace which files are autoloaded when
  # referencing the given service classes. Returns array of relative file paths.
  #
  #   FileTracer.trace(["PostGenerationService", "PostResearchService"])
  #   # => ["app/services/post_generation_service.rb", ...]
  #
  def trace(service_classes)
    # Build a small Ruby script that does the tracing in a fresh Rails env
    # SAFETY: service_classes must be hardcoded constants from eval runners, never user input.
    # These values are interpolated into a Ruby script executed via `bin/rails runner`.
    raise ArgumentError, "Invalid class name: #{service_classes.inspect}" if service_classes.any? { |c| c !~ /\A[A-Z][A-Za-z:0-9]+\z/ }
    class_list = service_classes.map { |c| %("#{c}") }.join(", ")

    script = <<~RUBY
      before = $LOADED_FEATURES.dup
      [#{class_list}].each { |k| Object.const_get(k) rescue nil }
      after = $LOADED_FEATURES
      root = Rails.root.to_s
      files = (after - before)
        .select { |f| f.start_with?(root) }
        .select { |f| f.match?(%r{/(app|config|lib)/}) }
        .map { |f| f.sub(root + "/", "") }
        .reject { |f| f.start_with?("app/assets") }
        .sort
      puts files.to_json
    RUBY

    stdout, stderr, status = Open3.capture3(
      "bin/rails", "runner", script,
      chdir: Rails.root.to_s
    )

    unless status.success?
      puts "  [FILE TRACE] Subprocess failed: #{stderr.lines.first&.chomp}"
      return []
    end

    # Find the JSON line in stdout (skip Rails boot noise)
    json_line = stdout.lines.map(&:strip).find { |l| l.start_with?("[") }
    return [] unless json_line

    JSON.parse(json_line)
  rescue => e
    puts "  [FILE TRACE] Trace failed: #{e.message}"
    []
  end

  # Compare traced deps against a runner's PROMPT_SOURCE_FILES.
  # Logs warnings for files that were loaded but aren't being tracked.
  def check_coverage(suite_name, prompt_source_files, traced_files)
    return if traced_files.empty?

    # Filter to files that matter for cache invalidation
    relevant_traced = traced_files
      .select { |f| f.end_with?(".rb") }
      .reject { |f| f.start_with?("config/initializers") }

    missing = relevant_traced - prompt_source_files

    if missing.any?
      puts "  [CACHE WARNING] #{missing.size} files loaded but not in PROMPT_SOURCE_FILES for #{suite_name}:"
      missing.each { |f| puts "    #{f}" }
      puts "  [CACHE WARNING] Run: bin/rails eval:cache:traced_files to see full diff"
    else
      puts "  [FILE TRACE] All #{relevant_traced.size} traced files covered by PROMPT_SOURCE_FILES for #{suite_name}"
    end
  end

  # ─── Per-Suite Manifest ──────────────────────────────────

  # Path to the traced deps manifest for a suite.
  # Stored alongside cache entries but prefixed with _ to skip verification.
  def manifest_path(suite_name)
    EvalCache.suite_dir(suite_name).join("_traced_deps.json")
  end

  # Read the stored manifest for a suite. Returns [] if none exists.
  def read_manifest(suite_name)
    path = manifest_path(suite_name)
    return [] unless File.exist?(path)

    JSON.parse(File.read(path))
  rescue JSON::ParserError
    []
  end

  # Write/update the traced deps manifest for a suite.
  # Survives cache clears (clear_all! only deletes non-_ files).
  def write_manifest(suite_name, files)
    return if files.empty?

    dir = EvalCache.suite_dir(suite_name)
    FileUtils.mkdir_p(dir)
    File.write(manifest_path(suite_name), JSON.pretty_generate(files))
  end
end
