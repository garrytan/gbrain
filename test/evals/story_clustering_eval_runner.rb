# frozen_string_literal: true

require "yaml"
require "json"
require "digest"
require_relative "judges/story_clustering_judge"
require_relative "support/eval_logger"

# StoryClusteringEvalRunner tests the StoryClusteringService's output quality
# Creates ephemeral Post/Story records from YAML, runs real clustering, evaluates results
class StoryClusteringEvalRunner
  class EvalResult
    attr_reader :name, :category, :passed, :failures, :stories, :judge_scores, :duration

    def initialize(name:, category:, passed:, failures: [], stories: nil, judge_scores: nil, duration: 0)
      @name = name
      @category = category
      @passed = passed
      @failures = failures
      @stories = stories
      @judge_scores = judge_scores
      @duration = duration
    end

    def to_h
      {
        name: name,
        category: category,
        passed: passed,
        failures: failures,
        story_titles: stories&.map(&:title),
        judge_scores: judge_scores,
        duration_ms: (duration * 1000).round
      }
    end
  end

  class << self
    def load_all_cases(base_path = nil)
      base_path ||= Rails.root.join("test/evals/cases/story_clustering")
      cases = []

      Dir.glob("#{base_path}/**/*.yml").each do |file|
        next if file.include?("/_legacy/")
        next if File.basename(file).start_with?("_")

        yaml = YAML.safe_load(File.read(file), permitted_classes: [Symbol])
        yaml["file_path"] = file
        yaml["category"] = "story_clustering"
        cases << yaml
      end

      cases
    end
  end

  def initialize(test_case)
    @test_case = test_case
    @created_post_ids = []
    @created_story_ids = []
  end

  def run
    start_time = Time.current

    EvalLogger.start_persistent_log(@test_case["name"]) if defined?(EvalLogger) && EvalLogger.enabled?
    EvalLogger.step("Case: #{@test_case['name']}") if defined?(EvalLogger) && EvalLogger.enabled?

    # Create ephemeral test data
    create_test_data

    # Run real clustering service
    service = StoryClusteringService.new
    revision_instructions = @test_case.dig("config", "revision_instructions")

    # Unstub AnthropicAdapter for real LLM call
    AnthropicAdapter.any_instance.unstub(:chat)

    result = service.compute!(newsroom: Newsroom.default, revision_instructions: revision_instructions)

    # Collect resulting stories
    resulting_stories = Story.where(status: "published").where.not(id: @pre_existing_story_ids || [])
    # Also include admin-edited stories we created
    admin_story_ids = @created_story_ids.select { |id| Story.find_by(id: id)&.admin_edited_at? }
    admin_stories = Story.where(id: admin_story_ids)
    all_result_stories = (resulting_stories.to_a + admin_stories.to_a).uniq(&:id)

    # Build post context for judge
    post_context = format_post_context

    # Evaluate expectations
    failures = evaluate_expectations(all_result_stories, result)

    # Run quality check if specified
    judge_scores = nil
    quality_expectations = (@test_case["expectations"] || []).select { |e| e["type"] == "quality_check" }
    quality_expectations.each do |expectation|
      admin_story_data = (@test_case["admin_stories"] || []).map do |s|
        { title: s["title"], tldr: s["tldr"] }
      end

      judge = StoryClusteringJudge.new
      clustering_output = all_result_stories.map do |s|
        { title: s.title, tldr: s.tldr, post_ids: s.post_ids }
      end

      judge_result = judge.evaluate(
        clustering_output,
        post_context,
        admin_stories: admin_story_data,
        criteria: expectation["thresholds"] || {}
      )

      judge_scores = judge_result[:scores]

      unless judge_result[:passed]
        judge_result[:failures].each do |f|
          failures << f
        end
      end
    end

    duration = Time.current - start_time

    EvalLogger.close_persistent_log if defined?(EvalLogger) && EvalLogger.enabled?

    EvalResult.new(
      name: @test_case["name"],
      category: "story_clustering",
      passed: failures.empty?,
      failures: failures,
      stories: all_result_stories,
      judge_scores: judge_scores,
      duration: duration
    )
  ensure
    cleanup_test_data
  end

  private

  def create_test_data
    author = User.find_by(admin: true) || User.first

    # Remember pre-existing stories to exclude from results
    @pre_existing_story_ids = Story.pluck(:id)

    # Create posts from YAML
    (@test_case["posts"] || []).each do |post_data|
      post = Post.create!(
        title: post_data["title"],
        structured_content: { "tldr" => post_data["tldr"], "body" => post_data["tldr"] },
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

      @created_post_ids << post.id
    end

    # Create admin-edited stories from YAML
    (@test_case["admin_stories"] || []).each do |story_data|
      # Convert excluded_post_ids_by_index to real IDs
      excluded_ids = (story_data["excluded_post_ids_by_index"] || []).map { |idx| @created_post_ids[idx] }.compact
      excluded_ids += (story_data["excluded_post_ids"] || [])

      story = Story.create!(
        title: story_data["title"],
        tldr: story_data["tldr"],
        status: story_data["status"] || "published",
        admin_edited_at: Time.current,
        excluded_post_ids: excluded_ids,
        revision_instructions: story_data["revision_instructions"]
      )

      # Assign posts to admin story
      (story_data["post_ids_by_index"] || []).each do |idx|
        post_id = @created_post_ids[idx]
        story.add_post!(Post.find(post_id)) if post_id
      end

      @created_story_ids << story.id
    end
  end

  def cleanup_test_data
    # Clean up in reverse order
    StoryPost.where(post_id: @created_post_ids).destroy_all
    Story.where(id: @created_story_ids).destroy_all
    # Clean up any stories created by clustering that reference our posts
    Story.where.not(id: @pre_existing_story_ids || []).find_each do |story|
      if (story.post_ids & @created_post_ids).any?
        story.destroy
      end
    end
    PostClassification.where(post_id: @created_post_ids).destroy_all
    Post.where(id: @created_post_ids).destroy_all
  end

  def format_post_context
    posts = Post.where(id: @created_post_ids)
    posts.map do |post|
      channels = post.channels.map(&:display_name).join(", ")
      "- Post ##{post.id}: \"#{post.title}\" [#{channels}]\n  TLDR: #{post.tldr}"
    end.join("\n")
  end

  def evaluate_expectations(stories, clustering_result)
    failures = []

    (@test_case["expectations"] || []).each do |expectation|
      case expectation["type"]
      when "min_stories"
        count = expectation["count"]
        unless stories.length >= count
          failures << { type: :min_stories, error: "Expected at least #{count} stories, got #{stories.length}" }
        end

      when "max_stories"
        count = expectation["count"]
        unless stories.length <= count
          failures << { type: :max_stories, error: "Expected at most #{count} stories, got #{stories.length}" }
        end

      when "story_contains_post"
        story_title_pattern = expectation["story_title_pattern"]
        post_index = expectation["post_index"]
        post_id = @created_post_ids[post_index]

        matching_story = stories.find { |s| s.title.match?(Regexp.new(story_title_pattern, Regexp::IGNORECASE)) }
        if matching_story
          unless matching_story.post_ids.include?(post_id)
            failures << { type: :story_contains_post, error: "Story '#{matching_story.title}' does not contain post ##{post_id} (index #{post_index})" }
          end
        else
          failures << { type: :story_contains_post, error: "No story matching '#{story_title_pattern}' found" }
        end

      when "admin_story_preserved"
        story_id_index = expectation["story_index"]
        story_id = @created_story_ids[story_id_index]
        original_title = expectation["original_title"]
        original_tldr = expectation["original_tldr"]

        story = Story.find_by(id: story_id)
        if story
          unless story.title == original_title
            failures << { type: :admin_story_preserved, error: "Admin story title changed from '#{original_title}' to '#{story.title}'" }
          end
          if original_tldr && story.tldr != original_tldr
            failures << { type: :admin_story_preserved, error: "Admin story TLDR changed" }
          end
          if story.archived?
            failures << { type: :admin_story_preserved, error: "Admin story was archived" }
          end
        else
          failures << { type: :admin_story_preserved, error: "Admin story #{story_id} was deleted" }
        end

      when "excluded_post_not_readded"
        story_id_index = expectation["story_index"]
        story_id = @created_story_ids[story_id_index]
        excluded_post_index = expectation["excluded_post_index"]
        excluded_post_id = @created_post_ids[excluded_post_index]

        story = Story.find_by(id: story_id)
        if story && story.post_ids.include?(excluded_post_id)
          failures << { type: :excluded_post_not_readded, error: "Excluded post ##{excluded_post_id} was re-added to story '#{story.title}'" }
        end

      when "created_count"
        expected = expectation["count"]
        actual = clustering_result[:created]
        unless actual == expected
          failures << { type: :created_count, error: "Expected #{expected} created stories, got #{actual}" }
        end

      when "archived_count"
        expected = expectation["count"]
        actual = clustering_result[:archived]
        unless actual >= expected
          failures << { type: :archived_count, error: "Expected at least #{expected} archived stories, got #{actual}" }
        end

      when "quality_check"
        # Handled separately (judge evaluation)
        nil
      end
    end

    failures
  end
end
