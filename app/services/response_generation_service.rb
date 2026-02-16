# Generates an AI draft response to a user's reply.
# Creates a UserEmail with email_type "response".
#
# Usage:
#   ResponseGenerationService.new(reply).generate!
#
class ResponseGenerationService
  include LlmEmailWriter
  include GarryVoiceConcern

  def initialize(reply)
    @reply = reply
    @user = reply.user
    @screening = @user.applicant_screening
  end

  def generate!
    original_email = @reply.user_email
    thread = original_email.conversation_thread
    articles = find_relevant_articles

    prompt = ResponsePromptBuilder.new(
      reply: @reply,
      conversation_thread: thread,
      user: @user,
      screening: @screening,
      articles: articles
    ).build

    result = call_email_llm(
      prompt,
      tool_name: "write_reply",
      expected_fields: [:body, :reasoning],
      channel: :response
    )

    if result[:error] || result["error"]
      Rails.logger.warn "[ResponseGenerationService] LLM error for reply #{@reply.id}: #{result[:error] || result['error']}"
      return nil
    end

    response_email = UserEmail.create!(
      user: @user,
      email_type: "response",
      status: "generated",
      in_response_to_reply: @reply,
      conversation_id: @reply.conversation_id || @reply.user_email&.conversation_id || @reply.user_email_id,
      generated_body: result["body"],
      generated_at: Time.current,
      llm_model: result["llm_model"],
      input_tokens: result["input_tokens"],
      output_tokens: result["output_tokens"],
      llm_duration_ms: result["llm_duration_ms"]
    )

    @reply.update!(inbox_status: "needs_review")
    response_email
  end

  private

  def find_relevant_articles
    query = @reply.extracted_body || @reply.raw_body
    return [] if query.blank?

    blog_scope = ContentSource.where(source_type: "blog_post")
    results = ContentChunk.search(query.truncate(200), limit: 5, weight_by_affinity: false, source_scope: blog_scope)
    results.filter_map { |chunk| chunk.content_source&.post }
      .select(&:published?)
      .uniq
      .first(2)
  rescue => e
    Rails.logger.warn "[ResponseGenerationService] RAG search failed: #{e.message}"
    []
  end
end
