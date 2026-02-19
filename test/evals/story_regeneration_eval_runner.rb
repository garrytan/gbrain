# frozen_string_literal: true

require "yaml"
require "json"
require "digest"
require_relative "judges/story_regeneration_judge"
require_relative "support/eval_logger"

# StoryRegenerationEvalRunner tests the StoryRegenerationService's output quality
# Creates ephemeral Post/Story records from YAML, runs real regeneration, evaluates commentary
class StoryRegenerationEvalRunner
  class EvalResult
    attr_reader :name, :category, :passed, :failures, :story, :commentaries,
                :judge_scores, :judge_critique, :duration

    def initialize(name:, category:, passed:, failures: [], story: nil, commentaries: [],
                   judge_scores: nil, judge_critique: nil, duration: 0)
      @name = name
      @category = category
      @passed = passed
      @failures = failures
      @story = story
      @commentaries = commentaries
      @judge_scores = judge_scores
      @judge_critique = judge_critique
      @duration = duration
    end

    def to_h
      {
        name: name,
        category: category,
        passed: passed,
        failures: failures,
        story_title: story&.title,
        story_tldr: story&.tldr,
        commentaries: commentaries,
        judge_scores: judge_scores,
        judge_critique: judge_critique,
        duration_ms: (duration * 1000).round
      }
    end
  end

  class << self
    def load_all_cases(base_path = nil)
      base_path ||= Rails.root.join("test/evals/cases/story_regeneration")
      cases = []

      Dir.glob("#{base_path}/**/*.yml").each do |file|
        next if file.include?("/_legacy/")
        next if File.basename(file).start_with?("_")

        yaml = YAML.safe_load(File.read(file), permitted_classes: [Symbol])
        yaml["file_path"] = file
        yaml["category"] = "story_regeneration"
        cases << yaml
      end

      cases
    end
  end

  def initialize(test_case)
    @test_case = test_case
    @created_post_ids = []
    @created_story_id = nil
  end

  def run
    start_time = Time.current

    EvalLogger.start_persistent_log(@test_case["name"]) if defined?(EvalLogger) && EvalLogger.enabled?
    EvalLogger.step("Case: #{@test_case['name']}") if defined?(EvalLogger) && EvalLogger.enabled?

    # Create ephemeral test data
    story = create_test_data

    # Run real regeneration service
    AnthropicAdapter.any_instance.unstub(:chat)

    service = StoryRegenerationService.new(story)
    revision_instructions = @test_case["revision_instructions"]
    service.regenerate!(revision_instructions: revision_instructions)

    story.reload

    # Collect commentaries
    commentaries = story.story_posts.includes(:post).map do |sp|
      { post_id: sp.post_id, title: sp.post.title, commentary: sp.commentary }
    end

    # Build post context for judge
    post_context = format_post_context(story)

    # Evaluate basic expectations
    failures = evaluate_expectations(story, commentaries)

    # Run quality check (judge)
    judge_scores = nil
    judge_critique = nil
    quality_expectations = (@test_case["expectations"] || []).select { |e| e["type"] == "quality_check" }
    quality_expectations.each do |expectation|
      judge = StoryRegenerationJudge.new

      story_output = {
        title: story.title,
        tldr: story.tldr,
        post_commentaries: commentaries
      }

      judge_result = judge.evaluate(
        story_output,
        post_context,
        criteria: expectation["thresholds"] || {}
      )

      judge_scores = judge_result[:scores]
      judge_critique = judge_result[:critique]

      unless judge_result[:passed]
        judge_result[:failures].each { |f| failures << f }
      end
    end

    duration = Time.current - start_time

    EvalLogger.close_persistent_log if defined?(EvalLogger) && EvalLogger.enabled?

    EvalResult.new(
      name: @test_case["name"],
      category: "story_regeneration",
      passed: failures.empty?,
      failures: failures,
      story: story,
      commentaries: commentaries,
      judge_scores: judge_scores,
      judge_critique: judge_critique,
      duration: duration
    )
  ensure
    cleanup_test_data
  end

  private

  def create_test_data
    author = User.find_by(admin: true) || User.first

    # Create story first
    story = Story.create!(
      title: @test_case["story_title"] || "Test Story",
      tldr: @test_case["story_tldr"],
      status: "published",
      post_count: 0,
      latest_post_at: Time.current
    )
    @created_story_id = story.id

    # Create posts from YAML and add to story
    (@test_case["posts"] || []).each do |post_data|
      structured = {}
      structured["tldr"] = post_data["tldr"] if post_data["tldr"]
      structured["body"] = post_data["body"] if post_data["body"]

      post = Post.create!(
        title: post_data["title"],
        structured_content: structured,
        status: "published",
        visibility: "public",
        author: author,
        display_date: post_data["date"] ? Time.parse(post_data["date"]) : Time.current
      )

      # Assign channels if specified
      (post_data["channels"] || []).each do |channel_name|
        channel = Channel.find_by(name: channel_name) || Channel.find_by(display_name: channel_name)
        PostClassification.create!(post: post, channel: channel) if channel
      end

      story.add_post!(post)
      @created_post_ids << post.id
    end

    story.recompute_stats!
    story
  end

  def cleanup_test_data
    StoryPost.where(post_id: @created_post_ids).destroy_all
    Story.where(id: @created_story_id).destroy_all if @created_story_id
    PostClassification.where(post_id: @created_post_ids).destroy_all
    Post.where(id: @created_post_ids).destroy_all
  end

  def format_post_context(story)
    posts = story.posts.order(Arel.sql("COALESCE(posts.display_date, posts.created_at) ASC"))
    posts.each_with_index.map do |post, idx|
      channels = post.channels.map(&:display_name).join(", ")
      date = (post.display_date || post.created_at)&.strftime("%B %d, %Y")
      "- Post #{idx + 1}: \"#{post.title}\" [#{channels}] (#{date})\n  TLDR: #{post.tldr}"
    end.join("\n")
  end

  def evaluate_expectations(story, commentaries)
    failures = []

    (@test_case["expectations"] || []).each do |expectation|
      case expectation["type"]
      when "has_commentaries"
        with_commentary = commentaries.count { |c| c[:commentary].present? }
        min = expectation["min"] || commentaries.size
        unless with_commentary >= min
          failures << { type: :has_commentaries, error: "Expected at least #{min} commentaries, got #{with_commentary}" }
        end

      when "commentary_length"
        min_chars = expectation["min_chars"] || 100
        max_chars = expectation["max_chars"] || 600
        commentaries.each do |c|
          next unless c[:commentary].present?
          len = c[:commentary].length
          if len < min_chars
            failures << { type: :commentary_length, error: "Commentary for '#{c[:title].truncate(30)}' too short: #{len} chars (min #{min_chars})" }
          elsif len > max_chars
            failures << { type: :commentary_length, error: "Commentary for '#{c[:title].truncate(30)}' too long: #{len} chars (max #{max_chars})" }
          end
        end

      when "title_changed"
        if story.title == @test_case["story_title"]
          failures << { type: :title_changed, error: "Title was not regenerated (still '#{story.title}')" }
        end

      when "quality_check"
        # Handled separately (judge evaluation)
        nil
      end
    end

    failures
  end
end
