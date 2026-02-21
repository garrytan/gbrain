# frozen_string_literal: true

require "yaml"
require "json"

# NewsBiasEvalRunner tests the ArticleBiasAnalyzer against real ContentSource
# records from the dev database.
#
# Each YAML case references a content_source_id and expectations about
# bias_score, quality_score, and violation severities.
class NewsBiasEvalRunner
  class EvalResult
    attr_reader :name, :passed, :failures, :bias_score, :quality_score,
                :violation_scores, :figure_sentiments, :topic_tags,
                :article_type, :duration

    def initialize(name:, passed:, failures: [], bias_score: nil, quality_score: nil,
                   violation_scores: nil, figure_sentiments: nil, topic_tags: nil,
                   article_type: nil, duration: 0)
      @name = name
      @passed = passed
      @failures = failures
      @bias_score = bias_score
      @quality_score = quality_score
      @violation_scores = violation_scores
      @figure_sentiments = figure_sentiments
      @topic_tags = topic_tags
      @article_type = article_type
      @duration = duration
    end

    def to_h
      {
        name: name,
        passed: passed,
        failures: failures,
        bias_score: bias_score,
        quality_score: quality_score,
        violation_summary: violation_summary,
        figure_count: figure_sentiments&.length || 0,
        topic_tags: topic_tags,
        article_type: article_type,
        duration_ms: (duration * 1000).round
      }
    end

    private

    def violation_summary
      return {} unless violation_scores.is_a?(Hash)
      violation_scores.select { |_, v| v.is_a?(Hash) && v["severity"].to_i > 0 }
        .transform_values { |v| v["severity"].to_i }
    end
  end

  class << self
    def load_all_cases(base_path = nil)
      base_path ||= Rails.root.join("test/evals/cases/news_bias")
      cases = []

      Dir.glob("#{base_path}/**/*.yml").each do |file|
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

    source = ContentSource.find_by(id: @test_case["content_source_id"])
    unless source
      return EvalResult.new(
        name: @test_case["name"],
        passed: false,
        failures: [{ type: "setup", error: "ContentSource #{@test_case['content_source_id']} not found" }],
        duration: Time.current - start_time
      )
    end

    # Run the full two-pass analyzer
    result = ArticleBiasAnalyzer.new(source).analyze!

    failures = evaluate_expectations(result)
    duration = Time.current - start_time

    EvalResult.new(
      name: @test_case["name"],
      passed: failures.empty?,
      failures: failures,
      bias_score: result[:bias_score],
      quality_score: result[:quality_score],
      violation_scores: result[:violation_scores],
      figure_sentiments: result[:figure_sentiments],
      topic_tags: result[:topic_tags],
      article_type: result[:article_type],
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
    when "bias_score_range"
      score = result[:bias_score]
      min = expectation["min"]
      max = expectation["max"]
      unless score >= min && score <= max
        {
          type: "bias_score_range",
          error: "Bias score #{score} not in range [#{min}, #{max}]",
          expected: { min: min, max: max },
          actual: score
        }
      end

    when "quality_score_range"
      score = result[:quality_score]
      min = expectation["min"]
      max = expectation["max"]
      unless score >= min && score <= max
        {
          type: "quality_score_range",
          error: "Quality score #{score} not in range [#{min}, #{max}]",
          expected: { min: min, max: max },
          actual: score
        }
      end

    when "violation_severity_at_least"
      violation = expectation["violation"]
      min_severity = expectation["severity"]
      actual = violation_severity(result, violation)
      unless actual >= min_severity
        {
          type: "violation_severity_at_least",
          error: "#{violation} severity #{actual}, expected >= #{min_severity}",
          violation: violation,
          expected_min: min_severity,
          actual: actual
        }
      end

    when "violation_severity_at_most"
      violation = expectation["violation"]
      max_severity = expectation["severity"]
      actual = violation_severity(result, violation)
      unless actual <= max_severity
        {
          type: "violation_severity_at_most",
          error: "#{violation} severity #{actual}, expected <= #{max_severity}",
          violation: violation,
          expected_max: max_severity,
          actual: actual
        }
      end

    when "has_figures"
      min_count = expectation["min_count"] || 1
      actual_count = (result[:figure_sentiments] || []).length
      unless actual_count >= min_count
        {
          type: "has_figures",
          error: "Expected >= #{min_count} figures, got #{actual_count}",
          expected_min: min_count,
          actual: actual_count
        }
      end

    when "has_topic_tags"
      expected_tags = expectation["tags"] || []
      actual_tags = result[:topic_tags] || []
      missing = expected_tags - actual_tags
      unless missing.empty?
        {
          type: "has_topic_tags",
          error: "Missing topic tags: #{missing.join(', ')}",
          expected: expected_tags,
          actual: actual_tags,
          missing: missing
        }
      end

    else
      { type: expectation["type"], error: "Unknown expectation type" }
    end
  end

  def violation_severity(result, violation_key)
    scores = result[:violation_scores]
    return 0 unless scores.is_a?(Hash)
    data = scores[violation_key]
    return 0 unless data.is_a?(Hash)
    data["severity"].to_i
  end
end
