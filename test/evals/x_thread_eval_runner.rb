# frozen_string_literal: true

require_relative "fixtures/x_thread_fixture_loader"
require_relative "judges/x_thread_judge"
require_relative "support/eval_cache"
require_relative "support/file_tracer"

# Runs a single X thread eval case:
#   1. Loads fixture → Post with all fields
#   2. Creates XThread and runs XThreadDesignerService
#      - mode: design (default) → agentic design! with research tools
#      - mode: assembly → single-shot assemble! from pre-selected atoms
#   3. Evaluates structural expectations (tweet count, char limits, link)
#   4. Runs XThreadJudge for quality_check expectations
#
# Cache: Keyed by fixture name + mode + prompt SHA. Stores the generated
# thread so re-runs with unchanged prompts skip the expensive LLM call.
class XThreadEvalRunner
  SUITE_NAME = "x_threads"

  PROMPT_SOURCE_FILES = %w[
    app/services/x_thread_designer_service.rb
    app/services/x_thread_prompt_builder.rb
    app/services/x_thread_tools/base_tool.rb
    app/services/x_thread_tools/create_thread_tool.rb
    app/services/x_thread_tools/get_story_context_tool.rb
    app/services/x_thread_tools/get_thread_examples_tool.rb
    app/services/x_thread_tools/grok_x_search_tool.rb
    app/services/x_thread_tools/search_garry_takes_tool.rb
    app/services/x_thread_tools/search_knowledge_tool.rb
    app/services/x_thread_tools/search_x_posts_tool.rb
    app/services/x_thread_tools/exa_web_search_tool.rb
    app/services/content_atom_miner_service.rb
    app/models/concerns/tool_calling_loop.rb
    app/services/concerns/verbose_logging.rb
  ].freeze

  JUDGE_SOURCE_FILES = %w[
    test/evals/judges/x_thread_judge.rb
  ].freeze

  EvalResult = Struct.new(:name, :category, :passed, :failures, :duration, :judge_scores, keyword_init: true) do
    def to_h
      {
        name: name,
        category: category,
        passed: passed,
        failures: failures,
        duration_ms: (duration * 1000).round,
        judge_scores: judge_scores
      }
    end
  end

  class << self
    def load_all_cases(base_path = nil)
      base_path ||= Rails.root.join("test/evals/cases/x_threads")
      cases = []

      Dir.glob("#{base_path}/**/*.yml").each do |file|
        next if file.include?("/_legacy/")
        next if File.basename(file).start_with?("_")

        yaml = YAML.safe_load(File.read(file), permitted_classes: [Symbol])
        yaml["file_path"] = file
        yaml["category"] = "x_threads"
        cases << yaml
      end

      cases
    end
  end

  def initialize(test_case, cache_enabled: true)
    @test_case = test_case
    @cache_enabled = cache_enabled
  end

  def run
    start_time = Time.current

    EvalLogger.start_persistent_log(@test_case["name"]) if defined?(EvalLogger) && EvalLogger.respond_to?(:start_persistent_log) && EvalLogger.enabled?

    # Load fixture → Post
    fixture_name = @test_case["fixture_name"]
    log "Loading fixture: #{fixture_name}"
    post = XThreadFixtureLoader.load(fixture_name)
    user = post.author

    # Check cache for generated thread
    cache_key = generate_cache_key
    cached = EvalCache.read(SUITE_NAME, cache_key) { |d| d[:tweets].is_a?(Array) } if @cache_enabled

    if cached
      log "Cache HIT (key: #{cache_key})"
      tweets = cached[:tweets].map { |t| t.is_a?(Hash) ? t.transform_keys(&:to_s) : t }
    else
      mode = @test_case["mode"] || "design"
      log "Cache MISS — running XThreadDesignerService (mode: #{mode})"

      # Create XThread
      posting_mode = @test_case["posting_mode"] || "auto"
      x_thread = XThread.create!(
        post: post,
        created_by: user,
        tweets: [],
        posting_mode: posting_mode,
        max_tweet_chars: @test_case["max_tweet_chars"],
        target_tweet_count: @test_case["target_tweet_count"],
        generation_status: "generating"
      )

      # Run the designer service (real LLM call)
      service = XThreadDesignerService.new(x_thread)

      if mode == "assembly"
        atoms = @test_case["atoms"] || []
        raise "Assembly mode requires atoms in YAML case" if atoms.empty?
        log "Assembling from #{atoms.length} atoms"
        service.assemble!(atoms: atoms)
      else
        service.design!
      end

      x_thread.reload
      tweets = x_thread.tweets

      # Cache the result
      if @cache_enabled
        EvalCache.write(SUITE_NAME, cache_key, { tweets: tweets }, case_name: @test_case["name"])
        traced = FileTracer.trace(%w[XThreadDesignerService XThreadPromptBuilder])
        FileTracer.write_manifest(SUITE_NAME, traced)
        FileTracer.check_coverage(SUITE_NAME, PROMPT_SOURCE_FILES, traced)
      end
      log "Cached result (key: #{cache_key})"
    end

    # Log the generated thread
    log "\n--- Generated Thread (#{tweets.length} tweets) ---"
    tweets.each_with_index do |tweet, i|
      log "  [#{i + 1}] #{tweet["text"]}"
    end
    log "---\n"

    # Evaluate expectations
    failures = evaluate_expectations(tweets, post)

    duration = Time.current - start_time

    # Extract judge scores if quality_check was run
    judge_scores = nil
    quality_failure = failures.find { |f| f[:type] == :quality_check }
    if quality_failure
      judge_scores = quality_failure[:scores]
    end

    result = EvalResult.new(
      name: @test_case["name"],
      category: "x_threads",
      passed: failures.empty?,
      failures: failures,
      duration: duration,
      judge_scores: judge_scores
    )

    if defined?(EvalLogger) && EvalLogger.respond_to?(:close_persistent_log)
      EvalLogger.close_persistent_log(passed: result.passed, failures: result.failures)
    end

    result
  end

  private

  def evaluate_expectations(tweets, post)
    failures = []
    expectations = @test_case["expectations"] || []

    expectations.each do |expectation|
      failure = evaluate_expectation(expectation, tweets, post)
      failures << failure if failure
    end

    failures
  end

  def evaluate_expectation(expectation, tweets, post)
    case expectation["type"]
    when "has_tweets"
      evaluate_has_tweets(expectation, tweets)
    when "char_limits"
      evaluate_char_limits(tweets)
    when "link_in_last_tweet"
      evaluate_link_in_last_tweet(tweets, post)
    when "no_duplicate_content"
      evaluate_no_duplicate_content(tweets)
    when "no_quote_tweets"
      evaluate_no_quote_tweets(tweets)
    when "no_at_mentions"
      evaluate_no_at_mentions(tweets)
    when "quality_check"
      evaluate_quality_check(expectation, tweets, post)
    else
      { type: :unknown, error: "Unknown expectation type: #{expectation["type"]}" }
    end
  end

  def evaluate_has_tweets(expectation, tweets)
    min = expectation["min_count"] || 3
    max = expectation["max_count"] || 8
    count = tweets.length

    if count < min || count > max
      { type: :has_tweets, error: "Expected #{min}-#{max} tweets, got #{count}" }
    end
  end

  def evaluate_char_limits(tweets)
    require "twitter-text"

    over_limit = tweets.select do |tweet|
      text = tweet["text"].to_s
      next false if text.empty?
      result = Twitter::TwitterText::Validation.parse_tweet(text)
      result[:weighted_length] > 280
    end

    if over_limit.any?
      details = over_limit.map { |t|
        result = Twitter::TwitterText::Validation.parse_tweet(t["text"].to_s)
        "Tweet #{t["position"].to_i + 1}: #{result[:weighted_length]} chars"
      }.join(", ")
      { type: :char_limits, error: "Tweets over 280 chars: #{details}" }
    end
  end

  def evaluate_link_in_last_tweet(tweets, post)
    return { type: :link_in_last_tweet, error: "No tweets to check" } if tweets.empty?

    last_tweet = tweets.max_by { |t| t["position"] }
    slug = post.to_param

    # Check both text and card_url (Opus may put the link as a card instead of inline)
    text = last_tweet["text"].to_s
    card_url = last_tweet["card_url"].to_s
    combined = text + " " + card_url

    unless combined.include?("garryslist.org") || combined.include?(slug)
      { type: :link_in_last_tweet, error: "Last tweet missing article link. Text: #{text.truncate(100)}" }
    end
  end

  def evaluate_no_duplicate_content(tweets)
    failures = []

    # Check duplicate quote tweet URLs
    quote_urls = tweets.map { |t| t["quote_tweet_url"] }.compact
    if quote_urls.length != quote_urls.uniq.length
      dupes = quote_urls.tally.select { |_, c| c > 1 }.keys
      failures << { type: :no_duplicate_content, error: "Duplicate quote URLs: #{dupes.join(', ')}" }
    end

    # Check duplicate media IDs
    media_ids = tweets.flat_map { |t| t["media_content_media_ids"] || [] }
    if media_ids.length != media_ids.uniq.length
      dupes = media_ids.tally.select { |_, c| c > 1 }.keys
      failures << { type: :no_duplicate_content, error: "Duplicate media IDs: #{dupes.join(', ')}" }
    end

    failures.first # Return first failure or nil
  end

  def evaluate_no_quote_tweets(tweets)
    quote_urls = tweets.filter_map { |t| t["quote_tweet_url"] }
    return nil if quote_urls.empty?

    { type: :no_quote_tweets, error: "Auto mode thread has #{quote_urls.length} quote tweet(s): #{quote_urls.join(', ')}" }
  end

  def evaluate_no_at_mentions(tweets)
    mentions = []
    tweets.each_with_index do |t, i|
      text = t["text"].to_s
      # Match @username patterns (not email addresses)
      found = text.scan(/(?<!\w)@[A-Za-z0-9_]{1,15}(?!\S*@)/)
      mentions.concat(found.map { |m| "Tweet #{i + 1}: #{m}" }) if found.any?
    end
    return nil if mentions.empty?

    { type: :no_at_mentions, error: "Auto mode thread has @mentions: #{mentions.join(', ')}" }
  end

  def evaluate_quality_check(expectation, tweets, post)
    criteria = (expectation["criteria"] || {}).transform_keys(&:to_sym)

    judge = XThreadJudge.new
    result = judge.evaluate(
      tweets,
      { title: post.title, tldr: post.tldr },
      criteria
    )

    log "Judge scores: #{result[:scores]}"

    if result[:failures].any?
      details = result[:failures].map { |f|
        "#{f[:criterion]}: #{f[:score].round(2)} < #{f[:threshold]}"
      }.join(", ")

      {
        type: :quality_check,
        error: "Quality check failed: #{details}",
        scores: result[:scores],
        failures: result[:failures]
      }
    end
  end

  # ─── Cache ──────────────────────────────────────────────────

  def generate_cache_key
    input = {
      name: @test_case["name"],
      fixture: @test_case["fixture_name"],
      mode: @test_case["mode"] || "design",
      posting_mode: @test_case["posting_mode"] || "auto",
      prompt_sha: prompt_sha
    }
    Digest::SHA256.hexdigest(input.to_json)[0..15]
  end

  def prompt_sha
    @prompt_sha ||= EvalCache.files_sha(PROMPT_SOURCE_FILES)
  end

  # ─── Logging ────────────────────────────────────────────────

  def log(msg)
    puts "  #{msg}" if ENV["EVAL_VERBOSE"] == "1"
    if defined?(EvalLogger) && EvalLogger.respond_to?(:step)
      EvalLogger.step(msg)
    end
  end
end
