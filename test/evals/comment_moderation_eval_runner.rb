# frozen_string_literal: true

require "yaml"

# CommentModerationEvalRunner tests the CommentModerationService scoring accuracy.
# Creates ephemeral Comment objects and scores them against expected ranges.
class CommentModerationEvalRunner
  class EvalResult
    attr_reader :name, :passed, :failures, :score, :reasoning, :duration

    def initialize(name:, passed:, failures: [], score: nil, reasoning: nil, duration: 0)
      @name = name
      @passed = passed
      @failures = failures
      @score = score
      @reasoning = reasoning
      @duration = duration
    end

    def to_h
      { name: name, passed: passed, failures: failures, score: score, reasoning: reasoning, duration_ms: (duration * 1000).round }
    end
  end

  class << self
    def load_all_cases(base_path = nil)
      base_path ||= Rails.root.join("test/evals/cases/comment_moderation")
      Dir.glob("#{base_path}/**/*.yml").map do |file|
        yaml = YAML.safe_load(File.read(file), permitted_classes: [Symbol])
        yaml["file_path"] = file
        yaml
      end
    end
  end

  def initialize(test_case)
    @test_case = test_case
  end

  def run
    start_time = Time.current

    comment = build_comment
    service = CommentModerationService.new(comment)
    result = service.score

    failures = evaluate_expectations(result)
    duration = Time.current - start_time

    EvalResult.new(
      name: @test_case["name"],
      passed: failures.empty?,
      failures: failures,
      score: result[:score],
      reasoning: result[:reasoning],
      duration: duration
    )
  end

  private

  def build_comment
    admin = User.find_by(admin: true) || User.first
    post = Post.new(title: @test_case["post_title"], author: admin, status: "published")
    user = User.new(name: @test_case["commenter_name"], email_address: "eval@test.com")

    Comment.new(
      body: @test_case["body"],
      post: post,
      user: user
    )
  end

  def evaluate_expectations(result)
    failures = []
    score = result[:score]

    if @test_case["expect_score_above"] && score <= @test_case["expect_score_above"]
      failures << "Expected score > #{@test_case['expect_score_above']}, got #{score}"
    end

    if @test_case["expect_score_below"] && score >= @test_case["expect_score_below"]
      failures << "Expected score < #{@test_case['expect_score_below']}, got #{score}"
    end

    failures
  end
end
