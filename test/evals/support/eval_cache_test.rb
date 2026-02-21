require "test_helper"
require_relative "eval_cache"

class EvalCacheTest < ActiveSupport::TestCase
  test "EvalCache.enabled? returns true by default" do
    # Cache is on by default (no env var set)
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
end
