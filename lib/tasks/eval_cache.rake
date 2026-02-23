# frozen_string_literal: true

namespace :eval do
  namespace :cache do
    desc "Verify all eval cache entries (check JSON validity, version, data presence)"
    task verify: :environment do
      require_relative "../../test/evals/support/eval_cache"

      results = EvalCache.verify_all

      puts "═══ Eval Cache Verification ═══"
      puts "  Cache dir:       #{EvalCache.cache_dir}"
      puts "  Current version: #{EvalCache::CACHE_VERSION}"
      puts "  Valid:           #{results[:valid]}"
      puts "  Invalid:         #{results[:invalid]}"
      puts "  Orphaned:        #{results[:orphaned]} (pre-migration format)"
      puts ""

      problem_entries = results[:entries].reject { |e| e[:status] == :valid }
      if problem_entries.any?
        puts "Problem entries:"
        problem_entries.each do |entry|
          puts "  [#{entry[:status].upcase}] #{entry[:file]}"
          puts "    Reason: #{entry[:reason]}" if entry[:reason]
        end
        puts ""
      end

      if results[:invalid] == 0 && results[:orphaned] == 0
        puts "✓ All #{results[:valid]} entries are valid."
      else
        puts "Run EVAL_CACHE_CLEAR=1 to clear invalid/orphaned entries on next eval run."
      end
    end

    desc "Show eval cache stats per suite (file count, disk usage)"
    task stats: :environment do
      require_relative "../../test/evals/support/eval_cache"

      suites = {}
      Dir.glob(EvalCache.cache_dir.join("**/*.json")).each do |file|
        suite = Pathname.new(file).relative_path_from(EvalCache.cache_dir).to_s.split("/").first
        suites[suite] ||= { count: 0, bytes: 0 }
        suites[suite][:count] += 1
        suites[suite][:bytes] += File.size(file)
      end

      puts "═══ Eval Cache Stats ═══"
      puts "  Cache dir: #{EvalCache.cache_dir}"
      puts ""
      puts "  #{"Suite".ljust(25)} #{"Files".rjust(6)}  #{"Size".rjust(10)}"
      puts "  #{"-" * 45}"

      suites.sort_by { |name, _| name }.each do |name, info|
        size = format_bytes(info[:bytes])
        puts "  #{name.ljust(25)} #{info[:count].to_s.rjust(6)}  #{size.rjust(10)}"
      end

      total_files = suites.values.sum { |i| i[:count] }
      total_bytes = suites.values.sum { |i| i[:bytes] }
      puts "  #{"-" * 45}"
      puts "  #{"TOTAL".ljust(25)} #{total_files.to_s.rjust(6)}  #{format_bytes(total_bytes).rjust(10)}"
    end

    desc "Compare traced file dependencies against PROMPT_SOURCE_FILES per runner"
    task traced_files: :environment do
      require_relative "../../test/evals/support/eval_cache"
      require_relative "../../test/evals/support/file_tracer"

      # Load all runners that define PROMPT_SOURCE_FILES
      runner_files = Dir.glob(Rails.root.join("test/evals/*_eval_runner.rb"))

      puts "═══ Eval Cache: Traced Dependencies vs PROMPT_SOURCE_FILES ═══"
      puts ""

      runner_files.sort.each do |runner_file|
        runner_name = File.basename(runner_file, ".rb")
        require_relative "../../test/evals/#{runner_name}"

        # Find the runner class
        class_name = runner_name.camelize
        klass = Object.const_get(class_name) rescue next

        next unless klass.const_defined?(:PROMPT_SOURCE_FILES)
        next unless klass.const_defined?(:SUITE_NAME)

        suite_name = klass::SUITE_NAME
        prompt_files = klass::PROMPT_SOURCE_FILES
        traced = FileTracer.read_manifest(suite_name)

        puts "  ─── #{suite_name} (#{runner_name}) ───"

        if traced.empty?
          puts "    No trace manifest found. Run evals with EVAL_CACHE_CLEAR=1 to generate."
          puts ""
          next
        end

        relevant_traced = traced
          .select { |f| f.end_with?(".rb") }
          .reject { |f| f.start_with?("config/initializers") }

        missing = relevant_traced - prompt_files
        extra = prompt_files - relevant_traced

        if missing.any?
          puts "    ✗ #{missing.size} files loaded but NOT in PROMPT_SOURCE_FILES:"
          missing.each { |f| puts "      + #{f}" }
        end

        if extra.any?
          puts "    ? #{extra.size} files in PROMPT_SOURCE_FILES but NOT in trace:"
          extra.each { |f| puts "      - #{f}" }
        end

        if missing.empty? && extra.empty?
          puts "    ✓ Perfect match (#{prompt_files.size} files)"
        end
        puts ""
      end
    end

    def format_bytes(bytes)
      if bytes >= 1024 * 1024
        "#{(bytes / 1024.0 / 1024.0).round(1)} MB"
      elsif bytes >= 1024
        "#{(bytes / 1024.0).round(1)} KB"
      else
        "#{bytes} B"
      end
    end
  end
end
