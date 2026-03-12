# frozen_string_literal: true

require "yaml"
require "json"
require "digest"
require_relative "support/eval_logger"
require_relative "support/eval_cache"
require_relative "support/file_tracer"

# ConversationIntelligenceEvalRunner tests ConversationIntelligenceExtractor.extract!
# Needs DB fixtures (user + membership + emails + replies) to build conversation_thread.
class ConversationIntelligenceEvalRunner
  SUITE_NAME = "conversation_intelligence"

  PROMPT_SOURCE_FILES = [
    "app/services/conversation_intelligence_extractor.rb"
  ].freeze

  class EvalResult
    attr_reader :name, :passed, :failures, :extracted_fields, :duration

    def initialize(name:, passed:, failures: [], extracted_fields: {}, duration: 0)
      @name = name
      @passed = passed
      @failures = failures
      @extracted_fields = extracted_fields
      @duration = duration
    end

    def to_h
      {
        name: name,
        passed: passed,
        failures: failures,
        extracted_fields: extracted_fields.transform_values { |v|
          v.is_a?(Hash) ? v["value"] : v
        },
        duration_ms: (duration * 1000).round
      }
    end
  end

  class << self
    def load_all_cases(base_path = nil)
      base_path ||= Rails.root.join("test/evals/cases/conversation_intelligence")
      Dir.glob("#{base_path}/**/*.yml").reject { |f|
        f.include?("/_legacy/") || File.basename(f).start_with?("_")
      }.map { |file|
        yaml = YAML.safe_load(File.read(file), permitted_classes: [Symbol])
        yaml["file_path"] = file
        yaml
      }
    end
  end

  def initialize(test_case, user:, cache_enabled: false)
    @test_case = test_case
    @user = user
    @cache_enabled = cache_enabled
  end

  def run
    start_time = Time.current

    EvalLogger.start_persistent_log(@test_case["name"]) if EvalLogger.enabled?
    EvalLogger.step("Test case: #{@test_case['name']}")

    setup_conversation_fixtures
    extracted = get_result

    failures = evaluate_expectations(extracted)
    duration = Time.current - start_time

    result = EvalResult.new(
      name: @test_case["name"],
      passed: failures.empty?,
      failures: failures,
      extracted_fields: extracted,
      duration: duration
    )

    EvalLogger.step("Extracted: #{extracted.keys.join(', ')}")
    EvalLogger.close_persistent_log(passed: result.passed, failures: result.failures)

    result
  end

  private

  def setup_conversation_fixtures
    # Create conversation from YAML thread
    thread = @test_case["thread"] || []
    membership = @user.membership

    # Create outbound emails and inbound replies
    thread.each do |msg|
      if msg["type"] == "outbound"
        email = UserEmail.create!(
          user: @user,
          email_type: "outreach",
          outreach_step: msg["step"] || "step_1",
          status: "sent",
          generated_body: msg["body"]
        )
        # Set conversation_id on first outbound
        membership.update_columns(outreach_conversation_id: email.conversation_id) unless membership.outreach_conversation_id
      elsif msg["type"] == "inbound"
        last_email = @user.user_emails.outreach.order(created_at: :desc).first
        UserReply.create!(
          user: @user,
          user_email: last_email,
          raw_body: msg["body"],
          conversation_id: membership.outreach_conversation_id
        )
      end
    end
  end

  def get_result
    cache_key = generate_cache_key

    if @cache_enabled && (cached = EvalCache.read(SUITE_NAME, cache_key) { |d| d.is_a?(Hash) })
      EvalLogger.step("Cache hit: #{cache_key}")
      return cached
    end

    EvalLogger.llm_start("ConversationIntelligenceExtractor", phase: "extract!")

    extract_start = Time.current
    ConversationIntelligenceExtractor.new(@user).extract!
    extract_duration = Time.current - extract_start

    EvalLogger.llm_complete("ConversationIntelligenceExtractor", duration_s: extract_duration)

    @user.membership.reload
    extracted = @user.membership.extracted_profile_data || {}

    if @cache_enabled
      EvalCache.write(SUITE_NAME, cache_key, extracted, case_name: @test_case["name"])
      traced = FileTracer.trace(%w[ConversationIntelligenceExtractor])
      FileTracer.write_manifest(SUITE_NAME, traced)
      FileTracer.check_coverage(SUITE_NAME, PROMPT_SOURCE_FILES, traced)
    end

    extracted
  end

  def generate_cache_key
    input = {
      name: @test_case["name"],
      thread: @test_case["thread"],
      prompt_sha: prompt_sha
    }
    Digest::SHA256.hexdigest(input.to_json)[0..15]
  end

  def prompt_sha
    EvalCache.files_sha(PROMPT_SOURCE_FILES)
  end

  def evaluate_expectations(extracted)
    failures = []
    (@test_case["expectations"] || []).each do |exp|
      case exp["type"]
      when "has_field"
        field = exp["field"]
        val = extracted.dig(field, "value") || extracted[field]
        unless val.present?
          failures << { type: "has_field", error: "Field '#{field}' not extracted", field: field }
        end
      when "field_contains"
        field = exp["field"]
        val = (extracted.dig(field, "value") || extracted[field] || "").downcase
        keywords = exp["contains"] || []
        unless keywords.any? { |kw| val.include?(kw.downcase) }
          failures << { type: "field_contains", error: "Field '#{field}' does not contain any of #{keywords.inspect}", field: field, actual: val }
        end
      when "min_fields_filled"
        civic = ConversationIntelligenceExtractor::CIVIC_FIELDS
        filled = civic.count { |f| (extracted.dig(f, "value") || extracted[f]).present? }
        unless filled >= exp["value"]
          failures << { type: "min_fields_filled", error: "Expected >= #{exp['value']} civic fields filled, got #{filled}", expected: exp["value"], actual: filled }
        end
      when "max_fields_filled"
        civic = ConversationIntelligenceExtractor::CIVIC_FIELDS
        filled = civic.count { |f| (extracted.dig(f, "value") || extracted[f]).present? }
        unless filled <= exp["value"]
          failures << { type: "max_fields_filled", error: "Expected <= #{exp['value']} civic fields filled, got #{filled}", expected: exp["value"], actual: filled }
        end
      end
    end
    failures
  end
end
