# Validates LLM tool output completeness and orchestrates retry on truncation.
#
# Completes the LLM pipeline: TokenBudgetEnforcement (input) → LlmResponseParser (parse) → LlmOutputValidator (validate)
#
# Two methods:
#   validate_tool_output  — Pure validation. Checks all required fields are present (not nil).
#                           Does NOT check field quality (types, values) — that's the eval's job.
#   retry_for_missing_fields — Retry orchestration. Only retries on stop_reason == "max_tokens"
#                              (confirmed truncation). Delegates the actual LLM call to the includer
#                              via perform_truncation_retry (template method pattern).
#
# Usage:
#   class MyService
#     include LlmOutputValidator
#
#     def process
#       output = call_llm(...)
#       validation = validate_tool_output(output, required_fields: %w[title body])
#       unless validation[:valid]
#         output = retry_for_missing_fields(
#           output, validation[:missing_fields],
#           stop_reason: response[:stop_reason],
#           context: { id: record.id }
#         )
#       end
#     end
#
#     private
#
#     # REQUIRED: Template method — includers must implement this
#     def perform_truncation_retry(missing_fields, context)
#       # Make a targeted LLM call for just the missing fields
#       # Return Hash with recovered fields, or nil on failure
#     end
#   end
#
module LlmOutputValidator
  extend ActiveSupport::Concern

  # Validate that all required fields are present (not nil) in the tool output.
  #
  # @param output [Hash, nil] The parsed tool output
  # @param required_fields [Array<String, Symbol>] Fields that must be present
  # @return [Hash] { valid: Boolean, missing_fields: Array<Symbol> }
  def validate_tool_output(output, required_fields:)
    required = Array(required_fields).map(&:to_sym)
    return { valid: false, missing_fields: required } if output.nil?

    missing = required.select { |f| output[f].nil? }
    { valid: missing.empty?, missing_fields: missing }
  end

  # Orchestrate retry for missing fields after LLM truncation.
  #
  # Only retries when stop_reason == "max_tokens" (confirmed truncation).
  # When stop_reason is anything else, the LLM chose not to include the field —
  # that's a different problem (prompt compliance) and retry won't help.
  #
  # Uses selective merge: only copies missing fields from the retry result,
  # preserving all existing fields in the original output.
  #
  # @param output [Hash] The original (possibly incomplete) tool output
  # @param missing_fields [Array<Symbol>] Fields that were missing
  # @param stop_reason [String, nil] The LLM response stop_reason
  # @param context [Hash] Logging context (e.g., bundle_id, post_id)
  # @return [Hash] The output with recovered fields merged in (or unchanged if retry failed)
  def retry_for_missing_fields(output, missing_fields, stop_reason:, context: {})
    missing_names = missing_fields.map(&:to_sym)

    unless stop_reason == "max_tokens"
      # LLM omitted fields voluntarily — log + alert but don't retry
      log_output_validation_event(
        "LLM omitted required fields (not truncation — stop_reason: #{stop_reason})",
        missing_names, context
      )
      report_output_validation_failure(missing_names, context, truncation: false)
      return output || {}
    end

    log_output_validation_event(
      "Output truncated at max_tokens — retrying for missing fields",
      missing_names, context
    )

    retry_result = perform_truncation_retry(missing_names, context)

    unless retry_result.is_a?(Hash)
      log_output_validation_event("Truncation retry returned nil/non-Hash", missing_names, context)
      report_output_validation_failure(missing_names, context, truncation: true)
      return output || {}
    end

    # Selective merge — only fill in what was missing, preserve existing values
    missing_names.each do |field|
      output[field] = retry_result[field] if !retry_result[field].nil?
    end

    still_missing = missing_names.select { |f| output[f].nil? }
    if still_missing.any?
      log_output_validation_event("Still missing after retry", still_missing, context)
      report_output_validation_failure(still_missing, context, truncation: true)
    else
      Rails.logger.info "[LlmOutputValidator] Truncation retry recovered all missing fields: #{missing_names.join(', ')}"
    end

    output
  end

  private

  # Template method — includers MUST implement this.
  # Make a targeted LLM call asking for just the missing fields.
  #
  # @param missing_fields [Array<Symbol>] Fields to recover
  # @param context [Hash] Logging context
  # @return [Hash, nil] Recovered fields, or nil on failure
  def perform_truncation_retry(missing_fields, context)
    raise NotImplementedError, "#{self.class.name} must implement perform_truncation_retry"
  end

  def log_output_validation_event(message, fields, context)
    ctx = context.map { |k, v| "#{k}=#{v}" }.join(", ")
    Rails.logger.info "[LlmOutputValidator] #{message}. Fields: #{fields.join(', ')}. #{ctx}"
  end

  def report_output_validation_failure(missing_fields, context, truncation:)
    return unless defined?(Sentry)

    Sentry.capture_message(
      "LLM output incomplete: #{missing_fields.join(', ')} missing#{truncation ? ' after retry' : ''}",
      level: :warning,
      extra: context.merge(
        missing_fields: missing_fields,
        truncation: truncation,
        service: self.class.name
      )
    )
  end
end
