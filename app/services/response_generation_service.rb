# Generates an AI draft response to a user's reply.
# Creates a UserEmail with email_type "response".
#
# Uses ToolCallingLoop to give the LLM access to all chat tools
# (search knowledge, recall memories, lookup candidates, etc.)
# before writing the reply via write_reply tool.
#
# Falls back to forced single-shot LlmEmailWriter if the tool loop
# finishes without calling write_reply.
#
#   RESPONSE GENERATION FLOW
#
#   ┌──────────────────────────────────────┐
#   │ Duplicate guard:                     │
#   │ reply.response_email exists?         │
#   │ YES → return existing, skip LLM     │
#   └──────────────┬───────────────────────┘
#                  │ NO
#   ┌──────────────▼───────────────────────┐
#   │ Build system prompt + messages       │
#   │ (conversation thread, user context,  │
#   │  PRE-LOADED MEMBER MEMORIES)         │
#   └──────────────┬───────────────────────┘
#                  │
#   ┌──────────────▼───────────────────────┐
#   │ run_tool_loop                        │
#   │  LLM researches → calls tools       │
#   │  (search_knowledge, recall_memories) │
#   │  ... then calls write_reply          │
#   └──────────────┬───────────────────────┘
#                  │
#          ┌───────▼───────┐
#          │ write_reply   │ YES → extract body from tool input
#          │ was called?   │
#          └───────┬───────┘
#                  │ NO
#          ┌───────▼───────┐
#          │ FALLBACK:     │
#          │ call_email_llm│ → forced single-shot write_reply
#          └───────┬───────┘
#                  │
#   ┌──────────────▼───────────────────────┐
#   │ Create UserEmail (status: generated) │
#   └──────────────┬───────────────────────┘
#                  │
#   ┌──────────────▼───────────────────────┐
#   │ SaveAskedQuestionsJob.perform_later  │
#   │ (extract questions → UserMemory)     │
#   └──────────────────────────────────────┘
#
# Usage:
#   ResponseGenerationService.new(reply).generate!
#
class ResponseGenerationService
  include ToolCallingLoop
  include LlmEmailWriter
  include GarryVoiceConcern

  # All chat tools + write_reply for submitting the response
  RESPONSE_TOOLS = [
    ChatTools::SearchKnowledgeTool,
    ChatTools::RecallMemoriesTool,
    ChatTools::SaveMemoryTool,
    ChatTools::UpdateProfileTool,
    ChatTools::GetProfileContextTool,
    ChatTools::CandidateLookupTool,
    ChatTools::MeasureLookupTool,
    ChatTools::EndorsementsLookupTool,
    ChatTools::MyBallotTool,
    ChatTools::NewsExplorerTool,
    (ChatTools::WebSearchTool if WebSearchService.available?),
    ChatTools::ElectionResultsTool,
    ChatTools::OrganizationRecommendationsTool,
    ChatTools::SetUserDistrictTool,
    ChatTools::SetAddressTool,
    ChatTools::SetNameTool,
    ChatTools::WriteReplyTool
  ].compact.freeze

  # Tools excluded for negative engagement tier (honeypot — absorb info, give nothing back)
  LIMITED_EXCLUDED_TOOLS = [
    ChatTools::SearchKnowledgeTool,
    ChatTools::RecallMemoriesTool,
    ChatTools::GetProfileContextTool,
    ChatTools::CandidateLookupTool,
    ChatTools::MeasureLookupTool,
    ChatTools::EndorsementsLookupTool,
    ChatTools::MyBallotTool,
    ChatTools::NewsExplorerTool,
    ChatTools::WebSearchTool,
    ChatTools::ElectionResultsTool,
    ChatTools::OrganizationRecommendationsTool
  ].freeze

  MAX_TOOL_ITERATIONS = 8

  def initialize(reply)
    @reply = reply
    @user = reply.user
    @screening = @user&.applicant_screening
  end

  def generate!(instructions: nil)
    # Guard: return existing draft if one already exists (prevents duplicate generation)
    existing = @reply.response_email
    if existing.present?
      Rails.logger.info "[ResponseGenerationService] Draft already exists for reply #{@reply.id} (email #{existing.id}), skipping"
      return existing
    end

    original_email = @reply.user_email
    thread = if original_email
      original_email.conversation_thread
    else
      # Cold inbound: build thread from conversation_id
      conv_id = @reply.conversation_id
      (UserEmail.where(conversation_id: conv_id).order(:created_at).to_a +
       UserReply.where(conversation_id: conv_id).includes(:email_attachments).order(:created_at).to_a)
        .sort_by(&:created_at)
    end

    prompt = ResponsePromptBuilder.new(
      reply: @reply,
      conversation_thread: thread,
      user: @user,
      screening: @screening,
      instructions: instructions
    ).build

    messages = [{ role: "user", content: prompt[:user_message] }]
    @system_prompt = prompt[:system]
    @fallback_prompt = prompt

    # Run tool-calling loop — LLM researches then calls write_reply
    response = run_tool_loop(messages)
    tool_log = response[:tool_call_log] || []

    # Extract write_reply from tool call log
    write_reply_call = tool_log.find { |t| t[:name] == "write_reply" }
    body = write_reply_call&.dig(:input, :body) || write_reply_call&.dig(:input, "body")
    suggested_cc = write_reply_call&.dig(:input, :suggested_cc) || write_reply_call&.dig(:input, "suggested_cc")

    # Fallback: if loop finished without write_reply, use forced single-shot
    if body.blank?
      Rails.logger.info "[ResponseGenerationService] Tool loop did not produce write_reply, falling back to single-shot"
      fallback_result = call_email_llm(
        @fallback_prompt,
        tool_name: "write_reply",
        expected_fields: [:body, :reasoning],
        channel: :response
      )

      if fallback_result[:error] || fallback_result["error"]
        Rails.logger.warn "[ResponseGenerationService] LLM error for reply #{@reply.id}: #{fallback_result[:error] || fallback_result['error']}"
        return nil
      end

      body = fallback_result["body"]
      suggested_cc = fallback_result["suggested_cc"] if suggested_cc.blank?
      model = fallback_result["llm_model"]
      input_tokens = fallback_result["input_tokens"]
      output_tokens = fallback_result["output_tokens"]
      duration_ms = fallback_result["llm_duration_ms"]
    else
      model = nil  # Tool loop doesn't track per-call model info
      input_tokens = nil
      output_tokens = nil
      duration_ms = nil
    end

    # Determine conversation_id: use the existing email thread if available,
    # otherwise let the after_create callback self-assign
    conv_id = @reply.user_email&.conversation_id || @reply.user_email_id

    response_email = UserEmail.create!(
      user: @user,
      email_type: "response",
      status: "generated",
      in_response_to_reply: @reply,
      conversation_id: conv_id,
      generated_body: body,
      generated_at: Time.current,
      llm_model: model,
      input_tokens: input_tokens,
      output_tokens: output_tokens,
      llm_duration_ms: duration_ms,
      final_cc: suggested_cc&.compact&.uniq || []
    )

    # Group reply and response in the same conversation
    @reply.update!(conversation_id: response_email.conversation_id, inbox_status: "needs_review")

    # Async: extract questions asked in the generated response
    SaveAskedQuestionsJob.perform_later(response_email.id)

    response_email
  rescue ActiveRecord::RecordNotUnique => e
    Rails.logger.info "[ResponseGenerationService] Duplicate draft prevented by DB constraint for reply #{@reply.id}"
    @reply.reload
    @reply.response_email
  rescue StandardError => e
    Rails.logger.warn "[ResponseGenerationService] Error generating response for reply #{@reply.id}: #{e.class}: #{e.message}"
    @reply&.update_column(:inbox_status, "needs_review")
    nil
  end

  private

  # ─── ToolCallingLoop interface ───

  def tool_classes
    if @user&.engagement_tier == :negative
      RESPONSE_TOOLS.reject { |t| LIMITED_EXCLUDED_TOOLS.include?(t) }
    else
      RESPONSE_TOOLS
    end
  end

  def loop_system_prompt
    @system_prompt
  end

  def loop_llm_client
    @llm_client ||= LlmClient.new(adapter: AnthropicAdapter.for_channel(:response))
  end

  def loop_user
    @user
  end

  def loop_max_iterations
    MAX_TOOL_ITERATIONS
  end
end
