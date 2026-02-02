# frozen_string_literal: true

require "yaml"
require "json"
require "digest"

# ScoringEvalRunner tests the AffinityScoreAgent's scoring behavior
# Creates ephemeral ContentSource objects and verifies scores fall within expected ranges
class ScoringEvalRunner
  class EvalResult
    attr_reader :name, :category, :passed, :failures, :score, :reasoning, :expected_range, :duration

    def initialize(name:, category:, passed:, failures: [], score: nil, reasoning: nil, expected_range: nil, duration: 0)
      @name = name
      @category = category
      @passed = passed
      @failures = failures
      @score = score
      @reasoning = reasoning
      @expected_range = expected_range
      @duration = duration
    end

    def to_h
      {
        name: name,
        category: category,
        passed: passed,
        failures: failures,
        score: score,
        reasoning: reasoning,
        expected_range: expected_range,
        duration_ms: (duration * 1000).round
      }
    end
  end

  class << self
    def load_all_cases(base_path = nil)
      base_path ||= Rails.root.join("test/evals/cases/scoring")
      cases = []

      Dir.glob("#{base_path}/**/*.yml").each do |file|
        yaml = YAML.safe_load(File.read(file), permitted_classes: [Symbol])
        yaml["file_path"] = file
        yaml["category"] = "scoring"
        cases << yaml
      end

      cases
    end

    def load_case(file_path)
      yaml = YAML.safe_load(File.read(file_path), permitted_classes: [Symbol])
      yaml["file_path"] = file_path
      yaml["category"] = "scoring"
      yaml
    end
  end

  def initialize(test_case, cache_enabled: false)
    @test_case = test_case
    @cache_enabled = cache_enabled
    @cache_dir = Rails.root.join("test/evals/cache/scoring")
  end

  def run
    start_time = Time.current

    # Create ephemeral content source
    content_source = create_content_source

    # Get score (with caching if enabled)
    result = get_score(content_source)

    # Evaluate expectations
    failures = evaluate_expectations(result)

    duration = Time.current - start_time

    # Clean up ephemeral record
    content_source.destroy if content_source.persisted?

    EvalResult.new(
      name: @test_case["name"],
      category: "scoring",
      passed: failures.empty?,
      failures: failures,
      score: result[:score],
      reasoning: result[:reasoning],
      expected_range: expected_score_range,
      duration: duration
    )
  end

  private

  def create_content_source
    content_config = @test_case["content"]

    # Find or create organization if specified
    organization = nil
    if content_config["organization"]
      organization = Organization.find_by(slug: content_config["organization"])
    end

    ContentSource.new(
      source_url: "https://eval-test.example.com/#{SecureRandom.hex(8)}",
      source_type: content_config["source_type"] || "blog_post",
      title: content_config["title"],
      author: content_config["author"],
      raw_content: content_config["raw_content"],
      organization: organization
    )
  end

  def get_score(content_source)
    cache_key = generate_cache_key

    if @cache_enabled && cached = read_cache(cache_key)
      return cached
    end

    # Run the actual scoring
    agent = AffinityScoreAgent.new(content_source)

    # We need to call the internal method since the object isn't persisted
    context = agent.send(:build_scoring_context)
    result = agent.send(:call_llm_for_score, context)

    write_cache(cache_key, result) if @cache_enabled

    result
  end

  def generate_cache_key
    input = {
      name: @test_case["name"],
      content: @test_case["content"],
      prompt_sha: prompt_sha
    }
    Digest::SHA256.hexdigest(input.to_json)[0..15]
  end

  def prompt_sha
    # Hash the system prompt to invalidate cache on changes
    Digest::SHA256.hexdigest(AffinityScoreAgent::SYSTEM_PROMPT)[0..7]
  end

  def read_cache(key)
    FileUtils.mkdir_p(@cache_dir)
    cache_file = @cache_dir.join("#{key}.json")
    return nil unless File.exist?(cache_file)

    JSON.parse(File.read(cache_file), symbolize_names: true)
  end

  def write_cache(key, data)
    FileUtils.mkdir_p(@cache_dir)
    cache_file = @cache_dir.join("#{key}.json")
    File.write(cache_file, JSON.pretty_generate(data))
  end

  def expected_score_range
    expectations = @test_case["expectations"] || []

    # Check for explicit score_range
    score_exp = expectations.find { |e| e["type"] == "score_range" }
    if score_exp
      return { min: score_exp["min"], max: score_exp["max"] }
    end

    # Check for score_positive (expected: >= threshold)
    pos_exp = expectations.find { |e| e["type"] == "score_positive" }
    if pos_exp
      threshold = pos_exp["threshold"] || 25
      return { min: threshold, max: 100, type: "positive" }
    end

    # Check for score_negative (expected: <= threshold)
    neg_exp = expectations.find { |e| e["type"] == "score_negative" }
    if neg_exp
      threshold = neg_exp["threshold"] || -25
      return { min: -100, max: threshold, type: "negative" }
    end

    # Check for score_neutral (expected: within +/- range)
    neut_exp = expectations.find { |e| e["type"] == "score_neutral" }
    if neut_exp
      range = neut_exp["range"] || 25
      return { min: -range, max: range, type: "neutral" }
    end

    nil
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
    when "score_range"
      evaluate_score_range(expectation, result[:score])
    when "score_positive"
      evaluate_score_positive(expectation, result[:score])
    when "score_negative"
      evaluate_score_negative(expectation, result[:score])
    when "score_neutral"
      evaluate_score_neutral(expectation, result[:score])
    when "reasoning_contains"
      evaluate_reasoning_contains(expectation, result[:reasoning])
    when "reasoning_excludes"
      evaluate_reasoning_excludes(expectation, result[:reasoning])
    else
      { type: expectation["type"], error: "Unknown expectation type" }
    end
  end

  def evaluate_score_range(expectation, score)
    min = expectation["min"] || -100
    max = expectation["max"] || 100

    if score < min || score > max
      return {
        type: "score_range",
        error: "Score #{score} outside expected range [#{min}, #{max}]",
        expected: { min: min, max: max },
        actual: score
      }
    end

    nil
  end

  def evaluate_score_positive(expectation, score)
    threshold = expectation["threshold"] || 25

    if score < threshold
      return {
        type: "score_positive",
        error: "Expected positive score (>= #{threshold}), got #{score}",
        threshold: threshold,
        actual: score
      }
    end

    nil
  end

  def evaluate_score_negative(expectation, score)
    threshold = expectation["threshold"] || -25

    if score > threshold
      return {
        type: "score_negative",
        error: "Expected negative score (<= #{threshold}), got #{score}",
        threshold: threshold,
        actual: score
      }
    end

    nil
  end

  def evaluate_score_neutral(expectation, score)
    range = expectation["range"] || 25

    if score.abs > range
      return {
        type: "score_neutral",
        error: "Expected neutral score (within +/- #{range}), got #{score}",
        range: range,
        actual: score
      }
    end

    nil
  end

  def evaluate_reasoning_contains(expectation, reasoning)
    patterns = expectation["patterns"] || []

    missing = patterns.reject do |pattern|
      reasoning.to_s.downcase.include?(pattern.downcase)
    end

    return nil if missing.empty?

    {
      type: "reasoning_contains",
      error: "Reasoning missing expected patterns",
      missing: missing,
      reasoning_preview: reasoning.to_s[0..200]
    }
  end

  def evaluate_reasoning_excludes(expectation, reasoning)
    patterns = expectation["patterns"] || []

    found = patterns.select do |pattern|
      reasoning.to_s.downcase.include?(pattern.downcase)
    end

    return nil if found.empty?

    {
      type: "reasoning_excludes",
      error: "Reasoning contains forbidden patterns",
      found: found,
      reasoning_preview: reasoning.to_s[0..200]
    }
  end
end
