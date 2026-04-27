# frozen_string_literal: true

require "yaml"
require "json"
require "digest"
require "fileutils"
require_relative "judges/post_generation_judge"
require_relative "support/eval_logger"
require_relative "support/eval_cache"
require_relative "support/eval_post_serializer"
require_relative "support/file_tracer"
require_relative "concerns/voice_mode_support"

# PostGenerationEvalRunner tests the PostGenerationService's output quality
# Uses real bundles or creates ephemeral ones, generates posts, and evaluates against expectations
#
# ┌─────────────────────────────────────────────────────────────────────────────┐
# │  EVAL TIER PIPELINE — each tier builds on the previous tier's output       │
# │                                                                             │
# │  Production code path (posts_controller.rb:333-335):                        │
# │    tier = params[:tier] || "quick"                                          │
# │    thinking_mode = tier.in?(%w[lfg mega]) ? "max_thinking" : "standard"    │
# │    synthesis = tier == "mega"                                               │
# │                                                                             │
# │  Eval mirrors this exactly via EVAL_TIER env var.                           │
# │                                                                             │
# │  EVAL_TIER=quick (default)                                                  │
# │    PostGenerationService.new(bundle, thinking_mode: :standard)              │
# │    → Post (Sonnet draft) → serialize quick_post.json                        │
# │                                                                             │
# │  EVAL_TIER=lfg                                                              │
# │    1. Read quick_post.json → rebuild Post                                   │
# │    2. PostRegenerationService.new(post, thinking_mode: :max_thinking)       │
# │       Internally: auto-snapshots Quick as PV, then runs Opus LFG            │
# │    → Post (Opus LFG) + 1 PostVersion (Quick)                               │
# │    → serialize lfg_post.json + lfg_quick_post_version.json                  │
# │                                                                             │
# │  EVAL_TIER=mega                                                             │
# │    1. Read lfg_post.json + lfg_quick_post_version.json                      │
# │    2. PostVersionComparator.new(post).compare! (auto-pick)                  │
# │    3. PostRegenerationService.new(post, synthesis_context: comparison)       │
# │       Auto-snapshots LFG as PV, then overwrites with MEGA                   │
# │    → Post (MEGA) + 2 PostVersions (Quick, LFG)                             │
# │    → serialize mega_post.json + mega_comparator.json                        │
# │                                                                             │
# │  Serialized artifacts: test/evals/serialized_posts/{branch}_{date}/         │
# │  Eval cache (~/.garryslist_eval_cache/) caches LLM output within a tier.    │
# └─────────────────────────────────────────────────────────────────────────────┘
#
class PostGenerationEvalRunner
  include VoiceModeSupport

  SUITE_NAME = "post_generation"
  class EvalResult
    attr_reader :name, :category, :passed, :failures, :post, :judge_scores, :duration
    attr_accessor :comparator_output, :persona_critiques

    def initialize(name:, category:, passed:, failures: [], post: nil, judge_scores: nil, duration: 0)
      @name = name
      @category = category
      @passed = passed
      @failures = failures
      @post = post
      @judge_scores = judge_scores
      @duration = duration
    end

    def to_h
      h = {
        name: name,
        category: category,
        passed: passed,
        failures: failures,
        post_title: post&.title,
        judge_scores: judge_scores,
        duration_ms: (duration * 1000).round
      }
      if post
        h[:post_subtitle] = post.subtitle
        h[:post_tldr] = post.structured_content&.dig("tldr")
        h[:post_body] = post.structured_content&.dig("body")
        h[:post_outline] = post.outline
        h[:post_image_caption] = post.image_caption
        h[:post_research_context] = post.research_context
        h[:post_generation_prompt] = post.generation_prompt
        h[:post_synthesis_context] = post.try(:synthesis_context)
      end
      h[:comparator_output] = comparator_output if comparator_output
      h[:persona_critiques] = persona_critiques if persona_critiques&.any?
      h
    end

    def failure_message
      return "Passed" if passed

      failures.map do |f|
        case f[:type]
        when :quality_check
          "Quality check failed: #{f[:criterion]} scored #{f[:score]} (threshold: #{f[:threshold]})"
        else
          "#{f[:type]}: #{f[:error]}"
        end
      end.join("\n")
    end
  end

  class << self
    def load_all_cases(base_path = nil)
      base_path ||= Rails.root.join("test/evals/cases/post_generation")
      cases = []

      Dir.glob("#{base_path}/**/*.yml").each do |file|
        # Skip files in _legacy directory (consolidated into other tests)
        next if file.include?("/_legacy/")
        # Skip disabled test files (prefixed with underscore)
        next if File.basename(file).start_with?("_")

        yaml = YAML.safe_load(File.read(file), permitted_classes: [Symbol])
        yaml["file_path"] = file
        yaml["category"] = "post_generation"
        cases << yaml
      end

      cases
    end

    def load_case(file_path)
      yaml = YAML.safe_load(File.read(file_path), permitted_classes: [Symbol])
      yaml["file_path"] = file_path
      yaml["category"] = "post_generation"
      yaml
    end
  end

  # Post fields extracted into eval cache. Adding/removing a field here auto-invalidates
  # all cached entries (cache_fields_sha changes → cache keys change → old files never hit).
  #
  #   extract_post_data  →  JSON cache file  →  build_post_from_cache
  #   (Post → Hash)          (disk)              (Hash → Post.new)
  #
  CACHED_POST_FIELDS = %i[
    title subtitle structured_content outline image_caption
    featured_content_media_id research_context generation_prompt
    source_index
  ].freeze

  # IMPORTANT: Update this list when adding concerns to PostPromptBuilder or PostResearchService.
  # If evals seem stale after a prompt change, run with EVAL_CACHE_CLEAR=1.
  PROMPT_SOURCE_FILES = [
    "app/services/post_generation_service.rb",
    "app/services/post_research_service.rb",
    "app/services/post_prompt_builder.rb",
    "app/services/content_bundle_formatter.rb",
    "app/services/concerns/anti_ai_writing_concern.rb",
    "app/services/concerns/garry_voice_concern.rb",
    "app/services/concerns/voice_prompt_concern.rb",
    "app/services/concerns/token_budget_enforcement.rb",
    "app/services/concerns/article_content_cleaner.rb",
    "app/services/concerns/post_generation_core.rb",
    "app/services/concerns/research_briefing_concern.rb",
    "app/services/thinking_strategy.rb",
    "app/services/research_briefing_service.rb",
    "config/constants.yml",
    "app/services/web_search_service.rb",
    "app/services/source_audit_service.rb",
    "app/services/related_bundle_discovery.rb"
  ].freeze

  JUDGE_SOURCE_FILES = [
    "test/evals/judges/post_generation_judge.rb"
  ].freeze

  # MEGA tier additionally depends on the comparator — changing it should
  # only invalidate MEGA cache, not Quick/LFG.
  MEGA_SOURCE_FILES = [
    "app/services/post_version_comparator.rb"
  ].freeze

  # Tier config for eval runs. Mirrors posts_controller.rb:333-335 exactly.
  # Override: EVAL_TIER=lfg or EVAL_TIER=mega
  #
  #   EVAL_TIER  thinking_mode    LLM model (Phase 2)     synthesis?    thinking_strategy
  #   ─────────  ─────────────    ────────────────────     ──────────    ─────────────────
  #   quick      :standard        claude-sonnet-4-6        no            :quick (no thinking)
  #   lfg        :max_thinking    claude-opus-4-6          no            :standard (adaptive)
  #   mega       :max_thinking    claude-opus-4-6          yes           :standard (adaptive)
  #
  TIER_CONFIG = {
    "quick"  => { thinking_mode: :standard, synthesis: false, thinking_strategy: :quick },
    "lfg"    => { thinking_mode: :max_thinking, synthesis: false, thinking_strategy: :standard },
    "mega"   => { thinking_mode: :max_thinking, synthesis: true, thinking_strategy: :standard },
    "revise" => { thinking_mode: :max_thinking, synthesis: false, revise: true, thinking_strategy: :deep },
    "agent"  => { thinking_mode: :max_thinking, synthesis: false, agent: true, thinking_strategy: :standard }
  }.freeze
  DEFAULT_TIER = "quick"

  def self.eval_tier
    ENV.fetch("EVAL_TIER", DEFAULT_TIER).tap do |tier|
      raise "Invalid EVAL_TIER=#{tier}. Valid: #{TIER_CONFIG.keys.join(', ')}" unless TIER_CONFIG.key?(tier)
    end
  end

  def self.eval_thinking_mode
    TIER_CONFIG[eval_tier][:thinking_mode]
  end

  def self.eval_synthesis?
    TIER_CONFIG[eval_tier][:synthesis]
  end

  def self.eval_revise?
    TIER_CONFIG[eval_tier][:revise] || false
  end

  def self.eval_agent?
    TIER_CONFIG[eval_tier][:agent] || false
  end

  def initialize(test_case, cache_enabled: false)
    @test_case = test_case
    @cache_enabled = cache_enabled
  end

  def run
    apply_voice_mode!
    start_time = Time.current

    # Initialize persistent file logging for this test
    EvalLogger.start_persistent_log(@test_case["name"]) if EvalLogger.enabled?
    EvalLogger.step("Fixture: #{@test_case['fixture_name'] || 'ephemeral'}")
    EvalLogger.step("Tier: #{self.class.eval_tier}")
    EvalLogger.step("Cache: #{@cache_enabled ? 'enabled' : 'disabled'}")

    # Load or create bundle
    bundle = load_or_create_bundle

    # Handle skipped tests (bundle not found with skip_if_bundle_missing flag)
    if bundle == :skipped
      return EvalResult.new(
        name: @test_case["name"],
        category: "post_generation",
        passed: true,  # Skipped tests count as passed
        failures: [{ type: :skipped, error: "Bundle not found (skipped via skip_if_bundle_missing flag)" }],
        post: nil,
        judge_scores: nil,
        duration: Time.current - start_time
      )
    end

    # Generate post (with caching if enabled) - this saves ephemeral bundles
    post, bundle = generate_post(bundle)

    # Get source context for judge evaluation (AFTER bundle is saved so queries work)
    source_context = build_source_context(bundle)

    # Evaluate all expectations
    failures = evaluate_expectations(post, source_context)

    duration = Time.current - start_time

    # Clean up companion bundles to prevent cross-test contamination
    if @companion_bundles&.any?
      @companion_bundles.each do |companion|
        companion.content_bundle_items.destroy_all
        companion.destroy if companion.persisted?
      end
      @companion_bundles = nil
    end

    # Clean up ephemeral data
    if @was_ephemeral && bundle.persisted?
      # Collect ONLY the ephemeral content sources we created (not RAG-discovered ones
      # which are pre-existing DB records from fixtures/seeds)
      ephemeral_sources = bundle.content_bundle_items.reload
        .where.not(role: :rag_discovered)
        .includes(:content_source)
        .map(&:content_source).compact

      # Destroy post first (has FK to content_bundle)
      post.destroy if post.persisted? && @test_case["cleanup_post"] != false

      # Explicitly destroy all bundle items first (including rag_discovered),
      # then destroy the bundle record itself
      bundle.content_bundle_items.destroy_all
      bundle.reload.destroy!

      # Only destroy the ephemeral content sources we created
      ephemeral_sources.each { |s| s.destroy if s.persisted? }
    elsif post.persisted? && @test_case["cleanup_post"] != false
      post.destroy
    end

    result = EvalResult.new(
      name: @test_case["name"],
      category: "post_generation",
      passed: failures.empty?,
      failures: failures,
      post: post,
      judge_scores: @judge_scores,
      duration: duration
    )
    result.comparator_output = @comparator_output if @comparator_output
    result.persona_critiques = @persona_critiques if @persona_critiques&.any?

    # Close persistent log with result summary
    EvalLogger.step("Title: #{post&.title}")
    EvalLogger.step("Judge scores: #{@judge_scores}") if @judge_scores
    @persona_critiques&.each do |name, critique|
      EvalLogger.step("#{name}: #{critique}") if critique.present?
    end
    EvalLogger.close_persistent_log(passed: result.passed, failures: result.failures)

    result
  end

  private

  def load_or_create_bundle
    if @test_case["fixture_name"]
      # Preferred: Load from JSON fixture via BundleFixtureLoader
      fixture_name = @test_case["fixture_name"]
      puts "    [RUNNER] Loading fixture: #{fixture_name}"
      EvalLogger.step("Loading fixture: #{fixture_name}")

      # Load fixture (creates bundle in DB if not exists)
      require_relative "fixtures/bundle_fixture_loader"
      bundle = BundleFixtureLoader.load(fixture_name)

      unless bundle
        raise BundleNotFound, "Failed to load fixture '#{fixture_name}'"
      end
      bundle
    elsif @test_case["bundle_id"]
      # Legacy: Load by explicit database ID
      # The test file should also load fixtures via BUNDLE_FIXTURES mapping
      bundle = ContentBundle.find_by(id: @test_case["bundle_id"])
      unless bundle
        if @test_case["skip_if_bundle_missing"]
          puts "    [RUNNER] Skipping - bundle #{@test_case['bundle_id']} not found"
          return :skipped
        end
        raise BundleNotFound, "Bundle #{@test_case['bundle_id']} not found. Either add to BUNDLE_FIXTURES mapping or use fixture_name instead."
      end
      bundle
    elsif @test_case["content"]
      create_ephemeral_bundle
    else
      raise BundleNotFound, "Test case must specify fixture_name, bundle_id, or content"
    end
  end

  class BundleNotFound < StandardError; end

  def create_ephemeral_bundle
    # Create bundle from test case content specification
    content_config = @test_case["content"] || {}
    tweets_config = content_config["tweets"] || []

    # Per-newsroom evals: cases may opt into a specific newsroom by setting
    # `newsroom: <slug>` at the top of the YAML. Defaults to GL so existing
    # cases remain on the GL baseline.
    newsroom_slug = @test_case["newsroom"] || "garrys-list"
    newsroom = Newsroom.find_by!(slug: newsroom_slug)

    # Create a temporary bundle with ephemeral content sources
    conversation_id = SecureRandom.hex(10)
    root_source = nil

    bundle = ContentBundle.new(bundle_type: :single, newsroom: newsroom)

    tweets_config.each_with_index do |tweet_config, idx|
      tweet_id = SecureRandom.hex(10)
      source = ContentSource.new(
        newsroom: newsroom,
        source_url: "https://x.com/#{tweet_config['author_username'] || 'test'}/status/#{tweet_id}",
        source_type: "tweet",
        raw_content: tweet_config["raw_content"],
        conversation_id: conversation_id,
        thread_position: idx,
        metadata: {
          "author_username" => tweet_config["author_username"] || "garrytan",
          "tweet_id" => tweet_id,
          "public_metrics" => { "like_count" => 100, "retweet_count" => 20 }
        }
      )

      role = tweet_config["role"] || "thread_item"
      bundle.content_bundle_items.build(content_source: source, role: role.to_sym, position: idx)

      # Set root source from the "root" role item
      root_source = source if role == "root"
    end

    # Set root_content_source on the bundle
    bundle.root_content_source = root_source || bundle.content_bundle_items.first&.content_source

    bundle
  end

  def build_source_context(bundle)
    # Build the full context that PostGenerationService provides to the LLM
    # This includes tweets AND linked articles (for judge to verify article usage)
    builder = PostPromptBuilder.new(bundle)
    prompt = builder.build

    # Get linked articles for skip_if_no_articles logic (includes rag_discovered)
    linked_articles = bundle.content_bundle_items
      .where(role: PostPromptBuilder::ARTICLE_ROLES)
      .includes(:content_source)
      .map(&:content_source)
      .compact

    # Build tweet URL→text mapping for judge embed repetition comparison
    tweet_texts = {}
    bundle.content_sources.where(source_type: "tweet").each do |source|
      tweet_texts[source.source_url] = source.raw_content.to_s
    end

    {
      prompt: prompt,
      linked_articles: linked_articles,
      tweet_texts: tweet_texts
    }
  end

  # Retry on deadlock — defensive measure for 16 parallel workers writing
  # ActionText rich_texts concurrently on their own databases.
  def save_with_deadlock_retry!(post)
    retries = 0
    begin
      post.save!(validate: false)
    rescue ActiveRecord::Deadlocked, ActiveRecord::LockWaitTimeout => e
      retries += 1
      raise if retries > 3
      sleep(0.1 * retries)
      retry
    end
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

  def generate_post(bundle)
    cache_key = generate_cache_key

    if @cache_enabled && cached = EvalCache.read(cache_suite, cache_key) { |d| d[:title].present? && d[:structured_content].present? }
      puts "    [RUNNER] Using cached result"
      return [build_post_from_cache(cached), bundle]
    end

    # Generate actual post
    # We need to save the bundle temporarily if it's not persisted
    @was_ephemeral = bundle.new_record?
    if @was_ephemeral
      puts "    [RUNNER] Saving ephemeral bundle..."
      # Save content sources first (bundle has foreign keys to them)
      bundle.content_bundle_items.each { |item| item.content_source.save! }
      bundle.root_content_source&.save! unless bundle.root_content_source&.persisted?
      bundle.save!
    end

    # Debug: Log media count
    if ENV["EVAL_VERBOSE"]
      media_count = bundle.content_bundle_items.includes(content_source: :content_media)
                         .sum { |item| item.content_source.content_media.count }
      puts "    [RUNNER DEBUG] Bundle #{bundle.id} has #{media_count} total media items"
    end

    ensure_garry_tan_exists

    # Override web search stub with fixture data if specified
    if @test_case["web_search_fixture"]
      fixture_path = Rails.root.join("test/evals/fixtures/#{@test_case['web_search_fixture']}.json")
      if File.exist?(fixture_path)
        fixture_data = JSON.parse(File.read(fixture_path), symbolize_names: true)
        WebSearchService.stubs(:search).returns(fixture_data)
        WebSearchService.stubs(:available?).returns(true)
        puts "    [RUNNER] Web search fixture loaded: #{@test_case['web_search_fixture']}"
      else
        puts "    [RUNNER] WARNING: Web search fixture not found: #{fixture_path}"
      end
    end

    # Load companion fixtures (standalone bundles for discover_related_content)
    if @test_case["companion_fixtures"]
      require_relative "fixtures/bundle_fixture_loader"
      @companion_bundles = []
      @test_case["companion_fixtures"].each do |fixture_name|
        companion = BundleFixtureLoader.load(fixture_name)
        @companion_bundles << companion if companion
        puts "    [RUNNER] Companion fixture loaded: #{fixture_name} (bundle ##{companion&.id})"
      end
    end

    # Route to the appropriate tier's generation method.
    # All setup (ephemeral bundle save, fixtures, web search stubs) is above.
    case self.class.eval_tier
    when "mega"
      post = generate_mega(bundle)
    when "lfg"
      post = generate_lfg(bundle)
    when "revise"
      post = generate_revise(bundle)
    when "agent"
      post = generate_agent(bundle)
    else # quick
      if @test_case["user_prompt"].present?
        post = generate_with_user_prompt(bundle)  # backward compat (decision #27)
      else
        puts "    [RUNNER] Calling PostGenerationService (Phase 1 + 2) [tier: #{self.class.eval_tier}]..."
        EvalLogger.task_start("PostGenerationService (Phase 1 + 2) [tier: #{self.class.eval_tier}]")
        $stdout.flush
        post = PostGenerationService.new(bundle, thinking_mode: self.class.eval_thinking_mode).generate!
        puts "    [RUNNER] Generation complete: \"#{post.title}\""
        EvalLogger.step("Generation complete: \"#{post.title}\"")

        if ENV["EVAL_VERBOSE"]
          body = post.structured_content&.dig("body") || ""
          EvalLogger.step("GENERATED ARTICLE BODY")
          if body.present?
            body.each_line { |line| EvalLogger.step(line.chomp) }
          end
          puts "    " + "-" * 70
          puts body.presence || "(no body)"
          puts "    " + "=" * 70
        end
      end
    end

    # Serialize Quick artifacts for downstream tiers (LFG/MEGA)
    if self.class.eval_tier == "quick"
      EvalPostSerializer.serialize_post(post, artifacts_path("quick_post"), prompt_sha: prompt_sha)
    end

    cache_data = extract_post_data(post)
    if @cache_enabled
      EvalCache.write(cache_suite, cache_key, cache_data, case_name: @test_case["name"])
      traced = FileTracer.trace(%w[PostGenerationService PostResearchService PostPromptBuilder])
      FileTracer.write_manifest(cache_suite, traced)
      FileTracer.check_coverage(cache_suite, PROMPT_SOURCE_FILES, traced)
      EvalCache.write_prompt_sha_manifest(cache_suite, PROMPT_SOURCE_FILES)
    end

    # Don't clean up yet - we need the bundle for source_context
    [post, bundle]
  end

  # Generate a post, add revision instructions and/or associated bundles, then regenerate.
  # Used by Quick tier for user_prompt test cases (backward compat, decision #27).
  def generate_with_user_prompt(bundle)
    instructions = normalize_user_prompt

    # First, generate the post normally
    puts "    [RUNNER] Step 1: Initial generation [tier: #{self.class.eval_tier}]..."
    $stdout.flush
    post = PostGenerationService.new(bundle, thinking_mode: self.class.eval_thinking_mode).generate!
    puts "    [RUNNER] Initial: \"#{post.title}\""

    # Store original content for comparison if needed
    @original_body = post.structured_content&.dig("body")

    # Link associated bundles (shared with generate_lfg/generate_mega)
    link_associated_bundles(post)

    # Add revision instructions if specified
    if instructions.present?
      instruction_lines = instructions.strip.split("\n")
      puts "    [RUNNER] Step 2b: Adding revision instructions (#{instruction_lines.length} lines)..."
      post.update!(user_prompt: instructions)
      instruction_lines.each_with_index do |instr, i|
        puts "      #{i + 1}. #{instr.truncate(60)}"
      end
    end

    # Regenerate with instructions and/or associated bundles
    # IMPORTANT: Reload post to pick up newly created associations (associated_bundles)
    post.reload
    puts "    [RUNNER] Step 3: Regenerating..."
    $stdout.flush
    PostRegenerationService.new(post, thinking_mode: self.class.eval_thinking_mode).regenerate!
    post.reload
    puts "    [RUNNER] Regenerated: \"#{post.title}\""

    # Store the prompts for verification
    @research_prompt = post.research_context&.dig("research_prompt")
    @generation_prompt = post.generation_prompt

    post
  end

  # ─────────────────────────────────────────────────────────────
  # LFG TIER — reads Quick artifacts, runs PostRegenerationService
  # ─────────────────────────────────────────────────────────────

  def generate_lfg(bundle)
    case_name = @test_case["name"]

    # Read Quick artifact — skip if missing
    quick_path = find_artifact(case_name, "quick_post")
    unless quick_path
      skip "LFG requires Quick artifacts. Run: EVAL_TIER=quick bin/test-lane --eval test/evals/post_generation_eval_test.rb"
    end

    puts "    [RUNNER] LFG: Reading Quick artifact: #{File.basename(quick_path)}"

    # Rebuild Post from Quick serialization (validates prompt_sha matches current code)
    begin
      post = EvalPostSerializer.deserialize_post(quick_path, bundle: bundle, expected_prompt_sha: prompt_sha)
    rescue EvalPostSerializer::StaleArtifact => e
      skip "#{e.message}. Run: EVAL_TIER=quick bin/test-lane --eval test/evals/post_generation_eval_test.rb"
    end
    save_with_deadlock_retry!(post)  # Must persist for PostVersion FK (with_lock needs id)

    # DO NOT manually snapshot here. PostRegenerationService#regenerate! (line 38)
    # checks @post.generated_at.present? and auto-snapshots the Quick content
    # before overwriting with LFG. A manual snapshot would create a DOUBLE.

    # Apply user_prompt if present (mirrors production: admin types instructions, clicks LFG)
    instructions = normalize_user_prompt
    post.update!(user_prompt: instructions) if instructions.present?

    # Link associated bundles if specified
    link_associated_bundles(post)

    # Regen with max_thinking (same as controller tier=lfg → thinking_mode: :max_thinking)
    post.reload
    puts "    [RUNNER] LFG: Regenerating with max_thinking..."
    $stdout.flush
    PostRegenerationService.new(post, thinking_mode: :max_thinking).regenerate!
    post.reload
    puts "    [RUNNER] LFG complete: \"#{post.title}\""

    # Serialize LFG artifacts for downstream MEGA
    sha = prompt_sha
    EvalPostSerializer.serialize_post(post, artifacts_path("lfg_post"), prompt_sha: sha)
    # Serialize the Quick PostVersion (created internally by regen service)
    quick_pv = post.post_versions.chronological.first
    if quick_pv
      EvalPostSerializer.serialize_post_version_from_db(
        quick_pv, artifacts_path("lfg_quick_post_version"), prompt_sha: sha
      )
    end

    log_verbose_body(post)
    post
  end

  # ─────────────────────────────────────────────────────────────
  # REVISE TIER — reads Quick artifacts, runs PostReviseService
  # ─────────────────────────────────────────────────────────────

  def generate_revise(bundle)
    case_name = @test_case["name"]

    # Read Quick artifact — skip if missing
    quick_path = find_artifact(case_name, "quick_post")
    unless quick_path
      skip "Revise requires Quick artifacts. Run: EVAL_TIER=quick bin/test-lane --eval test/evals/post_generation_eval_test.rb"
    end

    puts "    [RUNNER] Revise: Reading Quick artifact: #{File.basename(quick_path)}"

    # Rebuild Post from Quick serialization (validates prompt_sha matches current code)
    begin
      post = EvalPostSerializer.deserialize_post(quick_path, bundle: bundle, expected_prompt_sha: prompt_sha)
    rescue EvalPostSerializer::StaleArtifact => e
      skip "#{e.message}. Run: EVAL_TIER=quick bin/test-lane --eval test/evals/post_generation_eval_test.rb"
    end
    save_with_deadlock_retry!(post)

    # Store prior draft for judge context (feedback_responsiveness, structural_continuity)
    @prior_draft_body = post.structured_content&.dig("body")
    @prior_draft_title = post.title

    # Apply user_prompt if present (revision instructions)
    instructions = normalize_user_prompt
    post.update!(user_prompt: instructions) if instructions.present?

    # Link associated bundles if specified
    link_associated_bundles(post)

    # Run PostReviseService (not PostRegenerationService)
    post.reload
    puts "    [RUNNER] Revise: Running PostReviseService..."
    $stdout.flush
    PostReviseService.new(post).revise!
    post.reload
    puts "    [RUNNER] Revise complete: \"#{post.title}\""

    # Store prompts for verification
    @research_prompt = post.research_context&.dig("research_prompt")
    @generation_prompt = post.generation_prompt

    log_verbose_body(post)
    post
  end

  # ─────────────────────────────────────────────────────────────
  # AGENT TIER — reads Quick artifacts, builds edit plan, runs PostWriterJob
  # ─────────────────────────────────────────────────────────────
  #
  # Simulates the Writer Chat pipeline:
  #   1. Load Quick draft (same as revise)
  #   2. Use Sonnet to create an edit plan from the user_prompt (editorial feedback)
  #   3. Run PostWriterJob synchronously with the plan
  #   4. Evaluate the result
  #
  def generate_agent(bundle)
    case_name = @test_case["name"]

    # Read Quick artifact — skip if missing
    quick_path = find_artifact(case_name, "quick_post")
    unless quick_path
      skip "Agent requires Quick artifacts. Run: EVAL_TIER=quick bin/test-lane --eval test/evals/post_generation_eval_test.rb"
    end

    puts "    [RUNNER] Agent: Reading Quick artifact: #{File.basename(quick_path)}"

    # Rebuild Post from Quick serialization
    begin
      post = EvalPostSerializer.deserialize_post(quick_path, bundle: bundle, expected_prompt_sha: prompt_sha)
    rescue EvalPostSerializer::StaleArtifact => e
      skip "#{e.message}. Run: EVAL_TIER=quick bin/test-lane --eval test/evals/post_generation_eval_test.rb"
    end
    save_with_deadlock_retry!(post)

    # Store prior draft for judge context
    @prior_draft_body = post.structured_content&.dig("body")
    @prior_draft_title = post.title

    # Build edit plan from user_prompt (editorial feedback)
    instructions = normalize_user_prompt
    unless instructions.present?
      skip "Agent tier requires user_prompt (editorial feedback) in the test case"
    end

    # Use Sonnet to create the edit plan (simulates the chat agent)
    puts "    [RUNNER] Agent: Creating edit plan from feedback via Sonnet..."
    $stdout.flush
    edit_plan = create_edit_plan_via_sonnet(post, instructions)
    puts "    [RUNNER] Agent: Edit plan created: #{edit_plan[:notes_summary]} (#{edit_plan[:edits].length} edits)"

    # Store edit plan for expected_plan_types assertion
    @agent_edit_plan = edit_plan

    if EvalLogger.enabled?
      EvalLogger.step("Agent edit plan: #{edit_plan[:notes_summary]}")
      EvalLogger.step("Agent edit plan JSON: #{edit_plan.to_json}")
    end
    if ENV["EVAL_VERBOSE"]
      puts "    [RUNNER] Agent edit plan:"
      edit_plan[:edits].each_with_index do |edit, i|
        puts "      #{i + 1}. #{edit[:type]} — #{edit[:editorial_notes]&.truncate(80)}"
      end
    end

    # Run PostWriterJob synchronously (not async)
    puts "    [RUNNER] Agent: Executing edit plan via PostWriterJob..."
    $stdout.flush
    post.update!(generation_status: :generating, async_job_type: "writer_edit", async_job_started_at: Time.current)
    PostWriterJob.perform_now(post.id, edit_plan.to_json)
    post.reload
    puts "    [RUNNER] Agent: Execution complete: \"#{post.title}\""

    # Store prompts for verification
    @generation_prompt = post.generation_prompt

    log_verbose_body(post)
    post
  end

  # Use Sonnet to translate editorial feedback into a structured edit plan.
  # This simulates what the Writer Chat agent does in production.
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

    # Parse JSON from response
    json_text = response[:content]&.strip
    # Strip markdown code fences if present
    json_text = json_text.gsub(/\A```(?:json)?\s*/, "").gsub(/\s*```\z/, "") if json_text&.include?("```")
    plan = JSON.parse(json_text, symbolize_names: true)

    # Ensure all edits have status: pending
    plan[:edits]&.each { |e| e[:status] = "pending" }
    plan[:post_id] = post.id
    plan[:created_at] = Time.current.iso8601
    plan
  rescue JSON::ParserError => e
    # Fallback: create a simple revise_full plan from the feedback
    Rails.logger.warn("[EvalRunner] Sonnet plan parse failed: #{e.message}, using fallback plan")
    {
      strategy: "surgical_edit",
      notes_summary: feedback.truncate(100),
      edits: [{ type: "revise_full", editorial_notes: feedback, status: "pending" }],
      post_id: post.id,
      created_at: Time.current.iso8601
    }
  end

  # ─────────────────────────────────────────────────────────────
  # MEGA TIER — reads LFG artifacts, runs comparator + regen
  # ─────────────────────────────────────────────────────────────

  def generate_mega(bundle)
    case_name = @test_case["name"]

    # Read LFG artifacts — skip if missing
    lfg_post_path = find_artifact(case_name, "lfg_post")
    lfg_quick_pv_path = find_artifact(case_name, "lfg_quick_post_version")
    unless lfg_post_path && lfg_quick_pv_path
      skip "MEGA requires LFG artifacts. Run: EVAL_TIER=lfg bin/test-lane --eval test/evals/post_generation_eval_test.rb"
    end

    puts "    [RUNNER] MEGA: Reading LFG artifacts..."

    # Rebuild Post from LFG serialization (validates prompt_sha)
    begin
      post = EvalPostSerializer.deserialize_post(lfg_post_path, bundle: bundle, expected_prompt_sha: prompt_sha)
    rescue EvalPostSerializer::StaleArtifact => e
      skip "#{e.message}. Run: EVAL_TIER=lfg bin/test-lane --eval test/evals/post_generation_eval_test.rb"
    end
    save_with_deadlock_retry!(post)

    # Rebuild Quick PostVersion from LFG's serialized snapshot (trigger: "reingest")
    begin
      EvalPostSerializer.deserialize_post_version(lfg_quick_pv_path, post: post, expected_prompt_sha: prompt_sha)
    rescue EvalPostSerializer::StaleArtifact => e
      skip "#{e.message}. Run: EVAL_TIER=lfg bin/test-lane --eval test/evals/post_generation_eval_test.rb"
    end

    # Comparator — mirrors production exactly (auto-pick, no explicit version_ids)
    # Sees: Quick PV (deserialized) + current post (LFG content) = 2 items
    puts "    [RUNNER] MEGA: Running PostVersionComparator..."
    comparison = PostVersionComparator.new(post).compare!
    @comparator_output = comparison

    # Apply user_prompt if present
    instructions = normalize_user_prompt
    post.update!(user_prompt: instructions) if instructions.present?

    # Link associated bundles if specified
    link_associated_bundles(post)

    # MEGA generation — internally snapshots LFG as PostVersion, then overwrites with MEGA
    post.reload
    puts "    [RUNNER] MEGA: Regenerating with synthesis_context..."
    $stdout.flush
    PostRegenerationService.new(
      post, thinking_mode: :max_thinking,
      synthesis_context: comparison
    ).regenerate!
    post.reload
    puts "    [RUNNER] MEGA complete: \"#{post.title}\""

    # Serialize MEGA artifacts
    sha = mega_prompt_sha
    EvalPostSerializer.serialize_post(post, artifacts_path("mega_post"), prompt_sha: sha)
    versions = post.post_versions.chronological
    if versions.first
      EvalPostSerializer.serialize_post_version_from_db(
        versions.first, artifacts_path("mega_quick_post_version"), prompt_sha: sha
      )
    end
    if versions.second
      EvalPostSerializer.serialize_post_version_from_db(
        versions.second, artifacts_path("mega_lfg_post_version"), prompt_sha: sha
      )
    end
    File.write(artifacts_path("mega_comparator"), JSON.pretty_generate(comparison))

    log_verbose_body(post)
    post
  end

  def cache_suite
    "#{SUITE_NAME}/#{self.class.eval_tier}"
  end

  def generate_cache_key
    input = {
      name: @test_case["name"],
      bundle_id: @test_case["bundle_id"],
      content: @test_case["content"],
      user_prompt: @test_case["user_prompt"],
      prompt_sha: prompt_sha,
      # Auto-invalidates when CACHED_POST_FIELDS changes (add/remove a field → new key)
      cache_fields_sha: Digest::SHA256.hexdigest(CACHED_POST_FIELDS.join("|"))[0..7],
      tier: self.class.eval_tier,
      voice_mode: self.class.voice_mode
    }
    Digest::SHA256.hexdigest(input.to_json)[0..15]
  end

  def prompt_sha
    EvalCache.files_sha(PROMPT_SOURCE_FILES)
  end

  def mega_prompt_sha
    EvalCache.files_sha(PROMPT_SOURCE_FILES + MEGA_SOURCE_FILES)
  end

  # ─────────────────────────────────────────────────────────────
  # SHARED HELPERS (used by generate_with_user_prompt, generate_lfg, generate_mega)
  # ─────────────────────────────────────────────────────────────

  # Normalize user_prompt from test case — can be string or array (legacy)
  def normalize_user_prompt
    raw = @test_case["user_prompt"]
    return nil if raw.blank?
    raw.is_a?(Array) ? raw.join("\n") : raw.to_s
  end

  # Link associated bundles to a post (by ID or fixture name)
  def link_associated_bundles(post)
    associated_bundle_ids = @test_case["associated_bundle_ids"] || []
    associated_fixtures = @test_case["associated_fixtures"] || []

    if associated_bundle_ids.any?
      puts "    [RUNNER] Linking #{associated_bundle_ids.length} associated bundles by ID..."
      associated_bundle_ids.each do |bundle_id|
        assoc_bundle = ContentBundle.find_by(id: bundle_id)
        if assoc_bundle
          post.post_bundle_associations.find_or_create_by!(content_bundle: assoc_bundle)
          puts "      Linked bundle ##{bundle_id}"
        else
          puts "      WARNING: Bundle ##{bundle_id} not found"
        end
      end
    end

    if associated_fixtures.any?
      puts "    [RUNNER] Linking #{associated_fixtures.length} associated bundles by fixture..."
      require_relative "fixtures/bundle_fixture_loader"
      associated_fixtures.each do |fixture_name|
        assoc_bundle = BundleFixtureLoader.load(fixture_name)
        if assoc_bundle
          post.post_bundle_associations.find_or_create_by!(content_bundle: assoc_bundle)
          puts "      Linked fixture '#{fixture_name}' (bundle ##{assoc_bundle.id})"
        else
          puts "      WARNING: Fixture bundle '#{fixture_name}' failed to load"
        end
      end
    end
  end

  # Log post body in verbose mode
  def log_verbose_body(post)
    return unless ENV["EVAL_VERBOSE"]
    body = post.structured_content&.dig("body") || ""
    EvalLogger.step("GENERATED ARTICLE BODY")
    body.each_line { |line| EvalLogger.step(line.chomp) } if body.present?
    puts "    " + "-" * 70
    puts body.presence || "(no body)"
    puts "    " + "=" * 70
  end

  # ─────────────────────────────────────────────────────────────
  # SERIALIZED ARTIFACT PATHS
  # ─────────────────────────────────────────────────────────────

  def artifacts_dir
    label = EvalResultStorage.auto_label
    date = Date.current.to_s
    Rails.root.join("test/evals/serialized_posts/#{label}_#{date}")
  end

  def artifacts_path(artifact_type)
    FileUtils.mkdir_p(artifacts_dir)
    artifacts_dir.join("#{@test_case['name']}_#{artifact_type}.json")
  end

  def find_artifact(case_name, artifact_type)
    base = Rails.root.join("test/evals/serialized_posts")
    return nil unless Dir.exist?(base)

    # Filter by current branch label first (decision #19)
    label = EvalResultStorage.auto_label
    candidates = Dir.glob(base.join("#{label}*/#{case_name}_#{artifact_type}.json")).sort
    return candidates.last if candidates.any?

    # Fallback: any matching artifact (cross-branch compat)
    candidates = Dir.glob(base.join("*/#{case_name}_#{artifact_type}.json")).sort
    candidates.last
  end

  # Minitest skip helper — works inside runner methods called from test context
  def skip(message)
    raise Minitest::Skip, message
  end

  def extract_post_data(post)
    data = {}
    CACHED_POST_FIELDS.each { |f| data[f] = post.send(f) }
    data
  end

  def build_post_from_cache(cached)
    attrs = {}
    CACHED_POST_FIELDS.each do |f|
      val = cached[f]
      attrs[f] = val.is_a?(Hash) ? val.deep_stringify_keys : val
    end
    Post.new(attrs)
  end

  def evaluate_expectations(post, source_context)
    failures = []
    expectations = @test_case["expectations"] || []

    expectations.each do |expectation|
      failure = evaluate_expectation(expectation, post, source_context)
      next unless failure

      # evaluate_quality_check returns an array, others return a single hash
      if failure.is_a?(Array)
        failures.concat(failure)
      else
        failures << failure
      end
    end

    failures
  end

  def evaluate_expectation(expectation, post, source_context)
    # Allow expectations to be skipped for specific tiers (e.g., agent tier
    # uses PostWriterJob not PostReviseService, so prompt markers differ)
    skip_tiers = expectation["skip_if_tier"] || []
    return nil if skip_tiers.include?(self.class.eval_tier)

    case expectation["type"]
    when "has_title"
      evaluate_has_title(expectation, post)
    when "has_tldr"
      evaluate_has_tldr(expectation, post)
    when "has_featured_image"
      evaluate_has_featured_image(expectation, post)
    when "featured_image_not_in_body"
      evaluate_featured_image_not_in_body(expectation, post)
    when "body_contains"
      evaluate_body_contains(expectation, post)
    when "body_contains_any"
      evaluate_body_contains_any(expectation, post)
    when "body_excludes"
      evaluate_body_excludes(expectation, post)
    when "body_excludes_outside_excerpts"
      evaluate_body_excludes_outside_excerpts(expectation, post)
    when "title_excludes"
      evaluate_title_excludes(expectation, post)
    when "tldr_excludes"
      evaluate_tldr_excludes(expectation, post)
    when "body_has_headers"
      evaluate_body_has_headers(expectation, post)
    when "body_min_length"
      evaluate_body_min_length(expectation, post)
    when "call_to_action_type"
      evaluate_call_to_action_type(expectation, post)
    when "quality_check"
      evaluate_quality_check(expectation, post, source_context)
    when "has_channels"
      evaluate_has_channels(expectation, post)
    when "has_meta_feedback"
      evaluate_has_meta_feedback(expectation, post)
    when "has_outline"
      evaluate_has_outline(expectation, post)
    when "outline_has_featured_media"
      evaluate_outline_has_featured_media(expectation, post)
    when "outline_has_tweet_embeds"
      evaluate_outline_has_tweet_embeds(expectation, post)
    when "has_read_time"
      evaluate_has_read_time(expectation, post)
    when "has_featured_caption"
      evaluate_has_featured_caption(expectation, post)
    when "research_prompt_contains"
      evaluate_research_prompt_contains(expectation, post)
    when "generation_prompt_contains"
      evaluate_generation_prompt_contains(expectation, post)
    when "research_prompt_excludes"
      evaluate_research_prompt_excludes(expectation, post)
    when "generation_prompt_excludes"
      evaluate_generation_prompt_excludes(expectation, post)
    when "research_completed"
      evaluate_research_completed(expectation, post)
    when "no_expanded_tweet_media_duplication"
      evaluate_no_expanded_tweet_media_duplication(expectation, post)
    when "body_contains_count"
      evaluate_body_contains_count(expectation, post)
    when "outline_has_sounds_like_garry"
      evaluate_outline_has_sounds_like_garry(expectation, post)
    when "has_subtitle"
      evaluate_has_subtitle(expectation, post)
    when "outline_elements_in_body"
      evaluate_outline_elements_in_body(expectation, post)
    when "outline_sources_cited"
      evaluate_outline_sources_cited(expectation, post)
    when "source_audit_ran"
      evaluate_source_audit_ran(expectation, post)
    when "discover_related_content_called"
      evaluate_discover_related_content_called(expectation, post)
    when "urls_from_sources"
      evaluate_urls_from_sources(expectation, post)
    when "expected_plan_types"
      evaluate_expected_plan_types(expectation, post)
    else
      { type: :unknown, error: "Unknown expectation type: #{expectation['type']}" }
    end
  end

  def evaluate_has_title(expectation, post)
    return { type: :has_title, error: "Title is blank" } if post.title.blank?

    words = post.title.split.length

    if expectation["min_words"] && words < expectation["min_words"]
      return { type: :has_title, error: "Title too short: #{words} words (min: #{expectation['min_words']})" }
    end

    if expectation["max_words"] && words > expectation["max_words"]
      return { type: :has_title, error: "Title too long: #{words} words (max: #{expectation['max_words']})" }
    end

    nil
  end

  def evaluate_has_tldr(expectation, post)
    tldr = post.structured_content&.dig("tldr")
    return { type: :has_tldr, error: "TLDR is blank" } if tldr.blank?

    chars = tldr.length

    if expectation["min_chars"] && chars < expectation["min_chars"]
      return { type: :has_tldr, error: "TLDR too short: #{chars} chars (min: #{expectation['min_chars']})" }
    end

    if expectation["max_chars"] && chars > expectation["max_chars"]
      return { type: :has_tldr, error: "TLDR too long: #{chars} chars (max: #{expectation['max_chars']})" }
    end

    nil
  end

  def evaluate_has_featured_image(expectation, post)
    # Check if the LLM selected a featured image. For cached posts the association
    # won't resolve (ContentMedia record doesn't exist in current test DB), so we
    # also accept the raw column value or the structured_content media ID.
    has_image = post.featured_content_media_id.present? ||
                post.structured_content&.dig("featured_media_id").present? ||
                post.featured_content_media.present?

    unless has_image
      return { type: :has_featured_image, error: "No featured image selected (featured_content_media_id and featured_media_id both nil)" }
    end

    # Get the selected media ID and compute its index in the available media list
    # The media is formatted in PostPromptBuilder in a specific order by bundle_item.position
    featured_media_id = post.structured_content&.dig("featured_media_id")

    # Index computation and debug logging require the actual ContentMedia records
    # (only available for persisted posts with DB access, not cached Post.new)
    selected_index = nil
    if featured_media_id && post.persisted? && post.content_bundle
      # Get media in the same order as PostPromptBuilder formats them
      all_media = post.content_bundle.content_bundle_items
                     .includes(content_source: :content_media)
                     .order(:position)
                     .flat_map { |item| item.content_source.content_media.order(:position) }

      selected_index = all_media.find_index { |m| m.id == featured_media_id }
    end

    # Debug logging (only meaningful for persisted posts with real media records)
    if ENV["EVAL_VERBOSE"]
      puts "    [RUNNER DEBUG] Featured image selected?: true"
      puts "    [RUNNER DEBUG] Featured media ID: #{featured_media_id}"
      puts "    [RUNNER DEBUG] Featured content media ID: #{post.featured_content_media_id}"
      puts "    [RUNNER DEBUG] Computed index: #{selected_index}" if selected_index
      if post.persisted? && post.content_bundle
        all_media = post.content_bundle.content_bundle_items
                       .includes(content_source: :content_media)
                       .order(:position)
                       .flat_map { |item| item.content_source.content_media.order(:position) }
        puts "    [RUNNER DEBUG] Available media (#{all_media.count} total):"
        all_media.each_with_index do |m, i|
          dims = "#{m.metadata['width']}x#{m.metadata['height']}"
          marker = m.id == featured_media_id ? " <-- SELECTED" : ""
          puts "      [#{i}] ID=#{m.id} #{dims} #{m.visual_description&.truncate(50)}#{marker}"
        end
      elsif !post.persisted?
        puts "    [RUNNER DEBUG] (cached post — media index not available)"
      end
    end

    # If expect_index_in is specified, verify the right image was selected
    if expectation["expect_index_in"].present?
      allowed_indices = expectation["expect_index_in"]
      unless allowed_indices.include?(selected_index)
        return {
          type: :has_featured_image,
          error: "Featured image index #{selected_index} not in expected indices #{allowed_indices}. " \
                 "Expected high-quality editorial photos at indices #{allowed_indices}, but got index #{selected_index}."
        }
      end
    end

    # If expect_index is specified, verify exact match
    if expectation["expect_index"].present?
      expected_index = expectation["expect_index"]
      unless selected_index == expected_index
        return {
          type: :has_featured_image,
          error: "Featured image index #{selected_index} does not match expected index #{expected_index}"
        }
      end
    end

    nil
  end

  def evaluate_featured_image_not_in_body(expectation, post)
    featured_id = post.structured_content&.dig("featured_media_id")
    return nil if featured_id.blank?  # No featured image selected, nothing to check

    body = post.structured_content&.dig("body") || ""

    # Check if the featured_media_id appears in the body as {{media:ID}} or {{media:ID|caption}}
    if body.match?(/\{\{media:#{featured_id}(?:\|[^}]*)?\}\}/)
      return {
        type: :featured_image_not_in_body,
        error: "Featured image (media ID #{featured_id}) is duplicated in the body. " \
               "The featured image already appears as the hero image - don't use it again inline."
      }
    end

    nil
  end

  def evaluate_body_contains(expectation, post)
    body = post.structured_content&.dig("body") || ""
    patterns = expectation["patterns"] || []

    missing = patterns.reject do |pattern|
      if pattern.start_with?("/") && pattern.end_with?("/i")
        # Regex pattern with case-insensitive flag
        regex = Regexp.new(pattern[1..-3], Regexp::IGNORECASE)
        body.match?(regex)
      elsif pattern.start_with?("/") && pattern.end_with?("/")
        # Regex pattern
        regex = Regexp.new(pattern[1..-2])
        body.match?(regex)
      else
        # Simple string match
        body.include?(pattern)
      end
    end

    return nil if missing.empty?

    { type: :body_contains, error: "Body missing patterns: #{missing.join(', ')}" }
  end

  def evaluate_body_contains_any(expectation, post)
    body = post.structured_content&.dig("body") || ""
    patterns = expectation["patterns"] || []

    matched = patterns.any? do |pattern|
      if pattern.start_with?("/") && pattern.end_with?("/i")
        regex = Regexp.new(pattern[1..-3], Regexp::IGNORECASE)
        body.match?(regex)
      elsif pattern.start_with?("/") && pattern.end_with?("/")
        regex = Regexp.new(pattern[1..-2])
        body.match?(regex)
      else
        body.include?(pattern)
      end
    end

    return nil if matched

    { type: :body_contains_any, error: "Body must contain at least one of: #{patterns.join(', ')}" }
  end

  def evaluate_body_excludes(expectation, post)
    body = post.structured_content&.dig("body") || ""
    patterns = expectation["patterns"] || []

    found = patterns.select do |pattern|
      if pattern.start_with?("/") && pattern.end_with?("/i")
        regex = Regexp.new(pattern[1..-3], Regexp::IGNORECASE)
        body.match?(regex)
      elsif pattern.start_with?("/") && pattern.end_with?("/")
        regex = Regexp.new(pattern[1..-2])
        body.match?(regex)
      else
        body.include?(pattern)
      end
    end

    return nil if found.empty?

    { type: :body_excludes, error: "Body contains forbidden patterns: #{found.join(', ')}" }
  end

  def evaluate_body_excludes_outside_excerpts(expectation, post)
    body = post.structured_content&.dig("body") || ""
    patterns = expectation["patterns"] || []

    # Remove excerpt blocks from consideration - these are direct quotes and allowed
    body_without_excerpts = body.gsub(/\{\{excerpt:\d+\|[^}]+\}\}/, "")

    found = patterns.select do |pattern|
      if pattern.start_with?("/") && pattern.end_with?("/i")
        regex = Regexp.new(pattern[1..-3], Regexp::IGNORECASE)
        body_without_excerpts.match?(regex)
      elsif pattern.start_with?("/") && pattern.end_with?("/")
        regex = Regexp.new(pattern[1..-2])
        body_without_excerpts.match?(regex)
      else
        body_without_excerpts.include?(pattern)
      end
    end

    return nil if found.empty?

    { type: :body_excludes_outside_excerpts, error: "Body (outside excerpts) contains forbidden jargon: #{found.join(', ')}" }
  end

  def evaluate_title_excludes(expectation, post)
    title = post.title || ""
    patterns = expectation["patterns"] || []

    found = patterns.select do |pattern|
      if pattern.start_with?("/") && pattern.end_with?("/i")
        regex = Regexp.new(pattern[1..-3], Regexp::IGNORECASE)
        title.match?(regex)
      elsif pattern.start_with?("/") && pattern.end_with?("/")
        regex = Regexp.new(pattern[1..-2])
        title.match?(regex)
      else
        title.include?(pattern)
      end
    end

    return nil if found.empty?

    { type: :title_excludes, error: "Title contains forbidden jargon: #{found.join(', ')}" }
  end

  def evaluate_tldr_excludes(expectation, post)
    tldr = post.structured_content&.dig("tldr") || ""
    patterns = expectation["patterns"] || []

    found = patterns.select do |pattern|
      if pattern.start_with?("/") && pattern.end_with?("/i")
        regex = Regexp.new(pattern[1..-3], Regexp::IGNORECASE)
        tldr.match?(regex)
      elsif pattern.start_with?("/") && pattern.end_with?("/")
        regex = Regexp.new(pattern[1..-2])
        tldr.match?(regex)
      else
        tldr.include?(pattern)
      end
    end

    return nil if found.empty?

    { type: :tldr_excludes, error: "TLDR contains forbidden jargon: #{found.join(', ')}" }
  end

  def evaluate_body_has_headers(expectation, post)
    body = post.structured_content&.dig("body") || ""

    # Match markdown headers (## or ###)
    # Use [^\n] instead of . because Ruby's m flag makes . match newlines
    headers = body.scan(/^##+ [^\n]+$/m)
    header_count = headers.length

    min_headers = expectation["min_headers"] || 2

    if header_count < min_headers
      return {
        type: :body_has_headers,
        error: "Body has #{header_count} headers but expected at least #{min_headers}. " \
               "Long-form articles should be broken into themed sections with headers."
      }
    end

    nil
  end

  def evaluate_body_min_length(expectation, post)
    body = post.structured_content&.dig("body") || ""
    min_words = expectation["min_words"] || 200
    word_count = body.split.length

    if word_count < min_words
      return {
        type: :body_min_length,
        error: "Body has #{word_count} words but expected at least #{min_words}. " \
               "Posts based on substantial articles should be longer and more detailed."
      }
    end

    nil
  end

  def evaluate_call_to_action_type(expectation, post)
    cta = post.structured_content&.dig("call_to_action")
    return { type: :call_to_action_type, error: "No call to action present" } if cta.blank?

    actual_type = cta["type"]
    expected_type = expectation["expected"]
    not_expected = expectation["not_expected"] || []

    if expected_type && actual_type != expected_type
      return { type: :call_to_action_type, error: "Expected CTA type '#{expected_type}', got '#{actual_type}'" }
    end

    if not_expected.include?(actual_type)
      return { type: :call_to_action_type, error: "CTA type '#{actual_type}' is not appropriate for this content" }
    end

    # Check URL contains pattern if specified
    if expectation["url_contains"]
      actual_url = cta["url"] || ""
      unless actual_url.include?(expectation["url_contains"])
        return { type: :call_to_action_type, error: "CTA URL '#{actual_url.truncate(50)}' does not contain '#{expectation['url_contains']}'" }
      end
    end

    # Check URL is present if required
    if expectation["url_required"] && cta["url"].blank?
      return { type: :call_to_action_type, error: "CTA type '#{actual_type}' requires a URL but none was provided" }
    end

    nil
  end

  def evaluate_has_channels(expectation, post)
    # Get channels from post classifications (persisted) or structured_content (cached)
    actual_channels = if post.persisted? && post.post_classifications.loaded?
      post.post_classifications.map { |pc| pc.channel.name }
    elsif post.persisted?
      post.post_classifications.includes(:channel).map { |pc| pc.channel.name }
    else
      # Cached post - channels stored in structured_content
      Array(post.structured_content&.dig("channels"))
    end

    # Check required channels (must be present)
    if expectation["required"].present?
      missing = expectation["required"] - actual_channels
      if missing.any?
        return { type: :has_channels, error: "Missing required channels: #{missing.join(', ')}. Got: #{actual_channels.join(', ')}" }
      end
    end

    # Check expected_any (at least one must be present)
    if expectation["expected_any"].present?
      found = (expectation["expected_any"] & actual_channels).any?
      unless found
        return { type: :has_channels, error: "Expected at least one of: #{expectation['expected_any'].join(', ')}. Got: #{actual_channels.join(', ')}" }
      end
    end

    # Check forbidden channels (must NOT be present)
    if expectation["forbidden"].present?
      found_forbidden = expectation["forbidden"] & actual_channels
      if found_forbidden.any?
        return { type: :has_channels, error: "Forbidden channels found: #{found_forbidden.join(', ')}" }
      end
    end

    nil
  end

  def evaluate_has_meta_feedback(expectation, post)
    meta = post.structured_content&.dig("meta")

    # If require_meta or require_confidence is set, meta must be present
    if (expectation["require_meta"] || expectation["require_confidence"]) && meta.blank?
      return { type: :has_meta_feedback, error: "Meta feedback is required but not present" }
    end

    # If meta is present, validate its structure
    return nil if meta.blank?

    # Check confidence is valid if present
    if meta["confidence"].present?
      valid_confidence = %w[high medium low]
      unless valid_confidence.include?(meta["confidence"])
        return { type: :has_meta_feedback, error: "Invalid confidence value: #{meta['confidence']}. Must be one of: #{valid_confidence.join(', ')}" }
      end
    end

    # If require_confidence is set, confidence must be present within meta
    if expectation["require_confidence"] && meta["confidence"].blank?
      return { type: :has_meta_feedback, error: "Confidence rating is required but not present in meta" }
    end

    # Check that arrays are actually arrays if present
    %w[confusion missing_info prompt_suggestions].each do |field|
      if meta[field].present? && !meta[field].is_a?(Array)
        return { type: :has_meta_feedback, error: "Meta field '#{field}' should be an array, got: #{meta[field].class}" }
      end
    end

    # If expect_low_confidence is set, verify confidence matches source quality
    if expectation["expect_low_confidence"] && meta["confidence"] != "low"
      return { type: :has_meta_feedback, error: "Expected low confidence for weak source material, got: #{meta['confidence']}" }
    end

    nil
  end

  def evaluate_quality_check(expectation, post, source_context)
    criteria = expectation["criteria"] || {}

    # Track which criteria were EXPLICITLY listed in the YAML case.
    # When a case lists specific criteria, only those gate pass/fail.
    # The judge still scores everything (for observability in logs), but
    # failures on non-explicit criteria are filtered out. This prevents
    # incidental failures like jane_kim failing on excerpt_speaker_attribution
    # when it only tests uses_article_facts/attribution_accuracy/etc.
    #
    # If no criteria are listed (empty hash), ALL defaults apply (backward compatible).
    explicit_criteria = criteria.keys.map(&:to_sym).to_set

    # source_context is a hash with :prompt and :linked_articles
    prompt = source_context[:prompt]
    linked_articles = source_context[:linked_articles] || []

    # Handle skip_if_no_articles - set skipped criteria to threshold 0.0 so they always pass
    # (We can't just remove them because the judge merges with DEFAULT_THRESHOLDS)
    # Check ORIGINAL test case content, not post-generation bundle — RAG discoveries during
    # Phase 1 can add rag_discovered items to ephemeral bundles, making linked_articles non-empty
    # even when the test case itself has no articles.
    skip_if_no_articles = expectation["skip_if_no_articles"] || []
    if skip_if_no_articles.any?
      has_original_articles = if @test_case["content"]
        # Ephemeral test: only has articles if explicitly defined in content config
        (@test_case["content"]["articles"] || []).any?
      else
        # Fixture/bundle test: check actual bundle content
        linked_articles.present? && linked_articles.any?
      end
      unless has_original_articles
        skip_if_no_articles.each do |criterion_name|
          criteria[criterion_name] = 0.0  # Set to 0.0 so any score passes
        end
      end
    end

    # If all criteria were skipped, return nil (pass)
    return nil if criteria.empty?

    judge = PostGenerationJudge.new

    # Extract article_type from post outline for type-aware judging
    article_type = post.outline&.dig("article_type")

    result = judge.evaluate(post, source_context, criteria, article_type: article_type)
    @judge_scores = result[:scores]
    @persona_critiques = result[:persona_critiques] || {}
    @persona_critiques.each do |name, critique|
      next unless critique.present?
      label = name.to_s.upcase.tr('_', ' ')
      puts "\n    [#{label}] #{critique}\n"
    end

    return nil if result[:passed]

    # EXPLICIT CRITERIA GATING: If the YAML listed specific criteria, filter failures
    # to only those criteria. Non-explicit criteria are informational only.
    if explicit_criteria.any? && result[:failures].present?
      gating_failures = result[:failures].select { |f| explicit_criteria.include?(f[:criterion].to_sym) }
      non_gating = result[:failures].reject { |f| explicit_criteria.include?(f[:criterion].to_sym) }

      if non_gating.any?
        non_gating_desc = non_gating.map { |f| "#{f[:criterion]}=#{f[:score]}" }.join(", ")
        puts "    [INFO] Non-gating failures (not in explicit criteria): #{non_gating_desc}"
      end

      # If only non-gating criteria failed, pass
      if gating_failures.empty?
        puts "    [INFO] All failures were on non-explicit criteria — passing"
        return nil
      end

      # Replace failures with only gating ones for retry logic below
      result = result.merge(failures: gating_failures)
    end

    # RETRY LOGIC: LLM judge scores are stochastic. If ALL failures are borderline
    # (score within 0.2 of threshold), re-judge once. The generation is cached —
    # only the judge Sonnet call (~$0.01) is repeated.
    borderline_margin = 0.2
    all_borderline = result[:failures].all? do |f|
      f[:score] >= (f[:threshold] - borderline_margin)
    end

    if all_borderline
      borderline_criteria = result[:failures].map { |f| "#{f[:criterion]}=#{f[:score]}" }.join(", ")
      puts "    [JUDGE RETRY] Borderline failures (#{borderline_criteria}), re-judging..."

      retry_result = judge.evaluate(post, source_context, criteria, article_type: article_type)
      @judge_scores = retry_result[:scores]
      retry_critiques = retry_result[:persona_critiques] || {}
      retry_critiques.each do |name, critique|
        @persona_critiques[name] = critique if critique.present?
      end
      @persona_critiques.each do |name, critique|
        next unless critique.present?
        label = name.to_s.upcase.tr('_', ' ')
        puts "\n    [#{label} (retry)] #{critique}\n"
      end

      if retry_result[:passed]
        puts "    [JUDGE RETRY] Passed on retry"
        return nil
      end

      # Apply explicit criteria gating to retry result too
      if explicit_criteria.any? && retry_result[:failures].present?
        retry_result = retry_result.merge(
          failures: retry_result[:failures].select { |f| explicit_criteria.include?(f[:criterion].to_sym) }
        )
        if retry_result[:failures].empty?
          puts "    [JUDGE RETRY] All retry failures were on non-explicit criteria — passing"
          return nil
        end
      end

      # Use retry result (it's the freshest judgment)
      result = retry_result
      puts "    [JUDGE RETRY] Still failed: #{result[:failures].map { |f| "#{f[:criterion]}=#{f[:score]}" }.join(', ')}"
    end

    # Convert judge failures to our format
    result[:failures].map do |f|
      {
        type: :quality_check,
        criterion: f[:criterion],
        score: f[:score],
        threshold: f[:threshold],
        description: f[:description]
      }
    end
  end

  # Check that outline exists and has required fields
  def evaluate_has_outline(expectation, post)
    outline = post.outline

    return { type: :has_outline, error: "No outline present" } unless outline.present?

    required_fields = expectation["required_fields"] || []
    missing = required_fields.reject { |f| outline[f].present? }

    if missing.any?
      return { type: :has_outline, error: "Missing outline fields: #{missing.join(', ')}" }
    end

    nil
  end

  # Check that outline has a featured_media_id and optionally verify visual type
  def evaluate_outline_has_featured_media(expectation, post)
    outline = post.outline

    return { type: :outline_has_featured_media, error: "No outline found" } unless outline.present?

    featured_id = outline["featured_media_id"]
    return { type: :outline_has_featured_media, error: "No featured_media_id in outline" } unless featured_id.present?

    # Verify by visual description if specified
    if expectation["expect_visual_contains"].present?
      media = ContentMedia.find_by(id: featured_id)
      desc = media&.visual_description&.downcase || ""

      matches = expectation["expect_visual_contains"].any? { |term| desc.include?(term.downcase) }
      unless matches
        return {
          type: :outline_has_featured_media,
          error: "Featured media (ID #{featured_id}) doesn't match expected visual type. " \
                 "Expected one of: #{expectation['expect_visual_contains'].join(', ')}. " \
                 "Got: #{desc.truncate(100)}"
        }
      end
    end

    # Verify it doesn't contain excluded terms
    if expectation["expect_visual_excludes"].present?
      media = ContentMedia.find_by(id: featured_id)
      desc = media&.visual_description&.downcase || ""

      excluded = expectation["expect_visual_excludes"].select { |term| desc.include?(term.downcase) }
      if excluded.any?
        return {
          type: :outline_has_featured_media,
          error: "Featured media (ID #{featured_id}) contains excluded visual terms: #{excluded.join(', ')}. " \
                 "Description: #{desc.truncate(100)}"
        }
      end
    end

    nil
  end

  # Check that outline has tweet_embeds array
  def evaluate_outline_has_tweet_embeds(expectation, post)
    outline = post.outline

    return { type: :outline_has_tweet_embeds, error: "No outline found" } unless outline.present?

    tweet_embeds = outline["tweet_embeds"]
    return { type: :outline_has_tweet_embeds, error: "No tweet_embeds in outline" } unless tweet_embeds.is_a?(Array)

    min_embeds = expectation["min_embeds"] || 1
    if tweet_embeds.length < min_embeds
      return { type: :outline_has_tweet_embeds, error: "Too few embeds: #{tweet_embeds.length} (min: #{min_embeds})" }
    end

    # Check for specific mode requirements
    if expectation["has_compact"].present?
      compact_count = tweet_embeds.count { |e| e["mode"] == "compact" }
      if expectation["has_compact"] && compact_count == 0
        return { type: :outline_has_tweet_embeds, error: "Expected at least one compact embed, found none" }
      end
    end

    nil
  end

  # Check that post has read_time_minutes
  def evaluate_has_read_time(expectation, post)
    read_time = post.read_time_minutes

    return { type: :has_read_time, error: "No read_time_minutes present" } unless read_time.present?

    if expectation["min_minutes"] && read_time < expectation["min_minutes"]
      return { type: :has_read_time, error: "Read time too short: #{read_time} (min: #{expectation['min_minutes']})" }
    end

    if expectation["max_minutes"] && read_time > expectation["max_minutes"]
      return { type: :has_read_time, error: "Read time too long: #{read_time} (max: #{expectation['max_minutes']})" }
    end

    nil
  end

  # Check that Phase 1 research prompt contains specific patterns
  def evaluate_research_prompt_contains(expectation, post)
    prompt = @research_prompt || post.research_context&.dig("research_prompt") || ""
    patterns = expectation["patterns"] || []

    missing = patterns.reject do |pattern|
      match_pattern?(prompt, pattern)
    end

    return nil if missing.empty?

    { type: :research_prompt_contains, error: "Phase 1 research prompt missing patterns: #{missing.join(', ')}" }
  end

  # Check that Phase 2 generation prompt contains specific patterns
  def evaluate_generation_prompt_contains(expectation, post)
    prompt = @generation_prompt || post.generation_prompt || ""
    patterns = expectation["patterns"] || []

    missing = patterns.reject do |pattern|
      match_pattern?(prompt, pattern)
    end

    return nil if missing.empty?

    { type: :generation_prompt_contains, error: "Phase 2 generation prompt missing patterns: #{missing.join(', ')}" }
  end

  # Check that Phase 1 research prompt excludes specific patterns
  def evaluate_research_prompt_excludes(expectation, post)
    prompt = @research_prompt || post.research_context&.dig("research_prompt") || ""
    patterns = expectation["patterns"] || []

    found = patterns.select do |pattern|
      match_pattern?(prompt, pattern)
    end

    return nil if found.empty?

    { type: :research_prompt_excludes, error: "Phase 1 research prompt contains forbidden patterns: #{found.join(', ')}" }
  end

  # Check that Phase 2 generation prompt excludes specific patterns
  def evaluate_generation_prompt_excludes(expectation, post)
    prompt = @generation_prompt || post.generation_prompt || ""
    patterns = expectation["patterns"] || []

    found = patterns.select do |pattern|
      match_pattern?(prompt, pattern)
    end

    return nil if found.empty?

    { type: :generation_prompt_excludes, error: "Phase 2 generation prompt contains forbidden patterns: #{found.join(', ')}" }
  end

  # Helper to match patterns (string or regex)
  def match_pattern?(text, pattern)
    if pattern.start_with?("/") && pattern.end_with?("/i")
      regex = Regexp.new(pattern[1..-3], Regexp::IGNORECASE)
      text.match?(regex)
    elsif pattern.start_with?("/") && pattern.end_with?("/")
      regex = Regexp.new(pattern[1..-2])
      text.match?(regex)
    else
      text.include?(pattern)
    end
  end

  # Check that featured image has a caption from outline that adds meaning
  def evaluate_has_featured_caption(expectation, post)
    # First check outline for caption (Phase 1 planning)
    outline = post.outline
    caption = outline&.dig("featured_media_caption") || post.image_caption

    return { type: :has_featured_caption, error: "No featured_media_caption in outline and no image_caption on post" } unless caption.present?

    # Check minimum length (captions should be substantive, not just "A photo")
    min_chars = expectation["min_chars"] || 30
    if caption.length < min_chars
      return {
        type: :has_featured_caption,
        error: "Caption too short: #{caption.length} chars (min: #{min_chars}). Caption: \"#{caption.truncate(100)}\""
      }
    end

    # Check for required patterns (e.g., source attribution)
    if expectation["require_source_attribution"]
      source_patterns = [
        /Photo:\s*[@\w]+/i,        # Photo: SF Chronicle or Photo: @garrytan
        /Image:\s*[@\w]+/i,        # Image: SFist or Image: @BillAckman
        /Illustration:\s*[@\w]+/i, # Illustration: AI-generated
        /Source:\s*[@\w]+/i,       # Source: NYT
        /via\s+[@\w]+/i,           # via @username
        /from\s+[@\w]+/i,          # from SF Chronicle
        /@\w+\s+tweet/i,           # @garrytan tweet
        /\w+\s+Chronicle/i,        # SF Chronicle
        /\w+\s+Times/i,            # NY Times
        /AI-generated/i            # AI-generated
      ]
      has_source = source_patterns.any? { |p| caption.match?(p) }
      unless has_source
        return {
          type: :has_featured_caption,
          error: "Caption missing source attribution. Caption: \"#{caption.truncate(150)}\""
        }
      end
    end

    nil
  end

  # Check that research phase completed successfully (complete_research was called)
  # If revision instructions caused the research to fail, research_response will contain error JSON
  def evaluate_research_completed(expectation, post)
    research_response = post.research_context&.dig("research_response") || ""

    # Check for the error marker we set when complete_research was never called
    if research_response.include?("Research phase incomplete") ||
       research_response.include?("complete_research tool was never called")
      return {
        type: :research_completed,
        error: "Research phase failed - complete_research was never called. " \
               "This may indicate revision instructions confused the model or broke the task flow."
      }
    end

    # Also fail if research_response is empty (pre-fix code path)
    if research_response.blank?
      return {
        type: :research_completed,
        error: "Research response is empty - complete_research may not have been called."
      }
    end

    nil
  end

  # Check that expanded tweet embeds don't have their media shown separately
  # If a tweet is embedded in expanded mode, its image is already visible - don't also use {{media:ID}}
  def evaluate_no_expanded_tweet_media_duplication(expectation, post)
    body = post.structured_content&.dig("body") || ""
    bundle = post.content_bundle
    return nil unless bundle

    # Find all expanded tweet embeds (no |compact suffix)
    # Match {{tweet:URL}} but NOT {{tweet:URL|compact}}
    expanded_tweets = body.scan(/\{\{tweet:(https?:\/\/[^\}|]+)\}\}/).flatten

    return nil if expanded_tweets.empty?

    # For each expanded tweet, find its media and check if also embedded separately
    duplicates = []

    expanded_tweets.each do |tweet_url|
      # Find the content source for this tweet
      source = bundle.content_sources.find { |s| s.source_url == tweet_url }
      next unless source

      # Get media IDs attached to this tweet
      media_ids = source.content_media.pluck(:id)
      next if media_ids.empty?

      # Check if any of these media IDs appear in body as {{media:ID}}
      media_ids.each do |media_id|
        if body.match?(/\{\{media:#{media_id}(?:\|[^}]*)?\}\}/)
          duplicates << {
            tweet_url: tweet_url.truncate(60),
            media_id: media_id
          }
        end
      end
    end

    return nil if duplicates.empty?

    {
      type: :no_expanded_tweet_media_duplication,
      error: "Found #{duplicates.length} duplicate(s): expanded tweet embeds that ALSO have their media shown separately. " \
             "When using expanded mode, the tweet's image is already visible - don't also use {{media:ID}}. " \
             "Duplicates: #{duplicates.map { |d| "tweet #{d[:tweet_url]} + media ##{d[:media_id]}" }.join('; ')}"
    }
  end

  # Check that body contains at least min_matches of the given patterns
  # Unlike body_contains (all must match), this requires only N patterns to match
  def evaluate_body_contains_count(expectation, post)
    body = post.structured_content&.dig("body") || ""
    patterns = expectation["patterns"] || []
    min_matches = expectation["min_matches"] || 1

    matched_patterns = patterns.select do |pattern|
      if pattern.start_with?("/") && pattern.end_with?("/i")
        regex = Regexp.new(pattern[1..-3], Regexp::IGNORECASE)
        body.match?(regex)
      elsif pattern.start_with?("/") && pattern.end_with?("/")
        regex = Regexp.new(pattern[1..-2])
        body.match?(regex)
      else
        body.include?(pattern)
      end
    end

    match_count = matched_patterns.length

    return nil if match_count >= min_matches

    {
      type: :body_contains_count,
      error: "Body matched only #{match_count} patterns (min: #{min_matches}). " \
             "Matched: #{matched_patterns.join(', ')}",
      matched_count: match_count,
      min_matches: min_matches,
      matched_patterns: matched_patterns
    }
  end

  # Check that post has a subtitle with reasonable length
  def evaluate_has_subtitle(expectation, post)
    subtitle = post.subtitle

    return { type: :has_subtitle, error: "Subtitle is blank" } if subtitle.blank?

    chars = subtitle.length

    if expectation["min_chars"] && chars < expectation["min_chars"]
      return { type: :has_subtitle, error: "Subtitle too short: #{chars} chars (min: #{expectation['min_chars']})" }
    end

    if expectation["max_chars"] && chars > expectation["max_chars"]
      return { type: :has_subtitle, error: "Subtitle too long: #{chars} chars (max: #{expectation['max_chars']})" }
    end

    nil
  end

  # Check that high-score sounds_like_garry elements from Stage 1 appear in Stage 2 body
  # This verifies the flow from research to generation
  def evaluate_outline_elements_in_body(expectation, post)
    outline = post.outline
    return { type: :outline_elements_in_body, error: "No outline present" } unless outline.present?

    elements = outline["sounds_like_garry"]
    return nil unless elements.is_a?(Array) && elements.any?

    body = post.structured_content&.dig("body") || ""
    min_score = expectation["min_score"] || 75

    # Get high-score elements that should appear in body
    high_score = elements.select do |e|
      score = (e["score"] || e[:score] || 0).to_i
      score >= min_score
    end

    return nil if high_score.empty?

    # Check if each high-score element's key text appears in body
    # We do a fuzzy check - look for key phrases from the element
    missing = high_score.reject do |e|
      element_text = (e["element"] || e[:element]).to_s.downcase
      body_lower = body.downcase

      # Extract key words (3+ chars) and check if at least 50% appear in body
      key_words = element_text.split(/\s+/).select { |w| w.length >= 4 }.uniq
      return true if key_words.empty?

      matched = key_words.count { |w| body_lower.include?(w) }
      matched.to_f / key_words.length >= 0.5
    end

    return nil if missing.empty?

    {
      type: :outline_elements_in_body,
      error: "High-score elements (#{min_score}+) not found in body: #{missing.map { |e| (e['element'] || e[:element]).to_s.truncate(50) }.join(', ')}"
    }
  end

  # Check that Stage 1 identified sounds_like_garry elements
  # Verifies that Phase 1 research extracted voice elements from source content
  def evaluate_outline_has_sounds_like_garry(expectation, post)
    outline = post.outline
    return { type: :outline_has_sounds_like_garry, error: "No outline present" } unless outline.present?

    elements = outline["sounds_like_garry"]
    unless elements.is_a?(Array) && elements.any?
      return { type: :outline_has_sounds_like_garry, error: "No sounds_like_garry elements in outline" }
    end

    # Check minimum number of elements
    min_elements = expectation["min_elements"] || 1
    if elements.length < min_elements
      return {
        type: :outline_has_sounds_like_garry,
        error: "Too few sounds_like_garry elements: #{elements.length} (need #{min_elements})"
      }
    end

    # Check if any element meets minimum score threshold
    if expectation["require_score_above"]
      threshold = expectation["require_score_above"]
      max_score = elements.map { |e| (e["score"] || e[:score] || 0).to_i }.max
      if max_score < threshold
        return {
          type: :outline_has_sounds_like_garry,
          error: "Max element score #{max_score} below threshold #{threshold}. " \
                 "Need at least one high-scoring voice element."
        }
      end
    end

    # Check for specific voice traits if required
    if expectation["require_traits"]
      traits = elements.map { |e| e["voice_trait"] || e[:voice_trait] }.compact
      missing_traits = expectation["require_traits"] - traits
      if missing_traits.any?
        return {
          type: :outline_has_sounds_like_garry,
          error: "Missing required voice traits: #{missing_traits.join(', ')}"
        }
      end
    end

    nil  # pass
  end

  # Check that source URLs listed in the outline's sections actually appear as
  # links in the generated body. Catches the case where Phase 1 research finds a
  # source, the outline says "cite this", and Phase 2 generation drops the ball.
  #
  # Options:
  #   min_ratio: 0.75 (default) - fraction of outline sources that must appear in body
  #   exclude_author_tweets: false - if true, skip x.com/<post_author> URLs
  def evaluate_outline_sources_cited(expectation, post)
    outline = post.outline
    return { type: :outline_sources_cited, error: "No outline present" } unless outline.present?

    sections = outline["sections"]
    return nil unless sections.is_a?(Array) && sections.any?

    body = post.structured_content&.dig("body") || ""
    min_ratio = (expectation["min_ratio"] || 0.75).to_f

    # Collect all source URLs from outline sections
    all_sources = sections.flat_map { |s| s["sources"] || [] }.compact.uniq
    return nil if all_sources.empty?

    # Optionally exclude the post author's own tweets (they don't need citation)
    if expectation["exclude_author_tweets"]
      author_handle = post.content_bundle&.content_bundle_items
        &.find_by(role: "root")&.content_source
        &.metadata&.dig("username")
      if author_handle.present?
        all_sources = all_sources.reject { |url| url.match?(%r{x\.com/#{Regexp.escape(author_handle)}/}i) }
      end
    end
    return nil if all_sources.empty?

    # Check which sources appear in the body
    cited = all_sources.select { |url| source_cited_in_body?(url, body) }
    uncited = all_sources - cited

    ratio = cited.length.to_f / all_sources.length

    if ratio >= min_ratio
      nil # pass
    else
      {
        type: :outline_sources_cited,
        error: "Only #{cited.length}/#{all_sources.length} outline sources cited in body " \
               "(#{(ratio * 100).round}%, need #{(min_ratio * 100).round}%). " \
               "Missing: #{uncited.join(', ')}"
      }
    end
  end

  def evaluate_source_audit_ran(expectation, post)
    audit = post.structured_content&.dig("source_audit")

    unless audit.present?
      return { type: :source_audit_ran, error: "No source_audit in structured_content — Phase 3 may not have run" }
    end

    # Phase 3 ran but hit an error — still counts as "ran" (non-fatal)
    if audit.key?("error") || audit.key?(:error)
      return nil # Phase 3 attempted, error is acceptable
    end

    unless audit.key?("claims_found") || audit.key?(:claims_found)
      return { type: :source_audit_ran, error: "source_audit missing claims_found field" }
    end

    if expectation["min_claims_found"]
      actual = (audit["claims_found"] || audit[:claims_found]).to_i
      if actual < expectation["min_claims_found"]
        return { type: :source_audit_ran, error: "Found #{actual} claims (expected min #{expectation['min_claims_found']})" }
      end
    end

    if expectation["min_claims_sourced"]
      actual = (audit["claims_sourced"] || audit[:claims_sourced]).to_i
      if actual < expectation["min_claims_sourced"]
        return { type: :source_audit_ran, error: "Sourced #{actual} claims (expected min #{expectation['min_claims_sourced']})" }
      end
    end

    nil
  end

  def evaluate_discover_related_content_called(expectation, post)
    tool_log = post.research_context&.dig("tool_log") || []

    unless tool_log.any? { |entry| entry["tool"] == "discover_related_content" }
      return { type: :discover_related_content_called, error: "discover_related_content tool was not called during Phase 1 research (checked tool_log)" }
    end

    nil
  end

  # Verify all markdown link URLs in the post body come from the source index
  # or are in the allowed set (tweets, internal). Catches URL hallucination.
  def evaluate_urls_from_sources(expectation, post)
    body = post.body
    return nil if body.blank?

    source_index = post.source_index || []
    return nil if source_index.blank? && expectation["skip_if_no_sources"]

    normalize = ->(u) { PostSourceFinderService.normalize_url(u) }
    allowed_urls = Set.new(source_index.map { |s| normalize.call(s["url"] || s[:url]) }.compact)
    allow_tweets = expectation.fetch("allow_tweets", true)
    allow_internal = expectation.fetch("allow_internal", true)

    # Extract all markdown link URLs from body
    body_urls = body.scan(/\[[^\]]+\]\((https?:\/\/[^)]+)\)/).flatten

    bad_urls = body_urls.reject do |url|
      allowed_urls.include?(normalize.call(url)) ||
        (allow_tweets && url.match?(%r{(?:twitter\.com|x\.com)/\w+/status/})) ||
        (allow_internal && url.match?(%r{garryslist\.org}))
    end

    if bad_urls.any?
      return {
        type: :urls_from_sources,
        error: "#{bad_urls.length} URL(s) not in source index: #{bad_urls.first(5).join(', ')}#{bad_urls.length > 5 ? '...' : ''}"
      }
    end

    nil
  end

  # Verify the Sonnet planner chose expected edit types (agent tier only).
  # Catches cases where the planner silently falls back to revise_full
  # when a targeted edit type was expected.
  def evaluate_expected_plan_types(expectation, post)
    return nil unless @agent_edit_plan # Only applies to agent tier

    expected_types = expectation["types"] || []
    return nil if expected_types.empty?

    actual_types = (@agent_edit_plan[:edits] || []).map { |e| e[:type].to_s }

    missing = expected_types.select { |t| actual_types.none? { |a| a == t } }
    if missing.any?
      return {
        type: :expected_plan_types,
        error: "Sonnet planner missing expected edit types: #{missing.join(', ')}. " \
               "Actual plan: #{actual_types.join(', ')}. " \
               "Full plan: #{@agent_edit_plan[:notes_summary]}"
      }
    end

    nil
  end

  # Check if a source URL appears in the post body as a markdown link,
  # tweet embed, or plain URL reference
  def source_cited_in_body?(url, body)
    # Direct inclusion (markdown link, plain URL, etc.)
    return true if body.include?(url)

    # For tweet URLs, check {{tweet:...}} embeds by tweet ID
    if (match = url.match(%r{x\.com/\w+/status/(\d+)}))
      tweet_id = match[1]
      return true if body.include?(tweet_id)
    end

    # Partial URL match (domain + path, handles minor URL variations)
    begin
      uri = URI.parse(url)
      path_part = "#{uri.host}#{uri.path}"
      return true if body.include?(path_part)
    rescue URI::InvalidURIError
      # fall through
    end

    false
  end
end
