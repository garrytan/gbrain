class ChatConversation < ApplicationRecord
  # == Data Documentation ==
  # Chat thread. Mode: member (user-facing) or admin (internal). Tracks message count.
  #
  # == Key Columns ==
  # message_count: integer (nullable).
  # title: string (nullable).
  # user_deleted_at: datetime (nullable).
  # user_id: integer.
  # context_type: string (nullable).
  # context_id: integer (nullable).
  # working_draft: jsonb (nullable).
  # metadata: jsonb (nullable).

  belongs_to :user
  belongs_to :context, polymorphic: true, optional: true
  has_many :chat_messages, dependent: :destroy
  has_many :follow_ups, dependent: :destroy

  scope :recent, -> { order(updated_at: :desc) }
  scope :visible, -> { where(user_deleted_at: nil) }
  scope :user_deleted, -> { where.not(user_deleted_at: nil) }

  # Writer Chat: conversation scoped to a specific post
  def post_context? = context_type == "Post"

  def post_context
    context if post_context?
  end

  # Read the edit plan from working_draft, handling both namespaced and legacy formats.
  # New format: working_draft["edit_plan"] (coexists with fact_check_review, settings, etc.)
  # Legacy format: working_draft IS the edit plan (top-level strategy/edits keys)
  def edit_plan
    namespaced = working_draft&.dig("edit_plan")
    return namespaced if namespaced.present?

    # Legacy fallback: only if working_draft looks like an edit plan (has strategy or edits keys)
    if working_draft.is_a?(Hash) && (working_draft.key?("strategy") || working_draft.key?("edits"))
      working_draft
    end
  end

  # Returns image workshop data enriched with media URLs for the frontend ImageWorkshopGrid.
  # Transforms flat working_draft data (concepts, media_ids, statuses) into the structured
  # format the React component expects (ai_images with urls, bundle_photos).
  def image_workshop
    raw = working_draft&.dig("image_workshop")
    return nil unless raw.present?

    # Only build enriched ai_images structure when images successfully generated
    # Do NOT build for "images_failed" or "concepts_ready" statuses
    if raw["status"] == "images_ready" && raw["media_ids"]&.compact&.any?
      media_ids = raw["media_ids"].compact
      media_map = ContentMedia.where(id: media_ids).index_by(&:id) if media_ids.any?
      media_map ||= {}

      ai_images = (raw["concepts"] || []).each_with_index.map do |concept, i|
        media_id = raw["media_ids"][i]
        media = media_id ? media_map[media_id] : nil
        {
          index: i + 1,
          media_id: media_id,
          concept: concept,
          url: media&.public_url,
          status: raw["statuses"]&.at(i) || (media ? "ready" : "error")
        }
      end

      # Bundle photos from the post's content bundle (via content_bundle_items join table)
      bundle_photos = []
      if post_context? && context&.content_bundle_id
        bundle_source_ids = ContentBundleItem
          .where(content_bundle_id: context.content_bundle_id)
          .pluck(:content_source_id)
        if bundle_source_ids.any?
          bundle_photos = ContentMedia
            .joins(:content_source)
            .where(content_source_id: bundle_source_ids, media_type: :photo)
            .where.not(id: media_ids)
            .where.not(content_sources: { source_type: :ai_generated_image })
            .where(processing_status: :complete)
            .limit(8)
            .includes(:content_source, file_attachment: :blob)
            .filter_map { |m|
              url = m.public_url
              next unless url.present?
              { media_id: m.id, url: url, source: m.content_source&.title }
            }
        end
      end

      {
        ai_images: ai_images,
        bundle_photos: bundle_photos,
        selected_index: raw["selected_index"],
        status: raw["status"]
      }
    else
      # Concepts only (no images yet) — return raw for status tracking
      raw
    end
  end

  def soft_delete!
    update!(user_deleted_at: Time.current)
  end

  def user_deleted?
    user_deleted_at.present?
  end

  after_create :set_default_title

  def messages_for_context(limit: 15)
    chat_messages.order(created_at: :asc).last(limit)
  end

  def add_user_message(content)
    chat_messages.create!(role: "user", content: content)
  end

  def add_assistant_message(content, metadata: {}, cited_source_ids: [])
    chat_messages.create!(
      role: "assistant",
      content: content,
      metadata: metadata,
      cited_source_ids: cited_source_ids
    )
  end

  def generate_title_from_first_message
    first_message = chat_messages.where(role: "user").first
    return unless first_message

    # Truncate to first 50 chars or first sentence
    content = first_message.content.to_s
    title = content.split(/[.!?]/).first&.strip || content
    title.truncate(50)
  end

  # Generate a smart title based on conversation content using LLM
  def generate_smart_title
    messages = chat_messages.where(role: "user").limit(5).pluck(:content)
    return if messages.empty?

    conversation_sample = messages.join("\n").truncate(500)

    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))
    response = llm.chat(
      messages: [{ role: :user, content: "Generate a 3-6 word title for this conversation:\n\n#{conversation_sample}" }],
      system: "You generate short titles for conversations. Output ONLY the title, nothing else. No quotes, no explanation.",
      max_tokens: 30
    )

    new_title = response[:content].strip.truncate(50)
    update(title: new_title) if new_title.present?
    new_title
  rescue => e
    Rails.logger.error("Failed to generate smart title: #{e.message}")
    nil
  end

  private

  def set_default_title
    update(title: "New conversation") if title.blank?
  end
end
