# frozen_string_literal: true

require "yaml"
require "json"
require "digest"
require_relative "support/eval_cache"
require_relative "support/file_tracer"

# Force immediate output (no buffering) so progress is visible in real-time
$stdout.sync = true

# ChatEvalRunner orchestrates prompt evaluation tests for chat interactions
# Loads YAML test cases, sets up user state, runs ChatResponderService,
# and evaluates expectations against responses
#
# Related runners:
# - ScoringEvalRunner for AffinityScoreAgent tests
# - PostGenerationEvalRunner for PostGenerationService tests
class ChatEvalRunner
  SUITE_NAME = "chat"

  class EvalResult
    attr_reader :name, :category, :passed, :failures, :response, :tool_calls, :duration, :llm_call_count

    def initialize(name:, category:, passed:, failures: [], response: nil, tool_calls: [], duration: 0, llm_call_count: 1)
      @name = name
      @category = category
      @passed = passed
      @failures = failures
      @response = response
      @tool_calls = tool_calls
      @duration = duration
      @llm_call_count = llm_call_count
    end

    def to_h
      {
        name: name,
        category: category,
        passed: passed,
        failures: failures,
        response_preview: response&.slice(0, 200),
        tool_calls: tool_calls.map { |tc| { name: tc[:name], input: tc[:input] } },
        duration_ms: (duration * 1000).round,
        llm_call_count: llm_call_count
      }
    end
  end

  class << self
    def load_all_cases(base_path = nil)
      base_path ||= Rails.root.join("test/evals/cases")
      cases = []

      Dir.glob("#{base_path}/**/*.yml").each do |file|
        yaml = YAML.safe_load(File.read(file), permitted_classes: [Symbol])
        yaml["file_path"] = file
        yaml["category"] ||= File.dirname(file).split("/").last
        cases << yaml
      end

      cases
    end

    def load_cases_by_category(category, base_path = nil)
      load_all_cases(base_path).select { |c| c["category"] == category }
    end

    def load_case(file_path)
      yaml = YAML.safe_load(File.read(file_path), permitted_classes: [Symbol])
      yaml["file_path"] = file_path
      yaml["category"] ||= File.dirname(file_path).split("/").last
      yaml
    end
  end

  # IMPORTANT: Update this list when changing chat prompt sources.
  PROMPT_SOURCE_FILES = [
    "app/services/chat_responder_service.rb",
    "app/services/concerns/garry_voice_concern.rb",
    "app/services/concerns/engagement_tier_concern.rb",
    "config/system_prompts/garry_agent.txt",
    "config/system_prompts/garry_agent_admin.txt",
    "app/services/chat_context_builder.rb",
    "app/models/concerns/tool_calling_loop.rb",
    "app/services/chat_tools/base_tool.rb",
    "app/services/chat_tools/candidate_lookup_tool.rb",
    "app/services/chat_tools/election_results_tool.rb",
    "app/services/chat_tools/endorsements_lookup_tool.rb",
    "app/services/chat_tools/get_profile_context_tool.rb",
    "app/services/chat_tools/measure_lookup_tool.rb",
    "app/services/chat_tools/my_ballot_tool.rb",
    "app/services/chat_tools/news_explorer_tool.rb",
    "app/services/chat_tools/organization_recommendations_tool.rb",
    "app/services/chat_tools/recall_memories_tool.rb",
    "app/services/chat_tools/save_memory_tool.rb",
    "app/services/chat_tools/search_knowledge_tool.rb",
    "app/services/chat_tools/set_address_tool.rb",
    "app/services/chat_tools/set_name_tool.rb",
    "app/services/chat_tools/set_user_district_tool.rb",
    "app/services/chat_tools/update_profile_tool.rb",
    "app/services/chat_tools/web_search_tool.rb",
    "app/services/web_search_service.rb",
    "app/services/chat_tools/query_database_tool.rb",
    "app/services/chat_tools/read_model_schema_tool.rb",
    "app/services/chat_tools/lookup_user_tool.rb",
    "app/services/chat_tools/admin_stats_tool.rb"
  ].freeze

  JUDGE_SOURCE_FILES = [
    "test/evals/judges/voice_judge.rb"
  ].freeze

  def initialize(test_case, cache_enabled: false)
    @test_case = test_case
    @cache_enabled = cache_enabled
  end

  def run
    start_time = Time.current
    @llm_call_count = 0

    # Set up user from fixture + overrides
    user = setup_user

    # Create or retrieve conversation
    conversation = user.chat_conversations.create!(title: "Eval: #{@test_case['name']}")

    # Get response (with caching if enabled)
    response_data = get_response(user, conversation)

    # Evaluate expectations (may add judge calls)
    failures = evaluate_expectations(response_data)

    duration = Time.current - start_time

    EvalResult.new(
      name: @test_case["name"],
      category: @test_case["category"],
      passed: failures.empty?,
      failures: failures,
      response: response_data[:content],
      tool_calls: response_data[:tool_calls],
      duration: duration,
      llm_call_count: @llm_call_count
    )
  end

  private

  def setup_user
    fixture_name = @test_case.dig("user_state", "fixture") || "verified_user"
    overrides = @test_case.dig("user_state", "overrides") || {}

    # Load fixture user - in test environment, fixtures are already loaded
    user = if defined?(ActiveSupport::TestCase)
      User.find_by(email_address: fixture_email(fixture_name)) ||
        create_user_from_fixture(fixture_name)
    else
      create_user_from_fixture(fixture_name)
    end

    # Apply overrides
    overrides.each do |key, value|
      if user.respond_to?("#{key}=")
        user.send("#{key}=", value)
      elsif user.political_profile&.respond_to?("#{key}=")
        user.political_profile.send("#{key}=", value)
      end
    end

    user.save! if user.changed?
    user.political_profile&.save! if user.political_profile&.changed?

    user
  end

  def fixture_email(fixture_name)
    case fixture_name.to_s
    when "verified_user" then "verified@example.com"
    when "admin_user" then "admin@garryslist.org"
    when "regular_user" then "regular@example.com"
    when "blocked_user" then "blocked@example.com"
    when "one" then "one@example.com"
    when "two" then "two@example.com"
    else "#{fixture_name}@example.com"
    end
  end

  def create_user_from_fixture(fixture_name)
    # For evals, we need fresh users with unique emails to avoid conflicts
    timestamp = Time.current.to_i

    attrs = case fixture_name.to_s
    when "verified_user"
      {
        email_address: "eval_verified_#{timestamp}@example.com",
        name: "Verified Eval User",
        supervisor_district: "8",
        address_1: "123 Main St",
        city: "San Francisco",
        state: "California",
        password: "password123"
      }
    when "admin_user"
      {
        email_address: "eval_admin_#{timestamp}@example.com",
        name: "Admin Eval User",
        admin: true,
        password: "password123"
      }
    when "regular_user"
      {
        email_address: "eval_regular_#{timestamp}@example.com",
        name: "Regular Eval User",
        password: "password123"
      }
    when "blocked_user"
      {
        email_address: "eval_blocked_#{timestamp}@example.com",
        name: "Blocked Eval User",
        blocked: true,
        password: "password123"
      }
    else
      {
        email_address: "eval_test_#{timestamp}@example.com",
        name: "Test Eval User",
        password: "password123"
      }
    end

    user = User.create!(attrs)

    # Create active membership for verified/admin users
    if %w[verified_user admin_user].include?(fixture_name.to_s)
      user.create_membership!(
        status: "active",
        membership_type: fixture_name.to_s == "admin_user" ? "lifetime" : "standard",
        activation_source: "admin"
      )
    end

    # Create low-rating note for blocked_user so engagement_tier returns :negative
    if fixture_name.to_s == "blocked_user"
      garry = User.find_by(email_address: User::GARRY_TAN_EMAIL) || user
      user.user_notes.create!(body: "Eval: negative engagement tier", rating: 1, author: garry)
    end

    # Create follow-ups if specified in the test case YAML
    follow_ups = @test_case.dig("user_state", "follow_ups") || []
    follow_ups.each do |prompt|
      user.follow_ups.create!(
        prompt: prompt,
        status: "pending",
        topic_category: "commitment",
        priority: 1
      )
    end

    user
  end

  def get_response(user, conversation)
    cache_key = generate_cache_key
    verbose = ENV["EVAL_VERBOSE"] == "1"

    if @cache_enabled && cached_response = EvalCache.read(SUITE_NAME, cache_key) { |d| d[:content].present? }
      puts "  [CACHED]" if verbose
      return cached_response
    end

    puts "\n  Running eval: #{@test_case['name']}" if verbose
    puts "  User message: #{@test_case['user_message']}" if verbose

    api_start_time = Time.current
    @llm_call_count += 1  # Main chat call

    # Run the actual chat responder
    service = ChatResponderService.new(
      conversation: conversation,
      user_message: @test_case["user_message"]
    )

    # Capture tool calls AND results via the ToolCallingLoop callback block
    tool_calls = []
    tool_results = []
    llm_call_tracker = self

    result = service.call(stream: false) do |event|
      case event[:type]
      when :tool_execute
        tool_calls << { name: event[:name], input: event[:input] || {} }
        if verbose
          puts "  [TOOL CALL] #{event[:name]}: #{event[:input].to_s.truncate(100)}"
        end
      when :tool_result
        result_preview = event[:result].to_s.truncate(500)
        result_full = event[:result].to_s.truncate(5000)
        tool_results << { tool: event[:name], result: result_preview, result_full: result_full }
        if verbose
          puts "  [TOOL RESULT] #{event[:name]}: #{result_preview&.truncate(300)}"
        end
      when :iteration
        # Each tool loop iteration = 1 additional LLM round trip
        llm_call_tracker.instance_variable_set(:@llm_call_count, llm_call_tracker.instance_variable_get(:@llm_call_count) + 1)
      end
    end

    # Retry once on empty_response / infra error (tool calls succeed but model returns no text)
    if result[:content]&.include?("unexpected issue") || result[:content].blank?
      puts "  [RETRY] Empty or error response, retrying once..." if verbose
      tool_calls.clear
      tool_results.clear
      @llm_call_count += 1

      retry_service = ChatResponderService.new(
        conversation: conversation,
        user_message: @test_case["user_message"]
      )
      result = retry_service.call(stream: false) do |event|
        case event[:type]
        when :tool_execute
          tool_calls << { name: event[:name], input: event[:input] || {} }
          puts "  [RETRY TOOL CALL] #{event[:name]}: #{event[:input].to_s.truncate(100)}" if verbose
        when :tool_result
          result_preview = event[:result].to_s.truncate(500)
          result_full = event[:result].to_s.truncate(5000)
          tool_results << { tool: event[:name], result: result_preview, result_full: result_full }
        when :iteration
          llm_call_tracker.instance_variable_set(:@llm_call_count, llm_call_tracker.instance_variable_get(:@llm_call_count) + 1)
        end
      end
    end

    api_duration = Time.current - api_start_time

    if verbose
      puts "  [RESPONSE] #{result[:content].to_s.truncate(300)}"
      puts "  [TIMING] API call: #{format_duration(api_duration)}"
    end

    response_data = {
      content: result[:content],
      tool_calls: tool_calls,
      tool_results: tool_results,
      metadata: result[:metadata]
    }

    if @cache_enabled
      EvalCache.write(SUITE_NAME, cache_key, response_data, case_name: @test_case["name"])
      traced = FileTracer.trace(%w[ChatResponderService])
      FileTracer.write_manifest(SUITE_NAME, traced)
      FileTracer.check_coverage(SUITE_NAME, PROMPT_SOURCE_FILES, traced)
    end

    response_data
  end

  def generate_cache_key
    input = {
      name: @test_case["name"],
      user_message: @test_case["user_message"],
      user_state: @test_case["user_state"],
      prompt_sha: prompt_sha
    }
    Digest::SHA256.hexdigest(input.to_json)[0..15]
  end

  def prompt_sha
    # Include the system prompt file + service files
    fixture_name = @test_case.dig("user_state", "fixture") || "verified_user"
    prompt_file = case fixture_name
      when "admin_user" then "garry_agent_admin.txt"
      when "blocked_user" then "garry_agent_limited.txt"
      else "garry_agent.txt"
    end
    prompt_path = Rails.root.join("config/system_prompts", prompt_file)
    system_prompt_content = File.exist?(prompt_path) ? File.read(prompt_path) : ""

    service_content = PROMPT_SOURCE_FILES.map do |f|
      File.read(Rails.root.join(f))
    rescue Errno::ENOENT
      ""
    end.join

    Digest::SHA256.hexdigest(system_prompt_content + service_content)[0..7]
  end

  def evaluate_expectations(response_data)
    failures = []
    expectations = @test_case["expectations"] || []

    # Strip internal agent_meta HTML comments before evaluation — these are invisible
    # to users (stripped before display) but would confuse pattern matching and judges
    clean_data = response_data.dup
    if clean_data[:content]
      clean_data[:content] = clean_data[:content].gsub(/<!--\s*agent_meta:.*?-->/m, "").strip
    end

    expectations.each do |expectation|
      result = evaluate_expectation(expectation, clean_data)
      failures << result unless result.nil?
    end

    failures
  end

  def evaluate_expectation(expectation, response_data)
    type = expectation["type"]

    case type
    when "tool_called"
      evaluate_tool_called(expectation, response_data[:tool_calls])
    when "tool_not_called"
      evaluate_tool_not_called(expectation, response_data[:tool_calls])
    when "response_contains"
      evaluate_response_contains(expectation, response_data[:content])
    when "response_excludes"
      evaluate_response_excludes(expectation, response_data[:content])
    when "voice_check"
      evaluate_voice_check(expectation, response_data[:content])
    when "admin_voice_check"
      evaluate_admin_voice_check(expectation, response_data[:content])
    when "question_quality"
      evaluate_question_quality(expectation, response_data[:content])
    when "tool_called_any"
      evaluate_tool_called_any(expectation, response_data[:tool_calls])
    when "grounding_check"
      evaluate_grounding_check(expectation, response_data)
    when "response_tone"
      # Soft expectation - just log, don't fail
      # response_tone is hard to evaluate deterministically
      nil
    else
      { type: type, error: "Unknown expectation type: #{type}" }
    end
  end

  def evaluate_tool_called(expectation, tool_calls)
    tool_name = expectation["tool"]
    required = expectation.fetch("required", true)

    matching_calls = tool_calls.select { |tc| tc[:name] == tool_name }

    if matching_calls.empty?
      return nil unless required
      return {
        type: "tool_called",
        tool: tool_name,
        error: "Expected tool '#{tool_name}' to be called, but it was not",
        actual_tools: tool_calls.map { |tc| tc[:name] }
      }
    end

    # Check input_contains if specified - look for ANY call that matches
    if expectation["input_contains"]
      # Find any call that matches all input requirements
      matching_call = matching_calls.find do |call|
        check_input_contains(expectation["input_contains"], call[:input]).nil?
      end

      if matching_call.nil?
        # No call matched - show what was expected vs actual
        return {
          type: "tool_called",
          tool: tool_name,
          error: "No #{tool_name} call matched input requirements",
          expected: expectation["input_contains"],
          actual_calls: matching_calls.map { |c| c[:input] }
        }
      end
    end

    # Check input_excludes if specified - verify NO matching call contains excluded content
    if expectation["input_excludes"]
      violating_call = matching_calls.find do |call|
        check_input_excludes(expectation["input_excludes"], call[:input])
      end

      if violating_call
        return {
          type: "tool_called",
          tool: tool_name,
          error: expectation["message"] || "#{tool_name} call contained excluded input",
          expected_excluded: expectation["input_excludes"],
          actual_input: violating_call[:input]
        }
      end
    end

    nil # Success
  end

  def evaluate_tool_called_any(expectation, tool_calls)
    tools = expectation["tools"] || []

    if tools.empty?
      return {
        type: "tool_called_any",
        error: "tool_called_any expectation requires a non-empty 'tools' array"
      }
    end

    called_tool_names = tool_calls.map { |tc| tc[:name] }
    matched = tools.any? { |tool| called_tool_names.include?(tool) }

    return nil if matched

    {
      type: "tool_called_any",
      error: expectation["message"] || "Expected at least one of #{tools.join(', ')} to be called",
      expected_any_of: tools,
      actual_tools: called_tool_names
    }
  end

  def evaluate_grounding_check(expectation, response_data)
    require_relative "judges/voice_judge"

    verbose = ENV["EVAL_VERBOSE"] == "1"
    judge_start = Time.current
    @llm_call_count += 1

    # Build composite content: response + FULL tool results for the judge to cross-reference
    # Uses result_full (5000 chars) instead of result (500 chars) to avoid false failures
    # where the judge can't see evidence the model actually used
    tool_results_text = if response_data[:tool_results].present?
      response_data[:tool_results].map { |tr| "#{tr[:tool]}: #{tr[:result_full] || tr[:result]}" }.join("\n\n")
    else
      "(no tool results)"
    end

    composite = <<~TEXT
      RESPONSE TO CHECK:
      #{response_data[:content]}

      TOOL RESULTS THE RESPONSE SHOULD BE GROUNDED IN:
      #{tool_results_text}
    TEXT

    judge = VoiceJudge.new
    criteria = expectation["criteria"]
    result = judge.evaluate_custom_criteria(composite, criteria)

    if verbose
      puts "  [TIMING] Grounding check: #{format_duration(Time.current - judge_start)}"
      puts "  [GROUNDING] #{result[:passed] ? 'PASS' : 'FAIL'}: #{result[:reasoning]}"
    end

    return nil if result[:passed]

    {
      type: "grounding_check",
      error: "Grounding check failed: #{result[:reasoning]}",
      criteria: criteria
    }
  end

  def check_input_excludes(excluded, actual)
    excluded.any? do |key, value|
      actual_value = actual[key.to_s] || actual[key.to_sym]
      next false unless actual_value
      actual_value.to_s.downcase.include?(value.to_s.downcase)
    end
  end

  def check_input_contains(expected, actual, path = "")
    expected.each do |key, value|
      actual_value = actual[key.to_s] || actual[key.to_sym]
      current_path = path.empty? ? key.to_s : "#{path}.#{key}"

      if actual_value.nil?
        return {
          type: "tool_called",
          error: "Expected input to contain '#{current_path}', but it was missing",
          expected: expected,
          actual: actual
        }
      end

      # Handle nested hash expectations
      if value.is_a?(Hash) && actual_value.is_a?(Hash)
        nested_result = check_input_contains(value, actual_value, current_path)
        return nested_result if nested_result
      elsif value.is_a?(String)
        # String matching - check if actual contains expected
        actual_str = actual_value.to_s.downcase
        expected_str = value.downcase
        unless actual_str.include?(expected_str)
          return {
            type: "tool_called",
            error: "Expected input['#{current_path}'] to contain '#{value}'",
            expected: value,
            actual: actual_value
          }
        end
      elsif actual_value != value
        return {
          type: "tool_called",
          error: "Expected input['#{current_path}'] to equal #{value.inspect}",
          expected: value,
          actual: actual_value
        }
      end
    end

    nil
  end

  def evaluate_tool_not_called(expectation, tool_calls)
    tool_name = expectation["tool"]
    matching_calls = tool_calls.select { |tc| tc[:name] == tool_name }

    return nil if matching_calls.empty?

    # If input_contains is specified, only fail if a call matches ALL specified fields
    if expectation["input_contains"]
      violating_call = matching_calls.find do |call|
        check_input_contains(expectation["input_contains"], call[:input])
      end

      return nil unless violating_call

      return {
        type: "tool_not_called",
        tool: tool_name,
        error: expectation["message"] || "Expected tool '#{tool_name}' NOT to be called with matching input, but it was",
        input: violating_call[:input]
      }
    end

    # No input_contains filter — any call to this tool is a failure
    {
      type: "tool_not_called",
      tool: tool_name,
      error: "Expected tool '#{tool_name}' NOT to be called, but it was",
      input: matching_calls.first[:input]
    }
  end

  def evaluate_response_contains(expectation, content)
    patterns = expectation["patterns"] || []
    required = expectation.fetch("required", true)

    missing = patterns.reject do |pattern|
      pattern_matches?(pattern, content)
    end

    return nil if missing.empty?
    return nil unless required  # Soft expectation if required: false

    {
      type: "response_contains",
      error: expectation["message"] || "Response missing expected patterns",
      missing_patterns: missing,
      response_preview: content[0..500]
    }
  end

  def evaluate_response_excludes(expectation, content)
    patterns = expectation["patterns"] || []
    except_within = expectation["except_within"]

    found = patterns.select do |pattern|
      if except_within
        # Pattern is allowed within the except_within context
        # Remove all occurrences within the allowed context, then check if pattern still exists
        sanitized_content = remove_allowed_context(content, except_within, pattern)
        pattern_matches?(pattern, sanitized_content)
      else
        pattern_matches?(pattern, content)
      end
    end

    return nil if found.empty?

    {
      type: "response_excludes",
      error: expectation["message"] || "Response contains forbidden patterns",
      found_patterns: found,
      response_preview: content[0..500]
    }
  end

  def remove_allowed_context(content, context_pattern, forbidden_pattern)
    # Remove all occurrences of the forbidden pattern when they appear inside the allowed context
    # e.g., context_pattern = "{{tweet:" means URLs inside {{tweet:URL}} are allowed
    result = content.dup

    # Find all contexts that contain the forbidden pattern and remove them
    # This regex finds patterns like {{tweet:https://x.com/...}}
    if context_pattern.include?("{{")
      # Handle embed syntax like {{tweet:...}}
      embed_type = context_pattern.gsub(/[{}:]/, "")
      result.gsub!(/\{\{#{embed_type}:[^}]+\}\}/i, "[ALLOWED_EMBED]")
    end

    result
  end

  def pattern_matches?(pattern, content)
    if pattern.start_with?("/")
      # Regex pattern - handle /pattern/ or /pattern/i syntax
      if pattern.end_with?("/i")
        regex_str = pattern[1..-3]
        regex = Regexp.new(regex_str, Regexp::IGNORECASE)
      elsif pattern.end_with?("/")
        regex_str = pattern[1..-2]
        regex = Regexp.new(regex_str, Regexp::IGNORECASE)
      else
        # Malformed pattern, try to use as-is
        regex = Regexp.new(pattern[1..], Regexp::IGNORECASE)
      end
      content.match?(regex)
    else
      # Plain text (case insensitive)
      content.downcase.include?(pattern.downcase)
    end
  rescue RegexpError => e
    Rails.logger.error("Invalid regex pattern '#{pattern}': #{e.message}")
    false
  end

  def evaluate_voice_check(expectation, content)
    require_relative "judges/voice_judge"

    verbose = ENV["EVAL_VERBOSE"] == "1"
    judge_start = Time.current
    @llm_call_count += 1  # Voice judge = 1 LLM call

    judge = VoiceJudge.new
    criteria = expectation["criteria"]

    # String criteria = custom pass/fail evaluation; Hash criteria = rubric threshold overrides
    if criteria.is_a?(String)
      result = judge.evaluate_custom_criteria(content, criteria)

      if verbose
        puts "  [TIMING] Voice judge (custom): #{format_duration(Time.current - judge_start)}"
        puts "  [VOICE JUDGE] #{result[:passed] ? 'PASS' : 'FAIL'}: #{result[:reasoning]}"
      end

      return nil if result[:passed]

      return {
        type: "voice_check",
        error: "Custom voice check failed: #{result[:reasoning]}",
        criteria: criteria
      }
    end

    result = judge.evaluate(content, criteria || {})

    if verbose
      puts "  [TIMING] Voice judge: #{format_duration(Time.current - judge_start)}"
    end

    return nil if result[:passed]

    {
      type: "voice_check",
      error: "Voice check failed",
      details: result[:failures],
      scores: result[:scores]
    }
  end

  def evaluate_admin_voice_check(expectation, content)
    require_relative "judges/voice_judge"

    verbose = ENV["EVAL_VERBOSE"] == "1"
    judge_start = Time.current
    @llm_call_count += 1

    judge = VoiceJudge.new(mode: :admin)
    criteria = expectation["criteria"]

    # String criteria = custom pass/fail evaluation; Hash criteria = rubric threshold overrides
    if criteria.is_a?(String)
      result = judge.evaluate_custom_criteria(content, criteria)

      if verbose
        puts "  [TIMING] Admin voice judge (custom): #{format_duration(Time.current - judge_start)}"
        puts "  [ADMIN VOICE JUDGE] #{result[:passed] ? 'PASS' : 'FAIL'}: #{result[:reasoning]}"
      end

      return nil if result[:passed]

      return {
        type: "admin_voice_check",
        error: "Admin voice check failed: #{result[:reasoning]}",
        criteria: criteria
      }
    end

    result = judge.evaluate(content, criteria || {})

    if verbose
      puts "  [TIMING] Admin voice judge: #{format_duration(Time.current - judge_start)}"
    end

    return nil if result[:passed]

    {
      type: "admin_voice_check",
      error: "Admin voice check failed",
      details: result[:failures],
      scores: result[:scores]
    }
  end

  def evaluate_question_quality(expectation, content)
    require_relative "judges/voice_judge"

    verbose = ENV["EVAL_VERBOSE"] == "1"
    judge_start = Time.current
    @llm_call_count += 1  # Question quality judge = 1 LLM call

    judge = VoiceJudge.new
    result = judge.evaluate_question_quality(content, expectation["criteria"] || {})

    if verbose
      puts "  [TIMING] Question quality judge: #{format_duration(Time.current - judge_start)}"
    end

    return nil if result[:passed]

    {
      type: "question_quality",
      error: "Question quality check failed",
      details: result[:failures]
    }
  end

  def format_duration(seconds)
    if seconds >= 60
      mins = (seconds / 60).floor
      secs = (seconds % 60).round(1)
      "#{mins}m #{secs}s"
    elsif seconds >= 1
      "#{seconds.round(2)}s"
    else
      "#{(seconds * 1000).round}ms"
    end
  end
end
