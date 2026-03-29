# frozen_string_literal: true

require "test_helper"
require_relative "../../evals/support/eval_cache"
require_relative "../../evals/support/eval_cost_tracker"

class EvalCacheValidityTest < ActiveSupport::TestCase
  # Use a per-test suite name to avoid race conditions when parallel workers
  # share the same PID constant (forked after class load). Each test gets its
  # own cache directory so teardown can't delete another worker's mid-test data.
  def suite_name
    @suite_name ||= "test_cache_validity_#{Process.pid}_#{name}"
  end

  teardown do
    FileUtils.rm_rf(EvalCache.suite_dir(suite_name))
  end

  test "check_cache_validity with no manifest returns unknown" do
    result = EvalCache.check_cache_validity(suite_name, ["app/services/post_generation_service.rb"])
    assert_equal :unknown, result[:valid]
    assert result[:current_sha].present?
  end

  test "check_cache_validity with matching SHA returns valid" do
    files = ["app/services/post_generation_service.rb"]
    EvalCache.write_prompt_sha_manifest(suite_name, files)
    result = EvalCache.check_cache_validity(suite_name, files)
    assert_equal true, result[:valid]
  end

  test "check_cache_validity with changed file returns stale and lists changed files" do
    files = ["app/services/post_generation_service.rb"]
    EvalCache.write_prompt_sha_manifest(suite_name, files)

    # Simulate change by writing a fake manifest with wrong SHA
    manifest_path = EvalCache.suite_dir(suite_name).join("_prompt_shas.json")
    manifest = JSON.parse(File.read(manifest_path))
    manifest["composite_sha"] = "deadbeef"
    manifest["per_file"]["app/services/post_generation_service.rb"] = "deadbeef"
    File.write(manifest_path, JSON.generate(manifest))

    result = EvalCache.check_cache_validity(suite_name, files)
    assert_equal false, result[:valid]
    assert_includes result[:changed_files], "app/services/post_generation_service.rb"
  end

  test "write_prompt_sha_manifest roundtrip produces valid manifest" do
    files = ["app/services/post_generation_service.rb"]
    EvalCache.write_prompt_sha_manifest(suite_name, files)

    manifest_path = EvalCache.suite_dir(suite_name).join("_prompt_shas.json")
    manifest = JSON.parse(File.read(manifest_path))
    assert manifest["composite_sha"].present?
    assert manifest["per_file"].key?("app/services/post_generation_service.rb")
    assert manifest["written_at"].present?
  end

  test "check_cache_validity handles missing source file gracefully" do
    files = ["app/services/nonexistent_file_that_does_not_exist.rb"]
    result = EvalCache.check_cache_validity(suite_name, files)
    assert_equal :unknown, result[:valid]
  end

  test "check_cache_validity handles corrupt manifest JSON" do
    dir = EvalCache.suite_dir(suite_name)
    FileUtils.mkdir_p(dir)
    File.write(dir.join("_prompt_shas.json"), "not valid json {{{")

    result = EvalCache.check_cache_validity(suite_name, ["app/services/post_generation_service.rb"])
    assert_equal :unknown, result[:valid]
  end

  test "case_cost returns incremental cost between calls" do
    EvalCostTracker.reset!

    # No records — should return 0
    assert_equal 0.0, EvalCostTracker.case_cost

    # Record some tokens
    EvalCostTracker.record("claude-sonnet-4-6", 1000, 500)
    cost1 = EvalCostTracker.case_cost
    assert cost1 > 0, "Expected positive cost after recording tokens"

    # Second call with no new records — should return 0 (differential)
    cost2 = EvalCostTracker.case_cost
    assert_equal 0.0, cost2

    # Record more tokens — should return only the new cost
    EvalCostTracker.record("claude-sonnet-4-6", 2000, 1000)
    cost3 = EvalCostTracker.case_cost
    assert cost3 > 0, "Expected positive cost for new records"
    assert cost3 > cost1, "Expected higher cost for more tokens"
  end
end
