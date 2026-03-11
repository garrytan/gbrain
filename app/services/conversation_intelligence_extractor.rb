# Extracts structured profile data from conversation thread into
# membership.extracted_profile_data JSONB.
#
# Does NOT write to essay columns (80-char validation conflict).
# Extracted data is displayed in admin UI with [extracted] label.
#
# Usage:
#   ConversationIntelligenceExtractor.new(user).extract!
#
class ConversationIntelligenceExtractor
  include LlmEmailWriter
  include GarryVoiceConcern

  EXTRACTABLE_FIELDS = %w[
    civic_issues occupation location grew_up civic_anger_story
    most_broken influential_leader why_join
  ].freeze

  def initialize(user)
    @user = user
    @membership = user.membership
    @screening = user.applicant_screening
  end

  def extract!
    return unless @membership

    conversation_id = @membership.outreach_conversation_id
    return unless conversation_id

    thread_text = build_thread_text(conversation_id)
    return if thread_text.blank?

    prompt = build_extraction_prompt(thread_text)
    result = call_email_llm(
      prompt,
      tool_name: "extract_profile_data",
      expected_fields: [:extracted_fields],
      channel: :outreach
    )

    if result["extracted_fields"].is_a?(Hash)
      # Only keep non-blank values
      extracted = result["extracted_fields"].select { |_k, v| v.present? }
      @membership.update!(extracted_profile_data: (@membership.extracted_profile_data || {}).merge(extracted))
      Rails.logger.info("[ConversationIntelligenceExtractor] User #{@user.id}: extracted #{extracted.keys.join(', ')}")
    end

    result
  rescue => e
    Rails.logger.error("[ConversationIntelligenceExtractor] User #{@user.id}: #{e.class} - #{e.message}")
    nil
  end

  private

  def build_thread_text(conversation_id)
    emails = UserEmail.where(conversation_id: conversation_id)
      .where(status: %w[generated approved sent])
      .order(:created_at)
    replies = UserReply.where(conversation_id: conversation_id).order(:created_at)

    messages = []
    (emails.map { |e| [e.created_at, "Garry: #{e.final_body || e.generated_body}"] } +
     replies.map { |r| [r.created_at, "#{@user.name || 'Applicant'}: #{r.extracted_body || r.raw_body}"] })
      .sort_by(&:first)
      .each { |_at, text| messages << text }

    messages.join("\n\n")
  end

  def build_extraction_prompt(thread_text)
    {
      system: extraction_system_prompt,
      user_message: "## Conversation Thread\n\n#{thread_text}",
      tool: extraction_tool
    }
  end

  def extraction_system_prompt
    <<~PROMPT
      You are extracting structured profile data from a conversation between Garry Tan
      and a Garry's List applicant. Read the full conversation and extract any information
      that maps to the following fields. Only extract what was actually stated — do not infer
      or hallucinate.

      Fields to extract:
      - civic_issues: What civic/political issues they care about
      - occupation: Their job, role, or professional background
      - location: Where they live
      - grew_up: Where they grew up or their origin story
      - civic_anger_story: A specific story about civic/political frustration
      - most_broken: What they think is most broken in their city/state
      - influential_leader: A political leader they admire or find influential
      - why_join: Why they want to join Garry's List

      Leave fields empty if the conversation doesn't contain that information.
      Use their exact words when possible. Keep each field concise (1-3 sentences).
    PROMPT
  end

  def extraction_tool
    field_properties = {}
    EXTRACTABLE_FIELDS.each do |field|
      field_properties[field] = {
        type: "string",
        description: "Extracted #{field.humanize.downcase} from conversation, or empty if not mentioned"
      }
    end

    {
      name: "extract_profile_data",
      description: "Extract structured profile data from the conversation.",
      input_schema: {
        type: "object",
        properties: {
          extracted_fields: {
            type: "object",
            description: "Extracted profile data fields",
            properties: field_properties
          }
        },
        required: ["extracted_fields"]
      }
    }
  end
end
