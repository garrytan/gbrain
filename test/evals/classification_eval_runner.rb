# frozen_string_literal: true

require "yaml"
require "json"
require "digest"

# ClassificationEvalRunner tests the XPostClassifierService's channel assignment
# Creates ephemeral XPost objects and verifies they get classified into expected channels
class ClassificationEvalRunner
  class EvalResult
    attr_reader :name, :passed, :failures, :channel, :confidence, :reasoning, :duration

    def initialize(name:, passed:, failures: [], channel: nil, confidence: nil, reasoning: nil, duration: 0)
      @name = name
      @passed = passed
      @failures = failures
      @channel = channel
      @confidence = confidence
      @reasoning = reasoning
      @duration = duration
    end

    def to_h
      {
        name: name,
        passed: passed,
        failures: failures,
        channel: channel,
        confidence: confidence,
        reasoning: reasoning,
        duration_ms: (duration * 1000).round
      }
    end
  end

  class << self
    def load_all_cases(base_path = nil)
      base_path ||= Rails.root.join("test/evals/cases/classification")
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

    # Create ephemeral XPost (not persisted — we call classify_batch directly)
    xpost = build_xpost

    # Run classification
    classifier = XPostClassifierService.new(verbose: false)
    classifier.send(:load_channels!)
    results = classifier.send(:classify_batch, [xpost])
    result = results[0] || { channel_name: "ignored", confidence: "low", reasoning: "Parse error" }

    # Resolve channel name
    channel_name = result[:channel_name]

    # Evaluate expectations
    failures = evaluate_expectations(channel_name, result)

    duration = Time.current - start_time

    EvalResult.new(
      name: @test_case["name"],
      passed: failures.empty?,
      failures: failures,
      channel: channel_name,
      confidence: result[:confidence],
      reasoning: result[:reasoning],
      duration: duration
    )
  end

  private

  def build_xpost
    tweet_config = @test_case["tweet"]

    # Build an XPost in memory (uses fixture x_account)
    x_account = XAccount.find_by(username: "garrytan") || XAccount.first
    XPost.new(
      tweet_id: "eval_#{SecureRandom.hex(8)}",
      text: tweet_config["text"].strip,
      author_username: tweet_config["author_username"] || "garrytan",
      x_account: x_account,
      tweeted_at: Time.current,
      raw_api_response: {}
    )
  end

  def evaluate_expectations(channel_name, result)
    failures = []
    expectations = @test_case["expectations"] || []

    expectations.each do |expectation|
      failure = evaluate_expectation(expectation, channel_name, result)
      failures << failure if failure
    end

    failures
  end

  def evaluate_expectation(expectation, channel_name, result)
    case expectation["type"]
    when "channel_is"
      expected = expectation["channel"]
      if channel_name.to_s != expected.to_s
        {
          type: "channel_is",
          error: "Expected channel '#{expected}', got '#{channel_name}'",
          expected: expected,
          actual: channel_name
        }
      end
    when "channel_not"
      forbidden = expectation["channel"]
      if channel_name.to_s == forbidden.to_s
        {
          type: "channel_not",
          error: "Channel should NOT be '#{forbidden}', but it was",
          forbidden: forbidden,
          actual: channel_name
        }
      end
    when "worthy"
      # Channel should NOT be "ignored" (i.e., should be worthy or unclear)
      if channel_name.to_s == "ignored"
        {
          type: "worthy",
          error: "Expected worthy (non-ignored channel), got 'ignored'",
          actual: channel_name
        }
      end
    when "not_worthy"
      if channel_name.to_s != "ignored"
        {
          type: "not_worthy",
          error: "Expected 'ignored', got '#{channel_name}'",
          actual: channel_name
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
