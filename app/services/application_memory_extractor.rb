# Extracts UserMemory records from membership application essays.
#
# Uses Haiku LLM to identify facts, preferences, and civic context from
# the four essay fields (grew_up, civic_anger_story, most_broken,
# influential_leader) plus structured civic data.
#
# Follows the same pattern as ProcessUserReplyJob#extract_memories:
#   1. Build prompt from essay text
#   2. Call Haiku for structured JSON extraction
#   3. Create UserMemory records with source_context tracking
#
# Idempotency: skips if memories already exist for this membership
# (keyed on source_context: "membership_application:{id}").
#
# Usage:
#   extractor = ApplicationMemoryExtractor.new(user)
#   memories = extractor.extract!  # => [UserMemory, ...]
#
class ApplicationMemoryExtractor
  include VerboseLogging
  include MemoryExtractionConcern

  SYSTEM_PROMPT = <<~SYSTEM.freeze
    Extract facts, preferences, opinions, and personal context from this membership application.
    Return a JSON array of memory objects, each with:
    - "content": the fact or preference (one clear sentence)
    - "category": one of issue, politician, group, personal, behavior, voting, civic, influence
    - "confidence": 40-90 (how confident this is a real fact/preference)
    - "channel_name": (optional) if related to a political issue or politician, the topic name

    Guidelines:
    - Extract SPECIFIC facts, not generic restatements of what was asked
    - From "grew_up": personal background, formative experiences, where they're from
    - From "civic_anger_story": what specific issue enraged them, what action they took
    - From "most_broken": concrete problems they see in their community
    - From "influential_leader": which politician/leader influenced them and why
    - From civic_issues/civic_engagement: concrete civic activities and issue interests
    - Prefer facts over vague sentiments
    - If they mention a specific politician by name, use category "politician"
    - If they mention a specific issue (housing, transit, safety), use category "issue"
    - If they describe civic actions (voting, donating, organizing), use category "civic" or "voting"
    - If they share personal background, use category "personal"
    - Maximum 8 memories per application (focus on the most distinctive ones)
    - If essays are minimal or empty, return an empty array []
  SYSTEM

  def initialize(user, verbose: false)
    @user = user
    @membership = user.membership
    self.verbose_logging = verbose
  end

  def extract!
    return [] unless @membership
    return [] unless has_essay_content?

    log "[ApplicationMemoryExtractor:#{@user.id}].extract! - starting"

    # Idempotency: skip if already extracted for this membership
    source_context = "membership_application:#{@membership.id}"
    if @user.memories.where(source_context: source_context).exists?
      log "[ApplicationMemoryExtractor:#{@user.id}].extract! - already extracted, skipping"
      return []
    end

    extracted = call_llm
    log "[ApplicationMemoryExtractor:#{@user.id}].extract! - LLM returned #{extracted.size} memories"

    memories = create_memories(extracted)
    log "[ApplicationMemoryExtractor:#{@user.id}].extract! - created #{memories.size} memories"
    memories
  end

  private

  def has_essay_content?
    [@membership.grew_up, @membership.civic_anger_story,
     @membership.most_broken, @membership.influential_leader].any?(&:present?)
  end

  def call_llm
    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU)
    response = adapter.chat(
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: build_user_message }]
    )

    text = response[:content] || ""
    log "[ApplicationMemoryExtractor:#{@user.id}].call_llm - response length: #{text.length}"
    parse_memory_json(text)
  end

  def build_user_message
    parts = []
    parts << "Membership application from #{@user.name || @user.email_address}:"
    parts << ""
    parts << "Location: #{@membership.location}" if @membership.location.present?

    if @membership.civic_issues.present?
      parts << "Civic Issues: #{@membership.civic_issues}"
    end
    if @membership.civic_issues_selected.present?
      parts << "Civic Issues Selected: #{Array(@membership.civic_issues_selected).join(', ')}"
    end
    if @membership.civic_engagement.present?
      parts << "Civic Engagement: #{@membership.civic_engagement}"
    end
    if @membership.civic_engagement_selected.present?
      parts << "Civic Engagement Selected: #{Array(@membership.civic_engagement_selected).join(', ')}"
    end

    parts << ""
    parts << "--- Where they grew up and how it shaped them ---"
    parts << (@membership.grew_up.presence || "(not provided)")
    parts << ""
    parts << "--- A moment that made them want to act ---"
    parts << (@membership.civic_anger_story.presence || "(not provided)")
    parts << ""
    parts << "--- What's most broken in their community ---"
    parts << (@membership.most_broken.presence || "(not provided)")
    parts << ""
    parts << "--- Politician/leader who influenced them ---"
    parts << (@membership.influential_leader.presence || "(not provided)")

    parts.join("\n")
  end

  def create_memories(extracted)
    source_context = "membership_application:#{@membership.id}"

    extracted.filter_map do |memory_data|
      content = memory_data["content"]
      next if content.blank?

      category = memory_data["category"]
      category = "personal" unless UserMemory::CATEGORIES.include?(category)

      channel = find_channel(memory_data["channel_name"], category, content)

      @user.memories.create!(
        memory_type: "fact",
        category: category,
        content: content,
        confidence: (memory_data["confidence"] || 60).to_i.clamp(0, 100),
        source_context: source_context,
        channel: channel
      )
    rescue ActiveRecord::RecordInvalid => e
      log "[ApplicationMemoryExtractor:#{@user.id}].create_memories - invalid: #{e.message}"
      nil
    end
  end

  # Channel linking follows SaveMemoryTool#find_channel_for_memory pattern:
  # 1. Try explicit channel_name from LLM
  # 2. For issue/politician categories, try to find channel from content
  # Membership applications are GL-only by product domain (Garry's List is the
  # 501(c)(4) civic engagement platform; Root Access has no application flow).
  # Pin channel resolution to the default newsroom so an RA-named topic can't
  # accidentally pick up a same-name GL channel — and vice versa if RA ever
  # adds applications.
  def find_channel(channel_name, category, content)
    if channel_name.present?
      channel = Channel.find_for_issue(channel_name, newsroom: Newsroom.default)
      return channel if channel
    end

    if %w[issue politician].include?(category)
      return Channel.find_for_issue(content, newsroom: Newsroom.default)
    end

    nil
  end
end
