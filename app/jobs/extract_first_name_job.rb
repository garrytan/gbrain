class ExtractFirstNameJob < ApplicationJob
  self.priority = Priority::User::Waiting

  def perform(user_id)
    user = User.find_by(id: user_id)
    return unless user&.name.present?

    first_name = extract_via_haiku(user.name)
    user.update_column(:first_name_extracted, first_name) if first_name.present?
  rescue => e
    # Fallback: simple split. Don't let LLM failures block user creation.
    Rails.logger.warn "[ExtractFirstNameJob] Haiku failed for user #{user_id}: #{e.message}"
    fallback = user&.name.to_s.split.first
    user&.update_column(:first_name_extracted, fallback) if fallback.present?
  end

  private

  def extract_via_haiku(full_name)
    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU)
    response = adapter.chat(
      messages: [{ role: "user", content: "Given the full name '#{full_name}', what is the person's first name (the name you'd use to greet them casually)? Return ONLY the first name, nothing else." }],
      system: "You extract first names from full names. Return only the first name — the name you'd use to greet someone casually. Examples: 'Dr. Jane Smith' → 'Jane', 'J. Robert Oppenheimer' → 'Robert', 'Kim Jong Un' → 'Jong Un'. Return ONLY the name, no explanation.",
      max_tokens: 50
    )

    text = response.dig("content", 0, "text").to_s.strip
    # Sanity check: should be short, no sentences
    text.length <= 30 ? text : full_name.split.first
  end
end
