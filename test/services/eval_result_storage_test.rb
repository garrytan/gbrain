require "test_helper"
require_relative "../evals/support/eval_judge_tier"

class EvalResultStorageTest < ActiveSupport::TestCase
  setup do
    # Clear cached S3 client between tests
    EvalResultStorage.instance_variable_set(:@s3_client, nil)
  end

  test "upload stores JSON and markdown to S3" do
    mock_client = mock("s3_client")
    mock_client.expects(:put_object).twice
    EvalResultStorage.stubs(:s3_client).returns(mock_client)
    EvalResultStorage.stubs(:bucket).returns("test-bucket")
    CdnUrlService.stubs(:url).returns("https://cdn.example.com/test")

    results = { total: 1, passed: 1, all_results: [], git_sha: "abc123", hostname: "dev-mac" }
    urls = EvalResultStorage.upload(results, label: "test-branch")

    assert_match %r{eval-results/test-branch/}, urls[:json_key]
    assert_match %r{eval-results/test-branch/}, urls[:md_key]
    assert_match(/_1of1_test-branch\.json$/, urls[:json_key])
    assert_match(/_1of1_test-branch\.md$/, urls[:md_key])
  end

  test "list returns sorted JSON keys for label" do
    mock_client = mock("s3_client")
    mock_resp = OpenStruct.new(contents: [
      OpenStruct.new(key: "eval-results/main/2026-02-20_120000_5of5_main.json"),
      OpenStruct.new(key: "eval-results/main/2026-02-20_120000_5of5_main.md"),
      OpenStruct.new(key: "eval-results/main/2026-02-19_100000_4of5_main.json")
    ])
    mock_client.stubs(:list_objects_v2).returns(mock_resp)
    EvalResultStorage.stubs(:s3_client).returns(mock_client)
    EvalResultStorage.stubs(:bucket).returns("test-bucket")

    keys = EvalResultStorage.list("main")
    assert_equal 2, keys.count  # only .json files
    assert_equal "eval-results/main/2026-02-19_100000_4of5_main.json", keys.first  # sorted ascending
    assert_equal "eval-results/main/2026-02-20_120000_5of5_main.json", keys.last
  end

  test "latest fetches and parses most recent JSON" do
    mock_client = mock("s3_client")
    mock_list = OpenStruct.new(contents: [
      OpenStruct.new(key: "eval-results/main/2026-02-20_120000_5of5_main.json")
    ])
    mock_body = OpenStruct.new(body: StringIO.new('{"total": 5}'))
    mock_client.stubs(:list_objects_v2).returns(mock_list)
    mock_client.stubs(:get_object).returns(mock_body)
    EvalResultStorage.stubs(:s3_client).returns(mock_client)
    EvalResultStorage.stubs(:bucket).returns("test-bucket")

    result = EvalResultStorage.latest("main")
    assert_equal 5, result["total"]
  end

  test "latest returns nil when no results exist" do
    mock_client = mock("s3_client")
    mock_client.stubs(:list_objects_v2).returns(OpenStruct.new(contents: []))
    EvalResultStorage.stubs(:s3_client).returns(mock_client)
    EvalResultStorage.stubs(:bucket).returns("test-bucket")

    assert_nil EvalResultStorage.latest("nonexistent")
  end

  test "generate_markdown includes scores table and metadata" do
    results = {
      git_sha: "abc",
      git_branch: "garrytan/fix-thing",
      hostname: "garry-mbp",
      duration_seconds: 42,
      all_results: [
        { judge_scores: { pg_approval: 0.7, voice_fidelity: 0.8 }, thresholds: { pg_approval: 0.5 } }
      ],
      persona_critiques: { "pirate_wires" => "Strong voice but could be punchier." }
    }
    md = EvalResultStorage.send(:generate_markdown, results, "test", "2026-02-20")

    assert_includes md, "pg_approval"
    assert_includes md, "0.7"
    assert_includes md, "PASS"
    assert_includes md, "Strong voice"
    assert_includes md, "garrytan/fix-thing"
    assert_includes md, "garry-mbp"
    assert_includes md, "42s"
  end

  test "generate_markdown handles string keys (JSON round-trip)" do
    # After JSON.parse, keys are strings not symbols
    results = {
      "git_sha" => "def456",
      "git_branch" => "main",
      "hostname" => "ci-runner",
      "duration_seconds" => 100,
      "all_results" => [
        { "judge_scores" => { "pg_approval" => 0.6 }, "thresholds" => { "pg_approval" => 0.5 } }
      ]
    }
    md = EvalResultStorage.send(:generate_markdown, results, "main", "2026-02-20")

    assert_includes md, "def456"
    assert_includes md, "ci-runner"
    assert_includes md, "pg_approval"
    assert_includes md, "0.6"
  end

  test "auto_label uses EVAL_LABEL env var when set" do
    original = ENV["EVAL_LABEL"]
    ENV["EVAL_LABEL"] = "custom-label"
    assert_equal "custom-label", EvalResultStorage.auto_label
  ensure
    if original
      ENV["EVAL_LABEL"] = original
    else
      ENV.delete("EVAL_LABEL")
    end
  end

  test "auto_label falls back to sanitized branch name" do
    original = ENV["EVAL_LABEL"]
    ENV.delete("EVAL_LABEL")
    EvalResultStorage.stubs(:current_branch).returns("garrytan/fix-thing")
    assert_equal "garrytan_fix-thing", EvalResultStorage.auto_label
  ensure
    ENV["EVAL_LABEL"] = original if original
  end

  test "auto_label appends _control when VOICE_MODE is control" do
    ENV["VOICE_MODE"] = "control"
    EvalResultStorage.stubs(:current_branch).returns("garrytan/odo-workbench-v1")
    label = EvalResultStorage.auto_label
    assert_equal "garrytan_odo-workbench-v1_control", label
  ensure
    ENV.delete("VOICE_MODE")
  end

  test "auto_label unchanged for treatment voice mode (default)" do
    ENV.delete("VOICE_MODE")
    EvalResultStorage.stubs(:current_branch).returns("garrytan/odo-workbench-v1")
    label = EvalResultStorage.auto_label
    assert_equal "garrytan_odo-workbench-v1", label
  end

  test "auto_label unchanged when VOICE_MODE is explicitly treatment" do
    ENV["VOICE_MODE"] = "treatment"
    EvalResultStorage.stubs(:current_branch).returns("garrytan/odo-workbench-v1")
    label = EvalResultStorage.auto_label
    assert_equal "garrytan_odo-workbench-v1", label
  ensure
    ENV.delete("VOICE_MODE")
  end

  # --- deduplicate_results tests ---

  test "deduplicate_results keeps entry with longest duration per case" do
    results = {
      "total" => 3,
      "passed" => 3,
      "failed" => 0,
      "all_results" => [
        { "name" => "case_a", "duration_ms" => 200_000, "passed" => true, "judge_scores" => { "pg_approval" => 0.7 } },
        { "name" => "case_a", "duration_ms" => 50, "passed" => true, "judge_scores" => { "pg_approval" => 0.65 } },
        { "name" => "case_b", "duration_ms" => 150_000, "passed" => true, "judge_scores" => { "pg_approval" => 0.8 } }
      ]
    }

    deduped = EvalResultStorage.deduplicate_results(results)

    assert_equal 2, deduped["all_results"].size
    assert_equal 2, deduped["total"]
    assert_equal 2, deduped["passed"]
    assert_equal 0, deduped["failed"]

    names = deduped["all_results"].map { |r| r["name"] }
    assert_includes names, "case_a"
    assert_includes names, "case_b"

    # Kept the real run (200s), not the cache hit (50ms)
    case_a = deduped["all_results"].find { |r| r["name"] == "case_a" }
    assert_equal 200_000, case_a["duration_ms"]
    assert_equal 0.7, case_a["judge_scores"]["pg_approval"]
  end

  test "deduplicate_results corrects passed/failed counts" do
    results = {
      "total" => 4,
      "passed" => 3,
      "failed" => 1,
      "all_results" => [
        { "name" => "case_a", "duration_ms" => 100, "passed" => true },
        { "name" => "case_a", "duration_ms" => 200_000, "passed" => false },
        { "name" => "case_b", "duration_ms" => 150_000, "passed" => true },
        { "name" => "case_b", "duration_ms" => 80, "passed" => true }
      ]
    }

    deduped = EvalResultStorage.deduplicate_results(results)

    assert_equal 2, deduped["total"]
    # case_a kept 200s entry (failed), case_b kept 150s entry (passed)
    assert_equal 1, deduped["passed"]
    assert_equal 1, deduped["failed"]
  end

  test "deduplicate_results passes through when no duplicates" do
    results = {
      "total" => 2,
      "passed" => 2,
      "failed" => 0,
      "all_results" => [
        { "name" => "case_a", "duration_ms" => 200_000, "passed" => true },
        { "name" => "case_b", "duration_ms" => 150_000, "passed" => true }
      ]
    }

    deduped = EvalResultStorage.deduplicate_results(results)
    assert_equal 2, deduped["all_results"].size
    assert_equal 2, deduped["total"]
  end

  test "deduplicate_results handles empty all_results" do
    results = { "total" => 0, "all_results" => [] }
    deduped = EvalResultStorage.deduplicate_results(results)
    assert_equal results, deduped
  end

  test "aggregate_scores deduplicates before averaging" do
    results = {
      "all_results" => [
        { "name" => "case_a", "duration_ms" => 200_000, "judge_scores" => { "pg_approval" => 0.8 } },
        { "name" => "case_a", "duration_ms" => 50, "judge_scores" => { "pg_approval" => 0.5 } },
        { "name" => "case_b", "duration_ms" => 150_000, "judge_scores" => { "pg_approval" => 0.6 } }
      ]
    }

    scores = EvalResultStorage.aggregate_scores(results)

    # Should use case_a=0.8 (200s run) and case_b=0.6, mean = 0.7
    # NOT (0.8 + 0.5 + 0.6) / 3 = 0.633
    assert_in_delta 0.7, scores["pg_approval"], 0.001
  end

  test "auto_label appends _fast suffix when judge tier is fast" do
    original_label = ENV["EVAL_LABEL"]
    original_tier = ENV["EVAL_JUDGE_TIER"]
    ENV.delete("EVAL_LABEL")
    ENV["EVAL_JUDGE_TIER"] = "fast"
    EvalResultStorage.stubs(:current_branch).returns("garrytan/fix-thing")
    assert_equal "garrytan_fix-thing_fast", EvalResultStorage.auto_label
  ensure
    original_label ? ENV["EVAL_LABEL"] = original_label : ENV.delete("EVAL_LABEL")
    original_tier ? ENV["EVAL_JUDGE_TIER"] = original_tier : ENV.delete("EVAL_JUDGE_TIER")
  end

  test "auto_label appends _full suffix when judge tier is full" do
    original_label = ENV["EVAL_LABEL"]
    original_tier = ENV["EVAL_JUDGE_TIER"]
    ENV.delete("EVAL_LABEL")
    ENV["EVAL_JUDGE_TIER"] = "full"
    EvalResultStorage.stubs(:current_branch).returns("main")
    assert_equal "main_full", EvalResultStorage.auto_label
  ensure
    original_label ? ENV["EVAL_LABEL"] = original_label : ENV.delete("EVAL_LABEL")
    original_tier ? ENV["EVAL_JUDGE_TIER"] = original_tier : ENV.delete("EVAL_JUDGE_TIER")
  end

  test "auto_label has no suffix at standard tier (default)" do
    original_label = ENV["EVAL_LABEL"]
    original_tier = ENV["EVAL_JUDGE_TIER"]
    ENV.delete("EVAL_LABEL")
    ENV["EVAL_JUDGE_TIER"] = "standard"
    EvalResultStorage.stubs(:current_branch).returns("main")
    assert_equal "main", EvalResultStorage.auto_label
  ensure
    original_label ? ENV["EVAL_LABEL"] = original_label : ENV.delete("EVAL_LABEL")
    original_tier ? ENV["EVAL_JUDGE_TIER"] = original_tier : ENV.delete("EVAL_JUDGE_TIER")
  end

  test "sanitize_branch strips special characters but keeps hyphens and underscores" do
    assert_equal "garry_fix-thing", EvalResultStorage.sanitize_branch("garry/fix-thing")
    assert_equal "main", EvalResultStorage.sanitize_branch("main")
    assert_equal "feature_foo_bar", EvalResultStorage.sanitize_branch("feature/foo/bar")
    assert_equal "branch-with-hyphens", EvalResultStorage.sanitize_branch("branch-with-hyphens")
    assert_equal "under_score", EvalResultStorage.sanitize_branch("under_score")
  end
end
