class AdminEditMemoryExtractor
  include MemoryExtractionConcern

  SYSTEM_PROMPT = <<~SYSTEM.freeze
    Extract facts, personal knowledge, and connections revealed by the admin
    who edited this email reply. Focus on: people they know personally, things
    they know about the member, their own opinions/positions, offers they made,
    things they know that the AI didn't.

    Return JSON array: [{"content": "one-sentence fact", "category": "personal|behavior|influence"}].
    Only include CLEAR facts, not generic statements. If nothing noteworthy, return [].
  SYSTEM

  def initialize(user_email)
    @email = user_email
    @admin = user_email.edited_by
  end

  def extract!
    return [] unless @admin && @email.diff.present?

    additions = extract_additions(@email.diff)
    return [] if additions.length < 20

    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU)
    result = adapter.chat(
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: "Admin additions to the email:\n#{additions}" }]
    )

    extracted = parse_memory_json(result[:content])
    create_memories_for(@admin, extracted,
      source_context: "admin_edit:#{@email.id}",
      default_confidence: 90)
  end

  private

  def extract_additions(diff_text)
    diff_text.lines
      .select { |l| l.start_with?("+") && !l.start_with?("+++") }
      .map { |l| l[1..].strip }
      .reject(&:blank?)
      .join("\n")
  end
end
