# frozen_string_literal: true

require "test_helper"
require_relative "post_generation_eval_runner"

class PostGenerationEvalRunnerTest < ActiveSupport::TestCase
  setup do
    @original_eval_model = ENV["EVAL_MODEL"]
  end

  teardown do
    if @original_eval_model
      ENV["EVAL_MODEL"] = @original_eval_model
    else
      ENV.delete("EVAL_MODEL")
    end
  end

  test "eval_model_key defaults to sonnet" do
    ENV.delete("EVAL_MODEL")
    assert_equal "sonnet", PostGenerationEvalRunner.eval_model_key
  end

  test "eval_model_key accepts opus_max" do
    ENV["EVAL_MODEL"] = "opus_max"
    assert_equal "opus_max", PostGenerationEvalRunner.eval_model_key
  end

  test "eval_thinking_mode maps sonnet to standard" do
    ENV["EVAL_MODEL"] = "sonnet"
    assert_equal :standard, PostGenerationEvalRunner.eval_thinking_mode
  end

  test "eval_thinking_mode maps opus_max to max_thinking" do
    ENV["EVAL_MODEL"] = "opus_max"
    assert_equal :max_thinking, PostGenerationEvalRunner.eval_thinking_mode
  end

  test "eval_model_key rejects invalid model" do
    ENV["EVAL_MODEL"] = "gpt4"
    error = assert_raises(RuntimeError) { PostGenerationEvalRunner.eval_model_key }
    assert_match(/Invalid EVAL_MODEL=gpt4/, error.message)
    assert_match(/sonnet, opus_max/, error.message)
  end
end
