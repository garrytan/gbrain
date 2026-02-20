# frozen_string_literal: true

require "yaml"
require "json"
require_relative "fixtures/commentary_fixture_loader"

# CommentaryEvalRunner tests the ArticleCommentaryAnalyzer against
# article fixtures loaded from JSON files in test/evals/fixtures/.
#
# Each YAML case references a fixture_name and expectations about
# commentary_quality_score, violation severities, and sub-types.
class CommentaryEvalRunner
  class EvalResult
    attr_reader :name, :passed, :failures, :quality_score,
                :violation_scores, :figure_sentiments, :topic_tags,
                :implied_beliefs, :key_concerns, :duration

    def initialize(name:, passed:, failures: [], quality_score: nil,
                   violation_scores: nil, figure_sentiments: nil, topic_tags: nil,
                   implied_beliefs: nil, key_concerns: nil, duration: 0)
      @name = name
      @passed = passed
      @failures = failures
      @quality_score = quality_score
      @violation_scores = violation_scores
      @figure_sentiments = figure_sentiments
      @topic_tags = topic_tags
      @implied_beliefs = implied_beliefs
      @key_concerns = key_concerns
      @duration = duration
    end

    def to_h
      {
        name: name,
        passed: passed,
        failures: failures,
        quality_score: quality_score,
        violation_summary: violation_summary,
        figure_count: figure_sentiments&.length || 0,
        topic_tags: topic_tags,
        implied_beliefs_count: implied_beliefs&.length || 0,
        key_concerns: key_concerns,
        duration_ms: (duration * 1000).round
      }
    end

    private

    def violation_summary
      return {} unless violation_scores.is_a?(Hash)
      violation_scores.select { |_, v| v.is_a?(Hash) && v["severity"].to_i > 0 }
        .transform_values { |v|
          h = { "severity" => v["severity"].to_i }
          h["sub_type"] = v["sub_type"] if v["sub_type"].present?
          h
        }
    end
  end

  class << self
    def load_all_cases(base_path = nil)
      base_path ||= Rails.root.join("test/evals/cases/commentary")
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

    # Load fixture
    fixture_name = @test_case["fixture_name"]
    unless fixture_name
      return EvalResult.new(
        name: @test_case["name"],
        passed: false,
        failures: [{ type: "setup", error: "No fixture_name specified in test case" }],
        duration: Time.current - start_time
      )
    end

    source = CommentaryFixtureLoader.load(fixture_name)
    unless source
      return EvalResult.new(
        name: @test_case["name"],
        passed: false,
        failures: [{ type: "setup", error: "Fixture '#{fixture_name}' not found or failed to load" }],
        duration: Time.current - start_time
      )
    end

    # Run the full two-pass commentary analyzer
    result = ArticleCommentaryAnalyzer.new(source).analyze!

    failures = evaluate_expectations(result)
    duration = Time.current - start_time

    EvalResult.new(
      name: @test_case["name"],
      passed: failures.empty?,
      failures: failures,
      quality_score: result[:commentary_quality_score],
      violation_scores: result[:commentary_violation_scores],
      figure_sentiments: result[:figure_sentiments],
      topic_tags: result[:topic_tags],
      implied_beliefs: result[:implied_beliefs],
      key_concerns: result[:key_concerns],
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
    when "quality_score_range"
      score = result[:commentary_quality_score]
      min = expectation["min"]
      max = expectation["max"]
      unless score >= min && score <= max
        {
          type: "quality_score_range",
          error: "Commentary quality #{score} not in range [#{min}, #{max}]",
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

    when "sub_type_present"
      violation = expectation["violation"]
      expected_sub_type = expectation["value"]
      scores = result[:commentary_violation_scores]
      actual_sub_type = scores.is_a?(Hash) && scores[violation].is_a?(Hash) ? scores[violation]["sub_type"] : nil
      if expected_sub_type && actual_sub_type != expected_sub_type
        {
          type: "sub_type_present",
          error: "#{violation} sub_type expected '#{expected_sub_type}', got '#{actual_sub_type}'",
          violation: violation,
          expected: expected_sub_type,
          actual: actual_sub_type
        }
      elsif !expected_sub_type && actual_sub_type.blank?
        {
          type: "sub_type_present",
          error: "#{violation} should have a sub_type but none found",
          violation: violation,
          actual: actual_sub_type
        }
      else
        nil
      end

    when "has_implied_beliefs"
      min_count = expectation["min_count"] || 1
      actual_count = (result[:implied_beliefs] || []).length
      unless actual_count >= min_count
        {
          type: "has_implied_beliefs",
          error: "Expected >= #{min_count} implied beliefs, got #{actual_count}",
          expected_min: min_count,
          actual: actual_count
        }
      end

    when "has_key_concerns"
      min_count = expectation["min_count"] || 1
      actual_count = (result[:key_concerns] || []).length
      unless actual_count >= min_count
        {
          type: "has_key_concerns",
          error: "Expected >= #{min_count} key concerns, got #{actual_count}",
          expected_min: min_count,
          actual: actual_count
        }
      end

    when "max_violations_flagged"
      max_count = expectation["max_count"]
      scores = result[:commentary_violation_scores]
      flagged = if scores.is_a?(Hash)
        scores.count { |_, v| v.is_a?(Hash) && v["severity"].to_i > 0 }
      else
        0
      end
      unless flagged <= max_count
        {
          type: "max_violations_flagged",
          error: "#{flagged} violations flagged, expected <= #{max_count}",
          expected_max: max_count,
          actual: flagged
        }
      end

    when "min_violations_flagged"
      min_count = expectation["min_count"]
      scores = result[:commentary_violation_scores]
      flagged = if scores.is_a?(Hash)
        scores.count { |_, v| v.is_a?(Hash) && v["severity"].to_i > 0 }
      else
        0
      end
      unless flagged >= min_count
        {
          type: "min_violations_flagged",
          error: "#{flagged} violations flagged, expected >= #{min_count}",
          expected_min: min_count,
          actual: flagged
        }
      end

    else
      { type: expectation["type"], error: "Unknown expectation type" }
    end
  end

  def violation_severity(result, violation_key)
    scores = result[:commentary_violation_scores]
    return 0 unless scores.is_a?(Hash)
    data = scores[violation_key]
    return 0 unless data.is_a?(Hash)
    data["severity"].to_i
  end
end
