# frozen_string_literal: true

require "yaml"
require "json"
require "digest"
require_relative "judges/post_generation_judge"

# PostGenerationEvalRunner tests the PostGenerationService's output quality
# Uses real bundles or creates ephemeral ones, generates posts, and evaluates against expectations
class PostGenerationEvalRunner
  class EvalResult
    attr_reader :name, :category, :passed, :failures, :post, :judge_scores, :duration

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
      {
        name: name,
        category: category,
        passed: passed,
        failures: failures,
        post_title: post&.title,
        judge_scores: judge_scores,
        duration_ms: (duration * 1000).round
      }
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

  def initialize(test_case, cache_enabled: false)
    @test_case = test_case
    @cache_enabled = cache_enabled
    @cache_dir = Rails.root.join("test/evals/cache/post_generation")
  end

  def run
    start_time = Time.current

    # Load or create bundle
    bundle = load_or_create_bundle

    # Generate post (with caching if enabled) - this saves ephemeral bundles
    post, bundle = generate_post(bundle)

    # Get source context for judge evaluation (AFTER bundle is saved so queries work)
    source_context = build_source_context(bundle)

    # Evaluate all expectations
    failures = evaluate_expectations(post, source_context)

    duration = Time.current - start_time

    # Clean up ephemeral data
    post.destroy if post.persisted? && @test_case["cleanup_post"] != false
    if @was_ephemeral && bundle.persisted?
      # Collect content sources before destroying bundle (FK constraint)
      content_sources = bundle.content_bundle_items.map(&:content_source)
      bundle.destroy  # This cascades to content_bundle_items
      content_sources.each(&:destroy)
    end

    EvalResult.new(
      name: @test_case["name"],
      category: "post_generation",
      passed: failures.empty?,
      failures: failures,
      post: post,
      judge_scores: @judge_scores,
      duration: duration
    )
  end

  private

  def load_or_create_bundle
    if @test_case["bundle_id"]
      bundle = ContentBundle.find_by(id: @test_case["bundle_id"])
      raise BundleNotFound, "Bundle #{@test_case['bundle_id']} not found. Run against development database or create fixtures." unless bundle
      bundle
    else
      create_ephemeral_bundle
    end
  end

  class BundleNotFound < StandardError; end

  def create_ephemeral_bundle
    # Create bundle from test case content specification
    content_config = @test_case["content"] || {}
    tweets_config = content_config["tweets"] || []

    # Create a temporary bundle with ephemeral content sources
    conversation_id = SecureRandom.hex(10)
    root_source = nil

    bundle = ContentBundle.new(bundle_type: :single)

    tweets_config.each_with_index do |tweet_config, idx|
      tweet_id = SecureRandom.hex(10)
      source = ContentSource.new(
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
    builder.build
  end

  def ensure_garry_tan_exists
    User.find_or_create_by!(email_address: User::GARRY_TAN_EMAIL) do |u|
      u.name = "Garry Tan"
      u.password = SecureRandom.hex(16)
      u.verification_status = "verified"
      u.admin = true
    end
  end

  def generate_post(bundle)
    cache_key = generate_cache_key

    if @cache_enabled && cached = read_cache(cache_key)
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

    ensure_garry_tan_exists

    # Check if this is a revision instructions test
    if @test_case["revision_instructions"].present?
      post = generate_with_revision_instructions(bundle)
    else
      puts "    [RUNNER] Calling PostGenerationService (Phase 1 + 2)..."
      $stdout.flush
      post = PostGenerationService.new(bundle).generate!
      puts "    [RUNNER] Generation complete: \"#{post.title}\""
    end

    cache_data = extract_post_data(post)
    write_cache(cache_key, cache_data) if @cache_enabled

    # Don't clean up yet - we need the bundle for source_context
    [post, bundle]
  end

  # Generate a post, add revision instructions and/or associated bundles, then regenerate
  # This tests that revision instructions supersede original content
  # and that associated bundle content is included in prompts
  def generate_with_revision_instructions(bundle)
    # revision_instructions can be string (new format) or array (legacy) - normalize to string
    raw_instructions = @test_case["revision_instructions"]
    instructions = if raw_instructions.is_a?(Array)
      raw_instructions.join("\n")
    else
      raw_instructions.to_s
    end
    associated_bundle_ids = @test_case["associated_bundle_ids"] || []

    # First, generate the post normally
    puts "    [RUNNER] Step 1: Initial generation..."
    $stdout.flush
    post = PostGenerationService.new(bundle).generate!
    puts "    [RUNNER] Initial: \"#{post.title}\""

    # Store original content for comparison if needed
    @original_body = post.structured_content&.dig("body")

    # Add associated bundles if specified
    if associated_bundle_ids.any?
      puts "    [RUNNER] Step 2a: Linking #{associated_bundle_ids.length} associated bundles..."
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

    # Add revision instructions if specified
    if instructions.present?
      instruction_lines = instructions.strip.split("\n")
      puts "    [RUNNER] Step 2b: Adding revision instructions (#{instruction_lines.length} lines)..."
      post.update!(revision_instructions: instructions)
      instruction_lines.each_with_index do |instr, i|
        puts "      #{i + 1}. #{instr.truncate(60)}"
      end
    end

    # Regenerate with instructions and/or associated bundles
    puts "    [RUNNER] Step 3: Regenerating..."
    $stdout.flush
    PostRegenerationService.new(post).regenerate!
    post.reload
    puts "    [RUNNER] Regenerated: \"#{post.title}\""

    # Store the prompts for verification
    @research_prompt = post.research_context&.dig("research_prompt")
    @generation_prompt = post.generation_prompt

    post
  end

  def generate_cache_key
    input = {
      name: @test_case["name"],
      bundle_id: @test_case["bundle_id"],
      content: @test_case["content"],
      revision_instructions: @test_case["revision_instructions"],
      prompt_sha: prompt_sha
    }
    Digest::SHA256.hexdigest(input.to_json)[0..15]
  end

  def prompt_sha
    # Hash the service prompt to invalidate cache on changes
    prompt_source = File.read(Rails.root.join("app/services/post_generation_service.rb"))
    Digest::SHA256.hexdigest(prompt_source)[0..7]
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

  def extract_post_data(post)
    {
      title: post.title,
      subtitle: post.subtitle,
      structured_content: post.structured_content,
      featured_image_attached: post.featured_image.attached?,
      featured_image_index: post.structured_content&.dig("featured_image_index")
    }
  end

  def build_post_from_cache(cached)
    Post.new(
      title: cached[:title],
      subtitle: cached[:subtitle],
      structured_content: cached[:structured_content]&.deep_stringify_keys
    )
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
    unless post.featured_image.attached?
      return { type: :has_featured_image, error: "No featured image attached" }
    end

    # Get the selected index from structured_content
    selected_index = post.structured_content&.dig("featured_image_index")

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
    judge = PostGenerationJudge.new

    result = judge.evaluate(post, source_context, criteria)
    @judge_scores = result[:scores]

    return nil if result[:passed]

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
end
