# frozen_string_literal: true

require "yaml"
require "json"
require "digest"
require "fileutils"
require_relative "judges/post_generation_judge"
require_relative "support/eval_logger"
require_relative "support/eval_cache"
require_relative "support/eval_post_serializer"

# WriterChatEvalRunner — tests the writer chat revision pipeline in isolation.
#
# Unlike PostGenerationEvalRunner which generates posts from scratch (10-30 min/test),
# this runner loads pre-built "seed post" fixtures and ONLY tests the revision step:
#
#   ┌──────────────────────────────────────────────────────────────────────┐
#   │  SEED POST FIXTURE (pre-built, committed to repo)                   │
#   │    test/evals/fixtures/post_seed_{bundle}.json                      │
#   │    Contains: title, body, outline, research_context, etc.           │
#   │    Generated once, frozen. No prompt_sha dependency.                │
#   │                                                                      │
#   │  TEST FLOW (2-3 LLM calls per test, ~2-5 min):                     │
#   │    1. Load seed post fixture → Post.new(...)                        │
#   │    2. Load bundle fixture → ContentBundle (for source_context)      │
#   │    3. Sonnet planner: feedback → edit plan (~1 LLM call)            │
#   │    4. PostWriterJob: execute edit plan (~1-2 LLM calls)             │
#   │    5. Judge evaluates result                                        │
#   └──────────────────────────────────────────────────────────────────────┘
#
class WriterChatEvalRunner
  SUITE_NAME = "writer_chat"

  class EvalResult
    attr_reader :name, :passed, :failures, :post, :judge_scores, :duration,
                :edit_plan, :prior_draft_body, :prior_draft_title

    def initialize(name:, passed:, failures: [], post: nil, judge_scores: nil,
                   duration: 0, edit_plan: nil, prior_draft_body: nil, prior_draft_title: nil)
      @name = name
      @passed = passed
      @failures = failures
      @post = post
      @judge_scores = judge_scores
      @duration = duration
      @edit_plan = edit_plan
      @prior_draft_body = prior_draft_body
      @prior_draft_title = prior_draft_title
    end

    def to_h
      h = {
        name: name,
        passed: passed,
        failures: failures,
        post_title: post&.title,
        judge_scores: judge_scores,
        duration_ms: (duration * 1000).round
      }
      if post
        h[:post_subtitle] = post.subtitle
        h[:post_body] = post.structured_content&.dig("body")
        h[:post_outline] = post.outline
      end
      h[:edit_plan] = edit_plan if edit_plan
      h[:prior_draft_title] = prior_draft_title if prior_draft_title
      h
    end
  end

  # Files that affect the revision pipeline. Changes invalidate the eval cache.
  REVISION_SOURCE_FILES = [
    "app/jobs/post_writer_job.rb",
    "app/services/post_generation_service.rb",
    "app/services/post_prompt_builder.rb",
    "app/services/concerns/post_generation_core.rb",
    "app/services/concerns/garry_voice_concern.rb",
    "app/services/concerns/voice_prompt_concern.rb",
    "app/services/concerns/anti_ai_writing_concern.rb",
    "app/services/concerns/token_budget_enforcement.rb",
    "app/services/source_audit_service.rb",
    "app/services/research_briefing_service.rb"
  ].freeze

  # Post fields loaded from seed fixtures
  SEED_POST_FIELDS = %i[
    title subtitle structured_content outline image_caption
    research_context generation_prompt source_index research_briefing
  ].freeze

  class << self
    def load_all_cases(base_path = nil)
      base_path ||= Rails.root.join("test/evals/cases/writer_chat")
      cases = []

      Dir.glob("#{base_path}/**/*.yml").each do |file|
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

    EvalLogger.start_persistent_log(@test_case["name"]) if EvalLogger.enabled?
    EvalLogger.step("Writer chat eval: #{@test_case['name']}")

    # 1. Load bundle fixture (for source_context and FK)
    bundle = load_bundle_fixture
    raise "Bundle fixture '#{@test_case['fixture_name']}' not found" unless bundle

    # 2. Load seed post from fixture
    post = load_seed_post(bundle)

    # Store prior draft for comparison
    @prior_draft_body = post.structured_content&.dig("body")
    @prior_draft_title = post.title

    # 3. Create edit plan via Sonnet
    feedback = @test_case["user_prompt"]
    raise "Test case must have user_prompt" if feedback.blank?

    puts "    [WRITER CHAT] Creating edit plan from feedback..."
    $stdout.flush
    edit_plan = create_edit_plan_via_sonnet(post, feedback)
    @edit_plan = edit_plan
    puts "    [WRITER CHAT] Edit plan: #{edit_plan[:notes_summary]} (#{edit_plan[:edits].length} edits)"

    if EvalLogger.enabled?
      EvalLogger.step("Edit plan: #{edit_plan[:notes_summary]}")
      EvalLogger.step("Edit plan JSON: #{edit_plan.to_json}")
    end
    if ENV["EVAL_VERBOSE"]
      edit_plan[:edits].each_with_index do |edit, i|
        puts "      #{i + 1}. #{edit[:type]} — #{edit[:editorial_notes]&.truncate(80)}"
      end
    end

    # 4. Execute edit plan via PostWriterJob
    puts "    [WRITER CHAT] Executing edit plan via PostWriterJob..."
    $stdout.flush
    post.update!(generation_status: :generating, async_job_type: "writer_edit",
                 async_job_started_at: Time.current)
    PostWriterJob.perform_now(post.id, edit_plan.to_json)
    post.reload
    puts "    [WRITER CHAT] Execution complete: \"#{post.title}\""

    if ENV["EVAL_VERBOSE"]
      body = post.structured_content&.dig("body") || ""
      puts "    " + "-" * 70
      puts body.presence || "(no body)"
      puts "    " + "=" * 70
    end

    # 5. Evaluate expectations
    source_context = build_source_context(bundle)
    failures = evaluate_expectations(post, source_context)

    duration = Time.current - start_time

    # Clean up
    post.destroy if post.persisted?

    result = EvalResult.new(
      name: @test_case["name"],
      passed: failures.empty?,
      failures: failures,
      post: post,
      judge_scores: @judge_scores,
      duration: duration,
      edit_plan: edit_plan,
      prior_draft_body: @prior_draft_body,
      prior_draft_title: @prior_draft_title
    )

    EvalLogger.step("Title: #{post&.title}")
    EvalLogger.step("Judge scores: #{@judge_scores}") if @judge_scores
    EvalLogger.close_persistent_log(passed: result.passed, failures: result.failures)

    result
  end

  private

  def load_bundle_fixture
    fixture_name = @test_case["fixture_name"]
    raise "Test case must specify fixture_name" if fixture_name.blank?

    require_relative "fixtures/bundle_fixture_loader"
    BundleFixtureLoader.load(fixture_name)
  end

  def load_seed_post(bundle)
    seed_fixture = @test_case["seed_post_fixture"]
    raise "Test case must specify seed_post_fixture" if seed_fixture.blank?

    path = Rails.root.join("test/evals/fixtures/#{seed_fixture}.json")
    raise "Seed post fixture not found: #{path}" unless File.exist?(path)

    data = JSON.parse(File.read(path))

    # Ensure Garry Tan user exists
    user = User.find_or_create_by!(email_address: User::GARRY_TAN_EMAIL) do |u|
      u.name = "Garry Tan"
      u.password = SecureRandom.hex(16)
      u.admin = true
    end
    user.create_membership!(status: "active", membership_type: "lifetime",
                            activation_source: "admin") unless user.membership

    post = Post.new
    SEED_POST_FIELDS.each do |f|
      val = data[f.to_s]
      next if val.nil?
      post.send("#{f}=", val.is_a?(Hash) ? val.deep_stringify_keys : val)
    end
    post.content_bundle = bundle
    post.author = user
    post.newsroom = Newsroom.find_by(slug: "garrys-list")
    post.status = :draft
    post.generated_at = Time.current
    post.display_date = bundle.root_content_source&.published_at
    post.save!(validate: false)

    puts "    [WRITER CHAT] Loaded seed post: \"#{post.title}\" (#{post.structured_content&.dig('body')&.length || 0} chars)"
    post
  end

  def build_source_context(bundle)
    builder = PostPromptBuilder.new(bundle)
    prompt = builder.build

    linked_articles = bundle.content_bundle_items
      .where(role: PostPromptBuilder::ARTICLE_ROLES)
      .includes(:content_source)
      .map(&:content_source)
      .compact

    tweet_texts = {}
    bundle.content_sources.where(source_type: "tweet").each do |source|
      tweet_texts[source.source_url] = source.raw_content.to_s
    end

    { prompt: prompt, linked_articles: linked_articles, tweet_texts: tweet_texts }
  end

  # Sonnet planner — same as PostGenerationEvalRunner#create_edit_plan_via_sonnet
  def create_edit_plan_via_sonnet(post, feedback)
    outline = post.outline&.deep_symbolize_keys
    sections = (outline&.dig(:sections) || []).map.with_index { |s, i| "[#{i}] #{s[:header] || s[:theme]}" }.join("\n")
    body_excerpt = (post.structured_content&.dig("body") || "").truncate(2000)

    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET))
    response = llm.chat(
      messages: [{
        role: :user,
        content: <<~PROMPT
          You are an editorial planner. Given this blog post and editorial feedback,
          create a structured edit plan as JSON.

          ## Post Title
          #{post.title}

          ## Sections
          #{sections}

          ## Body (excerpt)
          #{body_excerpt}

          ## Research Briefing (excerpt)
          #{(post.research_briefing || "").truncate(1000)}

          ## Editorial Feedback
          #{feedback}

          ## Output Format (JSON only, no markdown)
          {
            "strategy": "surgical_edit",
            "notes_summary": "one-line summary",
            "edits": [
              {
                "type": "revise_section",
                "section_index": 0,
                "section_header": "Section Name",
                "editorial_notes": "specific editorial direction"
              }
            ]
          }

          Valid edit types and when to use each:
          - revise_section: Rewrite one specific section (requires section_index, section_header). Use for targeted changes to a single section.
          - revise_full: Full draft revision incorporating all feedback. Use when feedback affects the entire article's tone, audience, or framing.
          - enhance_outline: Restructure or add sections to the outline. Use when feedback asks for new sections or structural changes.
          - source_audit: Verify and fix links/citations. Use when feedback mentions broken links or missing sources.
          - revise_research: Update the research briefing with new facts, sources, or context. MUST be followed by a revise_section or revise_full edit to incorporate the new research into the body.

          Output ONLY the JSON, no explanation.
        PROMPT
      }],
      max_tokens: 2048
    )

    json_text = response[:content]&.strip
    json_text = json_text.gsub(/\A```(?:json)?\s*/, "").gsub(/\s*```\z/, "") if json_text&.include?("```")
    plan = JSON.parse(json_text, symbolize_names: true)

    plan[:edits]&.each { |e| e[:status] = "pending" }
    plan[:post_id] = post.id
    plan[:created_at] = Time.current.iso8601
    plan
  rescue JSON::ParserError => e
    Rails.logger.warn("[WriterChatEval] Sonnet plan parse failed: #{e.message}")
    {
      strategy: "surgical_edit",
      notes_summary: feedback.truncate(100),
      edits: [{ type: "revise_full", editorial_notes: feedback, status: "pending" }],
      post_id: post.id,
      created_at: Time.current.iso8601
    }
  end

  # ─────────────────────────────────────────────────────────────
  # EXPECTATION EVALUATORS
  # ─────────────────────────────────────────────────────────────

  def evaluate_expectations(post, source_context)
    failures = []
    expectations = @test_case["expectations"] || []

    expectations.each do |expectation|
      failure = evaluate_expectation(expectation, post, source_context)
      next unless failure
      if failure.is_a?(Array)
        failures.concat(failure)
      else
        failures << failure
      end
    end

    failures
  end

  def evaluate_expectation(expectation, post, source_context)
    case expectation["type"]
    when "has_title"
      evaluate_has_title(expectation, post)
    when "body_min_length"
      evaluate_body_min_length(expectation, post)
    when "body_contains"
      evaluate_body_contains(expectation, post)
    when "body_contains_any"
      evaluate_body_contains_any(expectation, post)
    when "body_excludes"
      evaluate_body_excludes(expectation, post)
    when "body_has_headers"
      evaluate_body_has_headers(expectation, post)
    when "expected_plan_types"
      evaluate_expected_plan_types(expectation)
    when "quality_check"
      evaluate_quality_check(expectation, post, source_context)
    when "body_contains_count"
      evaluate_body_contains_count(expectation, post)
    when "body_excludes_outside_excerpts"
      evaluate_body_excludes_outside_excerpts(expectation, post)
    when "generation_prompt_contains"
      evaluate_generation_prompt_contains(expectation, post)
    else
      { type: :unknown, error: "Unknown expectation type: #{expectation['type']}" }
    end
  end

  def evaluate_has_title(expectation, post)
    title = post.title.to_s.strip
    min_words = expectation["min_words"] || 3
    return nil if title.split.length >= min_words
    { type: :has_title, error: "Title too short: #{title.inspect} (#{title.split.length} words, min: #{min_words})" }
  end

  def evaluate_body_min_length(expectation, post)
    body = post.structured_content&.dig("body") || ""
    word_count = body.split.length
    min_words = expectation["min_words"] || 100
    return nil if word_count >= min_words
    { type: :body_min_length, error: "Body too short: #{word_count} words (min: #{min_words})" }
  end

  def evaluate_body_contains(expectation, post)
    body = post.structured_content&.dig("body") || ""
    patterns = expectation["patterns"] || expectation["terms"] || []

    missing = patterns.reject { |p| pattern_match?(body, p) }
    return nil if missing.empty?
    { type: :body_contains, error: "Missing in body: #{missing.join(', ')}" }
  end

  def evaluate_body_contains_any(expectation, post)
    body = post.structured_content&.dig("body") || ""
    patterns = expectation["patterns"] || expectation["terms"] || []
    return nil if patterns.empty?
    return nil if patterns.any? { |p| pattern_match?(body, p) }
    { type: :body_contains_any, error: "Body must contain at least one of: #{patterns.join(', ')}" }
  end

  def evaluate_body_excludes(expectation, post)
    body = post.structured_content&.dig("body") || ""
    patterns = expectation["patterns"] || expectation["terms"] || []
    found = patterns.select { |p| pattern_match?(body, p) }
    return nil if found.empty?
    { type: :body_excludes, error: "Should not be in body: #{found.join(', ')}" }
  end

  def evaluate_body_excludes_outside_excerpts(expectation, post)
    body = post.structured_content&.dig("body") || ""
    patterns = expectation["patterns"] || []

    # Remove excerpt blocks — direct quotes are allowed to contain jargon
    body_without_excerpts = body.gsub(/\{\{excerpt:\d+\|[^}]+\}\}/, "")

    found = patterns.select { |p| pattern_match?(body_without_excerpts, p) }
    return nil if found.empty?
    { type: :body_excludes_outside_excerpts, error: "Body (outside excerpts) contains forbidden jargon: #{found.join(', ')}" }
  end

  def evaluate_generation_prompt_contains(expectation, post)
    prompt = post.generation_prompt || ""
    patterns = expectation["patterns"] || []
    missing = patterns.reject { |p| pattern_match?(prompt, p) }
    return nil if missing.empty?
    { type: :generation_prompt_contains, error: "Generation prompt missing: #{missing.join(', ')}" }
  end

  def pattern_match?(text, pattern)
    if pattern.start_with?("/") && pattern.end_with?("/i")
      text.match?(Regexp.new(pattern[1..-3], Regexp::IGNORECASE))
    elsif pattern.start_with?("/") && pattern.end_with?("/")
      text.match?(Regexp.new(pattern[1..-2]))
    else
      text.downcase.include?(pattern.downcase)
    end
  end

  def evaluate_body_has_headers(expectation, post)
    body = post.structured_content&.dig("body") || ""
    headers = body.scan(/^\#{2,3}\s+.+/).map(&:strip)
    min_headers = expectation["min_count"] || 2
    return nil if headers.length >= min_headers
    { type: :body_has_headers, error: "Too few headers: #{headers.length} (min: #{min_headers})" }
  end

  def evaluate_body_contains_count(expectation, post)
    body = (post.structured_content&.dig("body") || "").downcase
    term = (expectation["term"] || "").downcase
    min_count = expectation["min_count"] || 1
    max_count = expectation["max_count"]
    count = body.scan(term).length
    if count < min_count
      return { type: :body_contains_count, error: "'#{term}' appears #{count} times (min: #{min_count})" }
    end
    if max_count && count > max_count
      return { type: :body_contains_count, error: "'#{term}' appears #{count} times (max: #{max_count})" }
    end
    nil
  end

  def evaluate_expected_plan_types(expectation)
    return nil unless @edit_plan

    expected_types = expectation["types"] || []
    return nil if expected_types.empty?

    actual_types = (@edit_plan[:edits] || []).map { |e| e[:type].to_s }

    missing = expected_types.select { |t| actual_types.none? { |a| a == t } }
    if missing.any?
      return {
        type: :expected_plan_types,
        error: "Planner missing expected edit types: #{missing.join(', ')}. " \
               "Actual: #{actual_types.join(', ')}. Plan: #{@edit_plan[:notes_summary]}"
      }
    end

    nil
  end

  def evaluate_quality_check(expectation, post, source_context)
    criteria = expectation["criteria"] || {}
    return nil if criteria.empty?

    # Track which criteria were explicitly listed — only these gate pass/fail
    explicit_criteria = criteria.keys.map(&:to_sym).to_set

    judge = PostGenerationJudge.new
    article_type = post.outline&.dig("article_type")

    # Writer chat evals always have revision context — set EVAL_TIER so judge
    # enables feedback_responsiveness and structural_continuity
    original_tier = ENV["EVAL_TIER"]
    ENV["EVAL_TIER"] = "agent"

    result = judge.evaluate(post, source_context, criteria, article_type: article_type)
    @judge_scores = result[:scores]

    ENV["EVAL_TIER"] = original_tier

    return nil if result[:passed]

    # Explicit criteria gating
    if explicit_criteria.any? && result[:failures].present?
      gating_failures = result[:failures].select { |f| explicit_criteria.include?(f[:criterion].to_sym) }
      non_gating = result[:failures].reject { |f| explicit_criteria.include?(f[:criterion].to_sym) }

      if non_gating.any?
        non_gating_desc = non_gating.map { |f| "#{f[:criterion]}=#{f[:score]}" }.join(", ")
        puts "    [INFO] Non-gating failures: #{non_gating_desc}"
      end

      return nil if gating_failures.empty?
      result = result.merge(failures: gating_failures)
    end

    # Borderline retry — re-judge once if all failures are within 0.2 of threshold
    borderline_margin = 0.2
    all_borderline = result[:failures].all? { |f| f[:score] >= (f[:threshold] - borderline_margin) }

    if all_borderline
      puts "    [JUDGE RETRY] Borderline failures, re-judging..."
      ENV["EVAL_TIER"] = "agent"
      retry_result = judge.evaluate(post, source_context, criteria, article_type: article_type)
      @judge_scores = retry_result[:scores]
      ENV["EVAL_TIER"] = original_tier

      return nil if retry_result[:passed]

      if explicit_criteria.any? && retry_result[:failures].present?
        retry_result = retry_result.merge(
          failures: retry_result[:failures].select { |f| explicit_criteria.include?(f[:criterion].to_sym) }
        )
        return nil if retry_result[:failures].empty?
      end

      result = retry_result
    end

    result[:failures]
  end
end
