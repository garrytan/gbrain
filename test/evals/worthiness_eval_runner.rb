# frozen_string_literal: true

require "yaml"
require "json"
require "digest"

# WorthinessEvalRunner tests the PostWorthinessEvaluator's decision-making
# Creates ephemeral ContentBundle objects with pre-set formatted_context
class WorthinessEvalRunner
  class EvalResult
    attr_reader :name, :passed, :failures, :worthy, :reasoning, :duration

    def initialize(name:, passed:, failures: [], worthy: nil, reasoning: nil, duration: 0)
      @name = name
      @passed = passed
      @failures = failures
      @worthy = worthy
      @reasoning = reasoning
      @duration = duration
    end

    def to_h
      {
        name: name,
        passed: passed,
        failures: failures,
        worthy: worthy,
        reasoning: reasoning,
        duration_ms: (duration * 1000).round
      }
    end
  end

  class << self
    def load_all_cases(base_path = nil)
      base_path ||= Rails.root.join("test/evals/cases/worthiness")
      cases = []

      Dir.glob("#{base_path}/**/*.yml").each do |file|
        yaml = YAML.safe_load(File.read(file), permitted_classes: [Symbol])
        yaml["file_path"] = file
        cases << yaml
      end

      cases
    end
  end

  def initialize(test_case)
    @test_case = test_case
  end

  def run
    start_time = Time.current

    # Create ephemeral ContentBundle with pre-set formatted context
    bundle = build_bundle

    # Run worthiness evaluation
    evaluator = PostWorthinessEvaluator.new(bundle)
    result = evaluator.send(:evaluate_with_tool_use)

    # Evaluate expectations
    failures = evaluate_expectations(result)

    duration = Time.current - start_time

    EvalResult.new(
      name: @test_case["name"],
      passed: failures.empty?,
      failures: failures,
      worthy: result[:worthy],
      reasoning: result[:reasoning],
      duration: duration
    )
  end

  private

  def build_bundle
    content_text = @test_case["content"]

    # Create an ephemeral ContentSource
    source = ContentSource.new(
      source_url: "https://eval-test.example.com/#{SecureRandom.hex(8)}",
      source_type: "tweet",
      title: "Eval Test Tweet",
      raw_content: content_text
    )

    # Create an ephemeral ContentBundle with formatted_context pre-set
    # This avoids needing the full formatter chain
    bundle = ContentBundle.new(
      root_content_source: source,
      bundle_type: "single",
      completeness_status: "complete",
      formatted_context: content_text,
      context_generated_at: Time.current
    )

    bundle
  end

  def evaluate_expectations(result)
    failures = []
    expectations = @test_case["expectations"] || []

    expectations.each do |expectation|
      failure = evaluate_expectation(expectation, result)
      failures << failure if failure
    end

    failures
  end

  def evaluate_expectation(expectation, result)
    case expectation["type"]
    when "worthy"
      unless result[:worthy] == true
        {
          type: "worthy",
          error: "Expected worthy=true, got #{result[:worthy]}",
          reasoning: result[:reasoning]
        }
      end
    when "not_worthy"
      unless result[:worthy] == false
        {
          type: "not_worthy",
          error: "Expected worthy=false, got #{result[:worthy]}",
          reasoning: result[:reasoning]
        }
      end
    when "reasoning_contains"
      patterns = expectation["patterns"] || []
      missing = patterns.reject { |p| result[:reasoning].to_s.downcase.include?(p.downcase) }
      unless missing.empty?
        {
          type: "reasoning_contains",
          error: "Reasoning missing patterns: #{missing.join(', ')}",
          missing: missing,
          reasoning_preview: result[:reasoning].to_s[0..200]
        }
      end
    else
      { type: expectation["type"], error: "Unknown expectation type" }
    end
  end
end
