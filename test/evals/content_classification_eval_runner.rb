# frozen_string_literal: true

require "yaml"
require "json"

# ContentClassificationEvalRunner tests the ArticleContentClassifier against
# real ContentSource records from the dev database.
#
# Each YAML case references a content_source_id and expected classification.
# The runner loads the real record and runs the full classifier cascade.
class ContentClassificationEvalRunner
  class EvalResult
    attr_reader :name, :passed, :failures, :content_type, :confidence, :reason, :reasoning, :duration

    def initialize(name:, passed:, failures: [], content_type: nil, confidence: nil, reason: nil, reasoning: nil, duration: 0)
      @name = name
      @passed = passed
      @failures = failures
      @content_type = content_type
      @confidence = confidence
      @reason = reason
      @reasoning = reasoning
      @duration = duration
    end

    def to_h
      {
        name: name,
        passed: passed,
        failures: failures,
        content_type: content_type,
        confidence: confidence,
        reason: reason,
        reasoning: reasoning,
        duration_ms: (duration * 1000).round
      }
    end
  end

  class << self
    def load_all_cases(base_path = nil)
      base_path ||= Rails.root.join("test/evals/cases/content_classification")
      cases = []

      Dir.glob("#{base_path}/**/*.yml").each do |file|
        # Skip _legacy/ dirs and _-prefixed files
        next if file.include?("_legacy/")
        next if File.basename(file).start_with?("_")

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

    # Load the real ContentSource from dev database
    source = ContentSource.find_by(id: @test_case["content_source_id"])
    unless source
      return EvalResult.new(
        name: @test_case["name"],
        passed: false,
        failures: [{ type: "setup", error: "ContentSource #{@test_case['content_source_id']} not found in database" }],
        duration: Time.current - start_time
      )
    end

    # Run the classifier
    classifier = ArticleContentClassifier.new(source)
    result = classifier.classify

    # Evaluate expectations
    failures = evaluate_expectations(result)

    duration = Time.current - start_time

    EvalResult.new(
      name: @test_case["name"],
      passed: failures.empty?,
      failures: failures,
      content_type: result[:content_type],
      confidence: result[:confidence],
      reason: result[:reason],
      reasoning: result[:reasoning],
      duration: duration
    )
  rescue => e
    EvalResult.new(
      name: @test_case["name"],
      passed: false,
      failures: [{ type: "error", error: "#{e.class}: #{e.message}" }],
      duration: Time.current - start_time
    )
  end

  private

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
    when "content_type_is"
      expected = expectation["value"]
      if result[:content_type] != expected
        {
          type: "content_type_is",
          error: "Expected '#{expected}', got '#{result[:content_type]}'",
          expected: expected,
          actual: result[:content_type]
        }
      end
    when "content_type_in"
      allowed = expectation["values"] || []
      unless allowed.include?(result[:content_type])
        {
          type: "content_type_in",
          error: "Expected one of #{allowed.inspect}, got '#{result[:content_type]}'",
          expected: allowed,
          actual: result[:content_type]
        }
      end
    when "content_type_not"
      forbidden = expectation["value"]
      if result[:content_type] == forbidden
        {
          type: "content_type_not",
          error: "Should NOT be '#{forbidden}', but it was",
          forbidden: forbidden,
          actual: result[:content_type]
        }
      end
    when "confidence_is"
      expected = expectation["value"]
      if result[:confidence] != expected
        {
          type: "confidence_is",
          error: "Expected confidence '#{expected}', got '#{result[:confidence]}'",
          expected: expected,
          actual: result[:confidence]
        }
      end
    when "reason_is"
      expected = expectation["value"]
      if result[:reason] != expected
        {
          type: "reason_is",
          error: "Expected reason '#{expected}', got '#{result[:reason]}'",
          expected: expected,
          actual: result[:reason]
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
