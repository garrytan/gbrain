# frozen_string_literal: true

# Auto-discovers which source files influence an eval suite's output.
#
# Uses $LOADED_FEATURES snapshots in a forked subprocess to capture exactly
# which files Zeitwerk autoloads when a service class is referenced. The fork
# guarantees cold autoloads regardless of eager_load settings or test ordering.
#
#                      HOW IT WORKS
#                      ════════════
#   Parent process                  Forked child
#   ──────────────                  ────────────
#   FileTracer.trace(["PostGen"])
#       │                           snapshot $LOADED_FEATURES (before)
#       │                           Object.const_get("PostGen")  ← triggers Zeitwerk
#       │                           snapshot $LOADED_FEATURES (after)
#       │                           diff → write to pipe
#       │   ◄──── pipe ────         exit!(0)
#       │
#       ▼
#   ["app/services/post_generation_service.rb", ...]
#
# The traced files are stored per-suite in _traced_deps.json and compared
# against PROMPT_SOURCE_FILES to catch missing invalidation dependencies.
#
# No DB connections or LLM calls in the child. ~50ms per trace.

require "json"
require_relative "eval_cache"

module FileTracer
  module_function

  # Fork a child process to trace which files are autoloaded when referencing
  # the given service classes. Returns array of relative file paths.
  #
  #   FileTracer.trace(["PostGenerationService", "PostResearchService"])
  #   # => ["app/services/post_generation_service.rb", ...]
  #
  def trace(service_classes)
    reader, writer = IO.pipe

    pid = fork do
      reader.close
      before = $LOADED_FEATURES.dup

      # Trigger Zeitwerk autoloading by referencing each class
      service_classes.each do |klass_name|
        Object.const_get(klass_name)
      rescue NameError
        # Class doesn't exist — skip
      end

      after = $LOADED_FEATURES
      root = Rails.root.to_s

      files = (after - before)
        .select { |f| f.start_with?(root) }
        .select { |f| f.match?(%r{/(app|config|lib)/}) }
        .map { |f| f.sub("#{root}/", "") }
        .reject { |f| f.start_with?("app/assets") }
        .sort

      writer.write(JSON.generate(files))
      writer.close
      exit!(0) # Skip at_exit hooks — no cleanup needed in child
    end

    writer.close
    result = reader.read
    reader.close
    Process.wait(pid)

    JSON.parse(result)
  rescue => e
    puts "  [FILE TRACE] Fork failed: #{e.message}"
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
