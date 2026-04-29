# frozen_string_literal: true

require "test_helper"
require_relative "post_generation_eval_runner"

class PostGenerationEvalRunnerTest < ActiveSupport::TestCase
  setup do
    @original_eval_tier = ENV["EVAL_TIER"]
  end

  teardown do
    if @original_eval_tier
      ENV["EVAL_TIER"] = @original_eval_tier
    else
      ENV.delete("EVAL_TIER")
    end
  end

  test "eval_tier defaults to quick" do
    ENV.delete("EVAL_TIER")
    assert_equal "quick", PostGenerationEvalRunner.eval_tier
  end

  test "eval_tier accepts lfg" do
    ENV["EVAL_TIER"] = "lfg"
    assert_equal "lfg", PostGenerationEvalRunner.eval_tier
  end

  test "eval_tier accepts mega" do
    ENV["EVAL_TIER"] = "mega"
    assert_equal "mega", PostGenerationEvalRunner.eval_tier
  end

  test "eval_thinking_mode maps quick to standard" do
    ENV["EVAL_TIER"] = "quick"
    assert_equal :standard, PostGenerationEvalRunner.eval_thinking_mode
  end

  test "eval_thinking_mode maps lfg to max_thinking" do
    ENV["EVAL_TIER"] = "lfg"
    assert_equal :max_thinking, PostGenerationEvalRunner.eval_thinking_mode
  end

  test "eval_thinking_mode maps mega to max_thinking" do
    ENV["EVAL_TIER"] = "mega"
    assert_equal :max_thinking, PostGenerationEvalRunner.eval_thinking_mode
  end

  test "eval_synthesis? is false for quick" do
    ENV["EVAL_TIER"] = "quick"
    assert_equal false, PostGenerationEvalRunner.eval_synthesis?
  end

  test "eval_synthesis? is false for lfg" do
    ENV["EVAL_TIER"] = "lfg"
    assert_equal false, PostGenerationEvalRunner.eval_synthesis?
  end

  test "eval_synthesis? is true for mega" do
    ENV["EVAL_TIER"] = "mega"
    assert_equal true, PostGenerationEvalRunner.eval_synthesis?
  end

  test "eval_tier rejects invalid tier" do
    ENV["EVAL_TIER"] = "gpt4"
    error = assert_raises(RuntimeError) { PostGenerationEvalRunner.eval_tier }
    assert_match(/Invalid EVAL_TIER=gpt4/, error.message)
    assert_match(/quick, lfg, mega, revise, agent/, error.message)
  end

  # ─────────────────────────────────────────────────────────────────────────
  # Per-newsroom case routing (Code G)
  # ─────────────────────────────────────────────────────────────────────────

  test "build_bundle_from_test_case defaults to GL when no newsroom set" do
    runner = PostGenerationEvalRunner.new(
      { "name" => "test_default",
        "content" => {
          "tweets" => [
            { "raw_content" => "Sample content", "role" => "root", "author_username" => "garrytan" }
          ]
        } }
    )
    bundle = runner.send(:build_bundle_from_test_case)
    assert_equal "garrys-list", bundle.newsroom.slug
    assert_equal "garrys-list", bundle.root_content_source.newsroom.slug
  end

  test "build_bundle_from_test_case uses newsroom slug from YAML" do
    runner = PostGenerationEvalRunner.new(
      { "name" => "test_ra_routing",
        "newsroom" => "root-access",
        "content" => {
          "tweets" => [
            { "raw_content" => "Founder ops content", "role" => "root", "author_username" => "snowmaker" }
          ]
        } }
    )
    bundle = runner.send(:build_bundle_from_test_case)
    assert_equal "root-access", bundle.newsroom.slug
    assert_equal "root-access", bundle.root_content_source.newsroom.slug
  end
end
