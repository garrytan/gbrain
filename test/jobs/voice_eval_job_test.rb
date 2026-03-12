# frozen_string_literal: true

require "test_helper"

class VoiceEvalJobTest < ActiveSupport::TestCase
  test "skips non-pending runs" do
    run = VoiceLabRun.create!(
      user: users(:garry_tan),
      writing_voice: writing_voices(:garry_voice),
      model_tier: "fast",
      run_type: "eval",
      status: "completed",
      eval_suite: "post_generation",
      eval_tier: "quick",
      eval_label: "test_label"
    )

    # Should not attempt to spawn eval subprocess
    Process.expects(:spawn).never
    VoiceEvalJob.perform_now(run.id)
  end

  test "sets status to failed when eval process fails" do
    run = VoiceLabRun.create!(
      user: users(:garry_tan),
      writing_voice: writing_voices(:garry_voice),
      model_tier: "fast",
      run_type: "eval",
      status: "pending",
      eval_suite: "post_generation",
      eval_tier: "quick",
      eval_label: "test_label_#{SecureRandom.hex(4)}"
    )

    stub_eval_subprocess(exit_code: 1, output: "stdout output\nstderr error")

    VoiceEvalJob.perform_now(run.id)
    run.reload

    assert_equal "failed", run.status
    assert_includes run.error_message, "stderr error"
    assert run.completed_at.present?
  end

  test "sets status to completed when eval process succeeds" do
    run = VoiceLabRun.create!(
      user: users(:garry_tan),
      writing_voice: writing_voices(:garry_voice),
      model_tier: "fast",
      run_type: "eval",
      status: "pending",
      eval_suite: "post_generation",
      eval_tier: "quick",
      eval_label: "test_label_#{SecureRandom.hex(4)}"
    )

    stub_eval_subprocess(exit_code: 0, output: "eval output")
    raw_results = {
      "type" => "post_generation", "total" => 1, "passed" => 1, "failed" => 0,
      "all_results" => [
        { "name" => "test_case_1", "passed" => true, "judge_scores" => { "voice_fidelity" => 0.85, "pg_approval" => 0.90 } }
      ]
    }
    EvalResultStorage.stubs(:latest).returns(raw_results)

    VoiceEvalJob.perform_now(run.id)
    run.reload

    assert_equal "completed", run.status
    # Rich results include averages, summary, and per-test breakdown
    assert_equal({ "pg_approval" => 0.9, "voice_fidelity" => 0.85 }, run.scores["averages"])
    assert_equal 1, run.scores["test_cases"].length
    assert_equal true, run.scores["test_cases"].first["passed"]
    assert run.completed_at.present?
  end

  test "stores rich results even when eval has test failures" do
    run = VoiceLabRun.create!(
      user: users(:garry_tan),
      writing_voice: writing_voices(:garry_voice),
      model_tier: "fast",
      run_type: "eval",
      status: "pending",
      eval_suite: "post_generation",
      eval_tier: "quick",
      eval_label: "test_label_#{SecureRandom.hex(4)}"
    )

    stub_eval_subprocess(exit_code: 1, output: "17 runs, 18 assertions, 1 failures, 0 errors")
    raw_results = {
      "type" => "post_generation", "total" => 2, "passed" => 1, "failed" => 1,
      "all_results" => [
        { "name" => "test_pass", "passed" => true, "judge_scores" => { "pg_approval" => 0.85 } },
        { "name" => "test_fail", "passed" => false, "judge_scores" => { "pg_approval" => 0.30 } }
      ]
    }
    EvalResultStorage.stubs(:latest).returns(raw_results)

    VoiceEvalJob.perform_now(run.id)
    run.reload

    assert_equal "failed", run.status
    # Rich results are still stored even though the eval had failures
    assert_equal 2, run.scores["test_cases"].length
    assert run.scores["averages"].present?
    assert run.error_message.present?
    assert run.completed_at.present?
  end

  test "handles S3 miss gracefully" do
    run = VoiceLabRun.create!(
      user: users(:garry_tan),
      writing_voice: writing_voices(:garry_voice),
      model_tier: "fast",
      run_type: "eval",
      status: "pending",
      eval_suite: "post_generation",
      eval_tier: "quick",
      eval_label: "test_label_#{SecureRandom.hex(4)}"
    )

    stub_eval_subprocess(exit_code: 0, output: "eval output")
    EvalResultStorage.stubs(:latest).returns(nil)

    VoiceEvalJob.perform_now(run.id)
    run.reload

    assert_equal "failed", run.status
    assert_equal({}, run.scores)
    assert_includes run.error_message, "results not found"
  end

  private

  def stub_eval_subprocess(exit_code:, output:)
    fake_pid = 99999
    status = mock("process_status")
    status.stubs(:success?).returns(exit_code == 0)
    status.stubs(:exitstatus).returns(exit_code)

    # Write output to a real temp file so File.read works normally
    @output_file = Tempfile.new("eval_test_output")
    @output_file.write(output)
    @output_file.close

    Process.stubs(:spawn).returns(fake_pid)
    Process.stubs(:wait2).with(fake_pid).returns([fake_pid, status])
    # Intercept File.read to return our output for the eval output path
    original_file_read = File.method(:read)
    File.stubs(:read).with { |path| path.to_s.include?("eval_output_") }.returns(output)
    File.stubs(:read).with { |path| !path.to_s.include?("eval_output_") }.returns { |path| original_file_read.call(path) }
    File.stubs(:delete).with { |path| path.to_s.include?("eval_output_") }.returns(nil)
  end
end
