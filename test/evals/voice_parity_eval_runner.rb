# frozen_string_literal: true

require "yaml"
require "json"
require "digest"
require_relative "judges/post_generation_judge"
require_relative "support/eval_logger"
require_relative "support/eval_cache"
require_relative "fixtures/bundle_fixture_loader"
require_relative "concerns/voice_mode_support"

# Standalone eval runner that validates WritingVoice path produces equivalent-or-better
# output compared to the hardcoded GarryVoiceConcern fallback.
#
# Unlike PostGenerationEvalRunner, this runner:
# - Runs BOTH control and treatment modes per case (not one mode per run)
# - Compares scores: treatment must be >= control - tolerance
# - Has its own generation logic (intentionally duplicated to avoid coupling)
# - Does NOT use tier chaining (always quick/Sonnet)
#
#   ┌──────────────────────────────────────────────────────────────┐
#   │  Per-case flow:                                              │
#   │                                                              │
#   │  1. DISABLE_WRITING_VOICES=1 → generate → judge → control   │
#   │  2. DISABLE_WRITING_VOICES=  → generate → judge → treatment │
#   │  3. Compare: treatment[c] >= control[c] - tolerance          │
#   │     (tolerance = 0.05, or 0.10 for no_ai_tells)             │
#   └──────────────────────────────────────────────────────────────┘
class VoiceParityEvalRunner
  SUITE_NAME = "voice_parity"

  # Files that affect generation output — SHA used for cache invalidation.
  PROMPT_SOURCE_FILES = [
    "app/services/post_generation_service.rb",
    "app/services/post_research_service.rb",
    "app/services/post_prompt_builder.rb",
    "app/services/content_bundle_formatter.rb",
    "app/services/concerns/anti_ai_writing_concern.rb",
    "app/services/concerns/garry_voice_concern.rb",
    "app/services/concerns/voice_prompt_concern.rb",
    "app/services/concerns/token_budget_enforcement.rb",
    "app/services/concerns/post_generation_core.rb",
    "app/services/voice_dna_renderer.rb",
    "config/constants.yml"
  ].freeze

  # Default tolerance: treatment must score within this of control.
  DEFAULT_TOLERANCE = 0.05
  # no_ai_tells is inherently flaky — wider tolerance.
  FLAKY_TOLERANCE = 0.10
  FLAKY_CRITERIA = %w[no_ai_tells].to_set.freeze

  class EvalResult
    attr_reader :name, :passed, :failures, :control_scores, :treatment_scores, :duration

    def initialize(name:, passed:, failures: [], control_scores: {}, treatment_scores: {}, duration: 0)
      @name = name
      @passed = passed
      @failures = failures
      @control_scores = control_scores
      @treatment_scores = treatment_scores
      @duration = duration
    end

    def to_h
      {
        name: name,
        category: "voice_parity",
        passed: passed,
        failures: failures,
        control_scores: control_scores,
        treatment_scores: treatment_scores,
        delta_table: build_delta_table,
        duration_ms: (duration * 1000).round
      }
    end

    private

    def build_delta_table
      all_criteria = (control_scores.keys + treatment_scores.keys).uniq
      all_criteria.map do |c|
        cs = control_scores[c] || 0
        ts = treatment_scores[c] || 0
        { criterion: c, control: cs.round(3), treatment: ts.round(3), delta: (ts - cs).round(3) }
      end
    end
  end

  class << self
    def load_all_cases(base_path = nil)
      base_path ||= Rails.root.join("test/evals/cases/voice_parity")
      Dir.glob("#{base_path}/**/*.yml").filter_map do |file|
        next if File.basename(file).start_with?("_")
        yaml = YAML.safe_load(File.read(file), permitted_classes: [Symbol])
        yaml["file_path"] = file
        yaml["category"] = "voice_parity"
        yaml
      end
    end
  end

  def initialize(test_case, cache_enabled: false)
    @test_case = test_case
    @cache_enabled = cache_enabled
  end

  def run
    start_time = Time.current

    EvalLogger.start_persistent_log("voice_parity_#{@test_case['name']}") if EvalLogger.enabled?
    EvalLogger.step("Voice parity: #{@test_case['name']}")

    bundle = load_bundle
    ensure_garry_tan_exists

    # Phase 1: Control (hardcoded GarryVoiceConcern)
    puts "    [VP] Control mode (DISABLE_WRITING_VOICES=1)..."
    ENV["DISABLE_WRITING_VOICES"] = "1"
    control_post = generate(bundle, "control")
    control_scores = judge(control_post, bundle)
    puts "    [VP] Control scores: #{format_scores(control_scores)}"

    # Phase 2: Treatment (WritingVoice resolution)
    puts "    [VP] Treatment mode (WritingVoice)..."
    ENV.delete("DISABLE_WRITING_VOICES")
    treatment_post = generate(bundle, "treatment")
    treatment_scores = judge(treatment_post, bundle)
    puts "    [VP] Treatment scores: #{format_scores(treatment_scores)}"

    # Phase 3: Compare
    failures = compare_scores(control_scores, treatment_scores)

    # Cleanup generated posts (but not fixture bundles)
    control_post.destroy if control_post&.persisted?
    treatment_post.destroy if treatment_post&.persisted?

    duration = Time.current - start_time

    result = EvalResult.new(
      name: @test_case["name"],
      passed: failures.empty?,
      failures: failures,
      control_scores: control_scores,
      treatment_scores: treatment_scores,
      duration: duration
    )

    EvalLogger.step("Delta table: #{result.to_h[:delta_table]}")
    EvalLogger.close_persistent_log(passed: result.passed, failures: result.failures)

    result
  end

  private

  def load_bundle
    fixture_name = @test_case["fixture_name"]
    raise "voice_parity cases must specify fixture_name" unless fixture_name.present?

    bundle = BundleFixtureLoader.load(fixture_name)
    raise "Failed to load fixture '#{fixture_name}'" unless bundle

    bundle
  end

  def ensure_garry_tan_exists
    user = User.find_or_create_by!(email_address: User::GARRY_TAN_EMAIL) do |u|
      u.name = "Garry Tan"
      u.password = SecureRandom.hex(16)
      u.admin = true
    end
    user.create_membership!(status: "active", membership_type: "lifetime", activation_source: "admin") unless user.membership
    user
  end

  def generate(bundle, mode)
    cache_key = generate_cache_key(mode)

    if @cache_enabled
      cached = EvalCache.read("voice_parity/#{mode}", cache_key) { |d| d[:title].present? && d[:structured_content].present? }
      if cached
        puts "    [VP] Using cached #{mode} result"
        return build_post_from_cache(cached)
      end
    end

    puts "    [VP] Generating #{mode} post..."
    $stdout.flush
    post = PostGenerationService.new(bundle, thinking_mode: :standard).generate!
    puts "    [VP] Generated: \"#{post.title}\""

    if ENV["EVAL_VERBOSE"]
      body = post.structured_content&.dig("body") || ""
      EvalLogger.step("#{mode.upcase} ARTICLE BODY")
      body.each_line { |line| EvalLogger.step(line.chomp) } if body.present?
    end

    if @cache_enabled
      cache_data = extract_post_data(post)
      EvalCache.write("voice_parity/#{mode}", cache_key, cache_data, case_name: @test_case["name"])
    end

    post
  end

  def judge(post, bundle)
    source_context = build_source_context(bundle)
    criteria = @test_case["criteria"] || {}

    judge = PostGenerationJudge.new
    article_type = post.outline&.dig("article_type")
    result = judge.evaluate(post, source_context, criteria, article_type: article_type)
    result[:scores] || {}
  end

  def build_source_context(bundle)
    builder = PostPromptBuilder.new(bundle)
    prompt = builder.build

    tweet_texts = {}
    bundle.content_sources.where(source_type: "tweet").each do |source|
      tweet_texts[source.source_url] = source.raw_content.to_s
    end

    { prompt: prompt, linked_articles: [], tweet_texts: tweet_texts }
  end

  def compare_scores(control, treatment)
    failures = []
    criteria = @test_case["criteria"] || {}

    criteria.each_key do |criterion|
      c_key = criterion.to_sym
      s_key = criterion.to_s

      control_score = control[c_key] || control[s_key] || 0
      treatment_score = treatment[c_key] || treatment[s_key] || 0

      tolerance = FLAKY_CRITERIA.include?(s_key) ? FLAKY_TOLERANCE : DEFAULT_TOLERANCE

      if treatment_score < control_score - tolerance
        failures << {
          type: :parity_regression,
          criterion: criterion,
          control_score: control_score.round(3),
          treatment_score: treatment_score.round(3),
          delta: (treatment_score - control_score).round(3),
          tolerance: tolerance
        }
      end
    end

    failures
  end

  def generate_cache_key(mode)
    input = {
      name: @test_case["name"],
      fixture_name: @test_case["fixture_name"],
      prompt_sha: prompt_sha,
      mode: mode
    }
    Digest::SHA256.hexdigest(input.to_json)[0..15]
  end

  def prompt_sha
    @prompt_sha ||= begin
      content = PROMPT_SOURCE_FILES.map { |f| File.read(Rails.root.join(f)) rescue "" }.join
      Digest::SHA256.hexdigest(content)[0..7]
    end
  end

  def extract_post_data(post)
    {
      title: post.title,
      subtitle: post.subtitle,
      structured_content: post.structured_content,
      outline: post.outline,
      image_caption: post.image_caption,
      research_context: post.research_context,
      generation_prompt: post.generation_prompt
    }
  end

  def build_post_from_cache(cached)
    post = Post.new(
      title: cached[:title] || cached["title"],
      subtitle: cached[:subtitle] || cached["subtitle"],
      structured_content: cached[:structured_content] || cached["structured_content"],
      outline: cached[:outline] || cached["outline"],
      image_caption: cached[:image_caption] || cached["image_caption"],
      research_context: cached[:research_context] || cached["research_context"],
      generation_prompt: cached[:generation_prompt] || cached["generation_prompt"]
    )
    post
  end

  def format_scores(scores)
    return "none" if scores.nil? || scores.empty?
    scores.map { |k, v| "#{k}=#{v.is_a?(Float) ? v.round(2) : v}" }.join(", ")
  end
end
