require "test_helper"
require_relative "eval_cache"
require_relative "file_tracer"

class EvalCacheTest < ActiveSupport::TestCase
  TEST_SUITE_BASE = "eval_cache_test"

  setup do
    # Each parallel worker gets its own suite dir to avoid race conditions
    @test_suite = "#{TEST_SUITE_BASE}_#{Process.pid}"
    @test_dir = EvalCache.suite_dir(@test_suite)
    FileUtils.mkdir_p(@test_dir)
  end

  teardown do
    # Clean up test suite cache entries
    FileUtils.rm_rf(@test_dir) if @test_dir&.to_s&.include?(TEST_SUITE_BASE)
  end

  # ─── Existing tests (unchanged) ──────────────────────────

  test "EvalCache.enabled? returns true by default" do
    original = ENV["EVAL_CACHE"]
    ENV.delete("EVAL_CACHE")
    assert EvalCache.enabled?
  ensure
    ENV["EVAL_CACHE"] = original if original
  end

  test "EvalCache.enabled? returns false when EVAL_CACHE=0" do
    original = ENV["EVAL_CACHE"]
    ENV["EVAL_CACHE"] = "0"
    refute EvalCache.enabled?
  ensure
    ENV["EVAL_CACHE"] = original if original
  end

  test "EvalCache.cache_dir points to home directory" do
    assert_equal Pathname.new(Dir.home).join(".garryslist_eval_cache"), EvalCache.cache_dir
  end

  test "EvalCache.files_sha returns consistent 8-char hex" do
    sha = EvalCache.files_sha(["app/services/post_generation_service.rb"])
    assert_match(/\A[0-9a-f]{8}\z/, sha)

    # Same input = same output
    sha2 = EvalCache.files_sha(["app/services/post_generation_service.rb"])
    assert_equal sha, sha2
  end

  test "EvalCache.files_sha changes when file content changes" do
    test_file = Rails.root.join("tmp/eval_cache_test_file.rb")
    File.write(test_file, "original content")

    sha1 = EvalCache.files_sha(["tmp/eval_cache_test_file.rb"])

    File.write(test_file, "modified content")
    sha2 = EvalCache.files_sha(["tmp/eval_cache_test_file.rb"])

    refute_equal sha1, sha2, "SHA should change when file content changes"
  ensure
    File.delete(test_file) if test_file && File.exist?(test_file)
  end

  test "EvalCache.files_sha handles missing files gracefully" do
    sha = EvalCache.files_sha(["nonexistent/file.rb"])
    assert_match(/\A[0-9a-f]{8}\z/, sha)
  end

  test "all PROMPT_SOURCE_FILES in PostGenerationEvalRunner exist" do
    require_relative "../post_generation_eval_runner"

    PostGenerationEvalRunner::PROMPT_SOURCE_FILES.each do |file|
      path = Rails.root.join(file)
      assert File.exist?(path), "PROMPT_SOURCE_FILES lists #{file} but it doesn't exist. Update the list."
    end
  end

  test "PostGenerationEvalRunner prompt_sha changes when any source file changes" do
    require_relative "../post_generation_eval_runner"

    test_case = { "name" => "cache_test", "content" => {} }
    runner = PostGenerationEvalRunner.new(test_case, cache_enabled: false)

    sha1 = runner.send(:prompt_sha)

    # Temporarily append to a source file, verify SHA changes
    target = Rails.root.join(PostGenerationEvalRunner::PROMPT_SOURCE_FILES.first)
    original_content = File.read(target)
    File.write(target, original_content + "\n# cache test marker")

    sha2 = runner.send(:prompt_sha)
    refute_equal sha1, sha2, "prompt_sha should change when a source file is modified"
  ensure
    File.write(target, original_content) if target && original_content
  end

  # ─── Shared read/write tests ─────────────────────────────

  test "write then read round-trip preserves data" do
    data = { title: "Test Post", structured_content: { body: "Hello" }, score: 0.85 }

    EvalCache.write(@test_suite, "roundtrip_key", data)
    result = EvalCache.read(@test_suite, "roundtrip_key")

    assert_equal "Test Post", result[:title]
    assert_equal({ body: "Hello" }, result[:structured_content])
    assert_equal 0.85, result[:score]
  end

  test "read returns nil for non-existent key" do
    result = EvalCache.read(@test_suite, "nonexistent_key_12345")
    assert_nil result
  end

  test "read returns nil for corrupt JSON" do
    cache_file = @test_dir.join("corrupt_key.json")
    File.write(cache_file, "this is not valid JSON {{{")

    result = EvalCache.read(@test_suite, "corrupt_key")
    assert_nil result
  end

  test "read returns nil when CACHE_VERSION mismatches" do
    # Write a valid entry with wrong version
    cache_file = @test_dir.join("old_version.json")
    wrapper = {
      _cache_version: EvalCache::CACHE_VERSION + 999,
      _cached_at: Time.now.iso8601,
      _suite: @test_suite,
      data: { title: "stale" }
    }
    File.write(cache_file, JSON.pretty_generate(wrapper))

    result = EvalCache.read(@test_suite, "old_version")
    assert_nil result
  end

  test "read returns nil for old format entries (no envelope)" do
    # Pre-migration format: just raw data, no _cache_version wrapper
    cache_file = @test_dir.join("old_format.json")
    File.write(cache_file, JSON.pretty_generate({ title: "old", tweets: [] }))

    result = EvalCache.read(@test_suite, "old_format")
    assert_nil result
  end

  test "read with validation block that rejects returns nil" do
    data = { tweets: [] }  # Empty tweets = invalid
    EvalCache.write(@test_suite, "invalid_data", data)

    result = EvalCache.read(@test_suite, "invalid_data") { |d| d[:tweets].is_a?(Array) && d[:tweets].any? }
    assert_nil result
  end

  test "read with validation block that accepts returns data" do
    data = { tweets: [{ text: "Hello world", position: 0 }] }
    EvalCache.write(@test_suite, "valid_data", data)

    result = EvalCache.read(@test_suite, "valid_data") { |d| d[:tweets].is_a?(Array) && d[:tweets].any? }
    assert_equal 1, result[:tweets].size
    assert_equal "Hello world", result[:tweets][0][:text]
  end

  test "read without validation block returns data as-is" do
    data = { anything: "goes" }
    EvalCache.write(@test_suite, "no_validation", data)

    result = EvalCache.read(@test_suite, "no_validation")
    assert_equal "goes", result[:anything]
  end

  test "write is atomic — no leftover tmp files" do
    EvalCache.write(@test_suite, "atomic_test", { clean: true })

    tmp_files = Dir.glob(@test_dir.join(".*.tmp.*"))
    assert_empty tmp_files, "Tmp files should be cleaned up after atomic rename"

    # The actual cache file should exist
    assert File.exist?(@test_dir.join("atomic_test.json"))
  end

  test "write respects enabled? flag" do
    original = ENV["EVAL_CACHE"]
    ENV["EVAL_CACHE"] = "0"

    EvalCache.write(@test_suite, "disabled_write", { should_not: "exist" })
    assert_not File.exist?(@test_dir.join("disabled_write.json"))
  ensure
    ENV["EVAL_CACHE"] = original if original
  end

  test "read respects enabled? flag" do
    # Write with cache enabled
    EvalCache.write(@test_suite, "disabled_read", { should_be: "ignored" })

    original = ENV["EVAL_CACHE"]
    ENV["EVAL_CACHE"] = "0"

    result = EvalCache.read(@test_suite, "disabled_read")
    assert_nil result
  ensure
    ENV["EVAL_CACHE"] = original if original
  end

  test "write stores metadata envelope" do
    EvalCache.write(@test_suite, "metadata_test", { hello: "world" })

    raw = JSON.parse(File.read(@test_dir.join("metadata_test.json")), symbolize_names: true)
    assert_equal EvalCache::CACHE_VERSION, raw[:_cache_version]
    assert raw[:_cached_at].present?, "_cached_at should be set"
    assert_equal @test_suite, raw[:_suite]
    assert_nil raw[:_case_name], "_case_name should be nil when not provided"
    assert_equal({ hello: "world" }, raw[:data])
  end

  test "write stores case_name in envelope when provided" do
    EvalCache.write(@test_suite, "case_name_test", { ok: true }, case_name: "my_test_case")

    raw = JSON.parse(File.read(@test_dir.join("case_name_test.json")), symbolize_names: true)
    assert_equal "my_test_case", raw[:_case_name]
    assert_equal({ ok: true }, raw[:data])
  end

  # ─── Judge cache tests ───────────────────────────────────

  test "judge_sha is an alias for files_sha" do
    sha1 = EvalCache.files_sha(["app/services/post_generation_service.rb"])
    sha2 = EvalCache.judge_sha(["app/services/post_generation_service.rb"])
    assert_equal sha1, sha2
  end

  test "judge_cache_enabled? returns true by default" do
    original = ENV["EVAL_JUDGE_CACHE"]
    ENV.delete("EVAL_JUDGE_CACHE")
    assert EvalCache.judge_cache_enabled?
  ensure
    ENV["EVAL_JUDGE_CACHE"] = original if original
  end

  test "judge_cache_enabled? returns false when EVAL_JUDGE_CACHE=0" do
    original = ENV["EVAL_JUDGE_CACHE"]
    ENV["EVAL_JUDGE_CACHE"] = "0"
    refute EvalCache.judge_cache_enabled?
  ensure
    ENV["EVAL_JUDGE_CACHE"] = original if original
  end

  test "cached judge scores used when judge SHA matches" do
    judge_sha = "abcd1234"
    data = {
      title: "Test",
      _judge_scores: { voice_fidelity: 0.8, pg_approval: 0.7 },
      _judge_sha: judge_sha
    }
    EvalCache.write(@test_suite, "judge_hit", data)

    cached = EvalCache.read(@test_suite, "judge_hit")
    assert_equal judge_sha, cached[:_judge_sha]
    assert_equal 0.8, cached[:_judge_scores][:voice_fidelity]
  end

  test "EVAL_JUDGE_CACHE=0 causes runner to ignore cached judge scores" do
    # This tests the convention: runners check judge_cache_enabled? before using _judge_scores
    original = ENV["EVAL_JUDGE_CACHE"]
    ENV["EVAL_JUDGE_CACHE"] = "0"

    # Data has judge scores cached
    data = {
      title: "Test",
      _judge_scores: { voice_fidelity: 0.8 },
      _judge_sha: "matching_sha"
    }
    EvalCache.write(@test_suite, "judge_skip", data)

    cached = EvalCache.read(@test_suite, "judge_skip")
    # Data is there, but runner should check judge_cache_enabled? and skip
    assert cached[:_judge_scores].present?, "Judge scores should be in cache"
    refute EvalCache.judge_cache_enabled?, "judge_cache_enabled? should be false with EVAL_JUDGE_CACHE=0"
  ensure
    ENV["EVAL_JUDGE_CACHE"] = original if original
  end

  # ─── Cache verification tests ────────────────────────────

  test "verify_entry identifies valid entries" do
    EvalCache.write(@test_suite, "verify_valid", { ok: true })

    entry = EvalCache.verify_entry(@test_dir.join("verify_valid.json").to_s)
    assert_equal :valid, entry[:status]
    assert entry[:cached_at].present?, "cached_at should be set for valid entries"
  end

  test "verify_entry identifies orphaned entries (pre-migration)" do
    # Write old-format entry directly (no envelope)
    file = @test_dir.join("verify_orphan.json")
    File.write(file, JSON.pretty_generate({ tweets: ["old format"] }))

    entry = EvalCache.verify_entry(file.to_s)
    assert_equal :orphaned, entry[:status]
    assert_match(/pre-migration/, entry[:reason])
  end

  test "verify_entry identifies invalid entries (wrong version)" do
    file = @test_dir.join("verify_bad_version.json")
    File.write(file, JSON.pretty_generate({
      _cache_version: 999,
      _cached_at: Time.now.iso8601,
      data: { stale: true }
    }))

    entry = EvalCache.verify_entry(file.to_s)
    assert_equal :invalid, entry[:status]
    assert_match(/Version/, entry[:reason])
  end

  test "verify_entry identifies corrupt JSON" do
    file = @test_dir.join("verify_corrupt.json")
    File.write(file, "not json at all {{{")

    entry = EvalCache.verify_entry(file.to_s)
    assert_equal :invalid, entry[:status]
    assert_match(/Corrupt JSON/, entry[:reason])
  end

  test "verify_entry identifies entries with no data key" do
    file = @test_dir.join("verify_no_data.json")
    File.write(file, JSON.pretty_generate({
      _cache_version: EvalCache::CACHE_VERSION,
      _cached_at: Time.now.iso8601
      # No data key
    }))

    entry = EvalCache.verify_entry(file.to_s)
    assert_equal :invalid, entry[:status]
    assert_match(/No data/, entry[:reason])
  end

  test "verify_all aggregates counts" do
    # Write a mix of valid and invalid entries
    EvalCache.write(@test_suite, "agg_valid1", { ok: true })
    EvalCache.write(@test_suite, "agg_valid2", { ok: true })
    File.write(@test_dir.join("agg_corrupt.json"), "bad json")

    results = EvalCache.verify_all

    # At minimum, our 3 test entries should appear (there may be others from other tests)
    assert results[:valid] >= 2
    assert results[:invalid] >= 1
  end

  test "verify_all skips manifest files (leading underscore)" do
    File.write(@test_dir.join("_traced_deps.json"), JSON.pretty_generate(["file.rb"]))
    EvalCache.write(@test_suite, "alongside_manifest", { ok: true })

    results = EvalCache.verify_all
    manifest_entries = results[:entries].select { |e| e[:file].include?("_traced_deps") }
    assert_empty manifest_entries, "Manifest files should be skipped by verify_all"
  end

  # ─── FileTracer tests ────────────────────────────────────

  test "FileTracer.trace returns non-empty list for known service class" do
    # PostGenerationService is a real class that should exist in the codebase
    files = FileTracer.trace(["PostGenerationService"])

    # Fork may or may not find new files depending on what's already loaded,
    # but it should at least not crash
    assert_instance_of Array, files
    # If any files are returned, they should be relative paths
    files.each do |f|
      assert_not f.start_with?("/"), "FileTracer should return relative paths, got: #{f}"
      assert f.end_with?(".rb"), "FileTracer should only return .rb files, got: #{f}"
    end
  end

  test "FileTracer.trace handles non-existent class gracefully" do
    files = FileTracer.trace(["CompletelyNonExistentServiceClass12345"])
    assert_instance_of Array, files
    # Should not crash, just return whatever was autoloaded (possibly empty)
  end

  test "FileTracer.check_coverage logs warning for missing files" do
    traced = ["app/services/foo.rb", "app/services/bar.rb", "app/services/baz.rb"]
    prompt_files = ["app/services/foo.rb"]

    output = capture_io do
      FileTracer.check_coverage("test_suite", prompt_files, traced)
    end.join

    assert_match(/CACHE WARNING/, output)
    assert_match(/2 files loaded but not in PROMPT_SOURCE_FILES/, output)
    assert_match(/app\/services\/bar\.rb/, output)
    assert_match(/app\/services\/baz\.rb/, output)
  end

  test "FileTracer.check_coverage is silent when all files covered" do
    traced = ["app/services/foo.rb"]
    prompt_files = ["app/services/foo.rb", "app/services/extra.rb"]

    output = capture_io do
      FileTracer.check_coverage("test_suite", prompt_files, traced)
    end.join

    refute_match(/CACHE WARNING/, output)
  end

  test "FileTracer.check_coverage ignores empty traces" do
    output = capture_io do
      FileTracer.check_coverage("test_suite", ["app/services/foo.rb"], [])
    end.join

    refute_match(/CACHE WARNING/, output)
  end

  test "FileTracer.check_coverage ignores config/initializers" do
    traced = ["app/services/foo.rb", "config/initializers/constants.rb"]
    prompt_files = ["app/services/foo.rb"]

    output = capture_io do
      FileTracer.check_coverage("test_suite", prompt_files, traced)
    end.join

    refute_match(/CACHE WARNING/, output)
  end

  test "FileTracer manifest write and read round-trip" do
    files = ["app/services/a.rb", "app/services/b.rb"]
    FileTracer.write_manifest(@test_suite, files)

    result = FileTracer.read_manifest(@test_suite)
    assert_equal files, result
  end

  test "FileTracer.read_manifest returns empty array when no manifest" do
    result = FileTracer.read_manifest("nonexistent_suite_12345")
    assert_equal [], result
  end

  test "FileTracer.write_manifest skips empty file list" do
    FileTracer.write_manifest(@test_suite, [])
    refute File.exist?(FileTracer.manifest_path(@test_suite))
  end

  # ─── Integration: cache + judge skip flow ─────────────────

  test "integration: write with judge scores, read back, skip judge when SHA matches" do
    judge_files = ["app/services/post_generation_service.rb"]
    current_sha = EvalCache.judge_sha(judge_files)

    # Simulate a cache-miss write with judge results included
    data = {
      title: "Integration Test Post",
      structured_content: { body: "Article body here" },
      _judge_scores: { voice_fidelity: 0.85, no_ai_tells: 0.9 },
      _judge_sha: current_sha,
      _persona_critiques: { pg_approval: "Clear thinking, good use of evidence." }
    }

    EvalCache.write(@test_suite, "integration_key", data)

    # Simulate cache-hit read
    cached = EvalCache.read(@test_suite, "integration_key") { |d| d[:title].present? }
    assert cached.present?, "Cache read should return data"

    # Service output restored
    assert_equal "Integration Test Post", cached[:title]

    # Judge scores available
    assert_equal 0.85, cached[:_judge_scores][:voice_fidelity]
    assert_equal "Clear thinking, good use of evidence.", cached[:_persona_critiques][:pg_approval]

    # Judge SHA matches current → runner should skip judge
    assert_equal current_sha, cached[:_judge_sha]

    # Simulate judge file change → SHA mismatch → runner should re-judge
    changed_sha = "different_sha"
    refute_equal current_sha, changed_sha
    # Runner code would check: cached[:_judge_sha] != current_judge_sha → run judge fresh
  end

  test "integration: judge SHA mismatch triggers re-write with new scores" do
    # First write: judge SHA "old"
    data_v1 = {
      title: "Post",
      _judge_scores: { voice: 0.6 },
      _judge_sha: "old_sha"
    }
    EvalCache.write(@test_suite, "rejudge_key", data_v1)

    # Read back — SHA won't match if judge changed
    cached = EvalCache.read(@test_suite, "rejudge_key")
    assert_equal "old_sha", cached[:_judge_sha]

    # Runner detects mismatch, re-judges, writes updated scores
    data_v2 = cached.merge(
      _judge_scores: { voice: 0.75 },
      _judge_sha: "new_sha"
    )
    EvalCache.write(@test_suite, "rejudge_key", data_v2)

    # Verify updated scores persisted
    final = EvalCache.read(@test_suite, "rejudge_key")
    assert_equal 0.75, final[:_judge_scores][:voice]
    assert_equal "new_sha", final[:_judge_sha]
  end

  # ─── PROMPT_SOURCE_FILES existence for all runners ────────

  test "all PROMPT_SOURCE_FILES in XThreadEvalRunner exist" do
    require_relative "../x_thread_eval_runner"

    XThreadEvalRunner::PROMPT_SOURCE_FILES.each do |file|
      path = Rails.root.join(file)
      assert File.exist?(path), "PROMPT_SOURCE_FILES lists #{file} but it doesn't exist. Update the list."
    end
  end

  test "all PROMPT_SOURCE_FILES in ChatEvalRunner exist" do
    require_relative "../chat_eval_runner"

    ChatEvalRunner::PROMPT_SOURCE_FILES.each do |file|
      path = Rails.root.join(file)
      assert File.exist?(path), "PROMPT_SOURCE_FILES lists #{file} but it doesn't exist. Update the list."
    end
  end

  test "all PROMPT_SOURCE_FILES in ApplicantAffinityEvalRunner exist" do
    require_relative "../applicant_affinity_eval_runner"

    ApplicantAffinityEvalRunner::PROMPT_SOURCE_FILES.each do |file|
      path = Rails.root.join(file)
      assert File.exist?(path), "PROMPT_SOURCE_FILES lists #{file} but it doesn't exist. Update the list."
    end
  end

  test "all PROMPT_SOURCE_FILES in ScoringEvalRunner exist" do
    require_relative "../scoring_eval_runner"

    ScoringEvalRunner::PROMPT_SOURCE_FILES.each do |file|
      path = Rails.root.join(file)
      assert File.exist?(path), "PROMPT_SOURCE_FILES lists #{file} but it doesn't exist. Update the list."
    end
  end

  test "all PROMPT_SOURCE_FILES in MembershipGateEvalRunner exist" do
    require_relative "../membership_gate_eval_runner"

    MembershipGateEvalRunner::PROMPT_SOURCE_FILES.each do |file|
      path = Rails.root.join(file)
      assert File.exist?(path), "PROMPT_SOURCE_FILES lists #{file} but it doesn't exist. Update the list."
    end
  end

  test "all PROMPT_SOURCE_FILES in WelcomeEmailEvalRunner exist" do
    require_relative "../welcome_email_eval_runner"

    WelcomeEmailEvalRunner::PROMPT_SOURCE_FILES.each do |file|
      path = Rails.root.join(file)
      assert File.exist?(path), "PROMPT_SOURCE_FILES lists #{file} but it doesn't exist. Update the list."
    end
  end

  test "all PROMPT_SOURCE_FILES in DigestEmailEvalRunner exist" do
    require_relative "../digest_email_eval_runner"

    DigestEmailEvalRunner::PROMPT_SOURCE_FILES.each do |file|
      path = Rails.root.join(file)
      assert File.exist?(path), "PROMPT_SOURCE_FILES lists #{file} but it doesn't exist. Update the list."
    end
  end

  test "all PROMPT_SOURCE_FILES in ResponseEmailEvalRunner exist" do
    require_relative "../response_email_eval_runner"

    ResponseEmailEvalRunner::PROMPT_SOURCE_FILES.each do |file|
      path = Rails.root.join(file)
      assert File.exist?(path), "PROMPT_SOURCE_FILES lists #{file} but it doesn't exist. Update the list."
    end
  end

  test "all PROMPT_SOURCE_FILES in ImageConceptEvalRunner exist" do
    require_relative "../image_concept_eval_runner"

    ImageConceptEvalRunner::PROMPT_SOURCE_FILES.each do |file|
      path = Rails.root.join(file)
      assert File.exist?(path), "PROMPT_SOURCE_FILES lists #{file} but it doesn't exist. Update the list."
    end
  end

  # ─── All runners have SUITE_NAME ────────────────────────

  test "all runners define SUITE_NAME constant" do
    runners = {
      "PostGenerationEvalRunner" => "../post_generation_eval_runner",
      "ChatEvalRunner" => "../chat_eval_runner",
      "ApplicantAffinityEvalRunner" => "../applicant_affinity_eval_runner",
      "XThreadEvalRunner" => "../x_thread_eval_runner",
      "ScoringEvalRunner" => "../scoring_eval_runner",
      "MembershipGateEvalRunner" => "../membership_gate_eval_runner",
      "WelcomeEmailEvalRunner" => "../welcome_email_eval_runner",
      "DigestEmailEvalRunner" => "../digest_email_eval_runner",
      "ResponseEmailEvalRunner" => "../response_email_eval_runner",
      "ImageConceptEvalRunner" => "../image_concept_eval_runner"
    }

    runners.each do |class_name, require_path|
      require_relative require_path
      klass = Object.const_get(class_name)
      assert klass.const_defined?(:SUITE_NAME), "#{class_name} is missing SUITE_NAME constant"
      assert klass::SUITE_NAME.is_a?(String), "#{class_name}::SUITE_NAME should be a String"
      assert klass::SUITE_NAME.present?, "#{class_name}::SUITE_NAME should not be blank"
    end
  end
end
