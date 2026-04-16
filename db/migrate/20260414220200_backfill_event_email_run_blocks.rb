# Backfills the `blocks` JSONB column on existing EventEmailRun records.
# Idempotent — skips runs that already have a non-empty blocks list. Only
# `up`; backfills don't roll back.
class BackfillEventEmailRunBlocks < ActiveRecord::Migration[8.1]
  # Only block-based email types are backfilled. Legacy types
  # (save_the_date, waitlist_invite, static_content, you_should_meet) keep
  # rendering through the legacy mailer path until they're explicitly
  # migrated to the block model.
  BLOCK_BASED_TYPES = %w[initial_invite follow_up].freeze

  def up
    EventEmailRun.where(email_type: BLOCK_BASED_TYPES).find_each do |run|
      existing = run.read_attribute(:blocks)
      next if existing.is_a?(Array) && existing.any?

      blocks = [
        {
          "id" => SecureRandom.uuid,
          "type" => "ai",
          "instructions" => run.special_instructions.presence || "Write a personalized invitation paragraph that connects this person to the event.",
          "target_length" => 80
        },
        {
          "id" => SecureRandom.uuid,
          "type" => "text",
          "style" => "signature",
          "content" => "-Garry\nFounder, garryslist.org"
        }
      ]

      event = run.event
      if event && event.respond_to?(:actblue_form_url) && event.actblue_form_url.present?
        blocks << {
          "id" => SecureRandom.uuid,
          "type" => "cta",
          "style" => "link",
          "label" => "Tickets",
          "url" => event.actblue_form_url
        }
      end

      run.update_columns(blocks: blocks)
    rescue StandardError => e
      Rails.logger.warn("[BackfillEventEmailRunBlocks] failed for run #{run.id}: #{e.class}: #{e.message}")
    end
  end
end
