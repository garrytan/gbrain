class SaveAskedQuestionsService
  include MemoryExtractionConcern

  SYSTEM_PROMPT = <<~SYSTEM.freeze
    Extract questions asked in this email reply. Return a JSON array of short
    topic descriptions. Example: ["what neighborhood they live in", "what issue
    got them fired up"]. If no questions were asked, return [].
  SYSTEM

  def initialize(user_email)
    @email = user_email
    @user = user_email.user
  end

  def extract!
    return [] unless @user && @email.generated_body.present?
    body = @email.body

    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU)
    result = adapter.chat(
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: body }]
    )

    topics = parse_memory_json(result[:content])
    topics.filter_map do |topic|
      next unless topic.is_a?(String) && topic.present?
      @user.memories.create!(
        memory_type: "fact",
        category: "behavior",
        content: "Asked about #{topic}",
        source_context: "email_response:#{@email.id}",
        confidence: 80
      )
    rescue ActiveRecord::RecordInvalid
      nil
    end
  end
end
