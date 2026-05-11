# Validates and seeds the JSONB `blocks` column shared by EventEmailRun and
# GenericEmailRun. Each block is a hash with a `type` key and per-type required
# keys. At most one ai block is allowed per run.
#
# Block shapes:
#   greeting    => id, type, role=system, locked=true  (pinned first, renders "Hi {first_name},")
#   unsubscribe => id, type, role=system, locked=true  (pinned last, renders unsubscribe footer)
#   ai          => id, type, instructions (string), [target_length]
#   text        => id, type, content (string), [style: body|disclaimer|caption|signature]
#   image       => id, type, blob_id OR image_url, [alt, max_width, align]
#   cta         => id, type, label, url, [style: link|button]
#   divider     => id, type, [weight: thin|thick]
#
# Text/ai content supports inline markdown: **bold**, *italic*, and
# [label](https://...) links. Everything else is HTML-escaped.
module EmailBlockable
  extend ActiveSupport::Concern

  BLOCK_TYPES = %w[greeting unsubscribe ai text image cta divider].freeze
  SYSTEM_BLOCK_TYPES = %w[greeting unsubscribe].freeze
  TEXT_STYLES = %w[body disclaimer caption signature].freeze
  CTA_STYLES = %w[link button].freeze
  ALIGNS = %w[left center right].freeze
  DIVIDER_WEIGHTS = %w[thin thick].freeze

  # Returns a fresh greeting + unsubscribe system-block pair.
  # The builder UI respects `locked: true` — these can't be dragged, deleted,
  # or edited. Seeded on new runs and inserted by the approval service when
  # a user_email is being snapshotted.
  def self.system_blocks
    [
      { "id" => SecureRandom.uuid, "type" => "greeting", "role" => "system", "locked" => true },
      { "id" => SecureRandom.uuid, "type" => "unsubscribe", "role" => "system", "locked" => true }
    ]
  end

  included do
    validate :exactly_one_ai_block
    validate :at_most_one_of_each_system_block
    validate :block_shapes_valid
  end

  # Event email types that are invite-shaped — the ones where seeding an
  # RSVP CTA is a sensible default. Save-the-date is explicitly NOT here:
  # EventEmailPromptBuilder tells the LLM "No RSVP button will be added"
  # for pre-logistics hype. Waitlist has its own separate flow.
  INVITE_EMAIL_TYPES = %w[initial_invite follow_up].freeze

  # Returns a seeded default block list for a parent record.
  # Shape: greeting (system) + ai + signature text + (optional cta for
  # invite-style event runs) + unsubscribe (system).
  # Greeting and unsubscribe are pinned system blocks the builder can't
  # edit or delete.
  def default_blocks_for(parent)
    body_blocks = [
      {
        "id" => SecureRandom.uuid,
        "type" => "ai",
        "instructions" => "Write a personalized invitation paragraph that connects this person to the event.",
        "target_length" => 80
      },
      {
        "id" => SecureRandom.uuid,
        "type" => "text",
        "style" => "signature",
        "content" => "-Garry\nFounder, garryslist.org"
      }
    ]

    # Only invite-style event runs get a default CTA seeded. Save-the-date
    # and waitlist runs start without one — admin adds whatever they want.
    seed_cta = parent.is_a?(Event) &&
      respond_to?(:email_type) && INVITE_EMAIL_TYPES.include?(email_type.to_s)

    if seed_cta
      if parent.respond_to?(:actblue_form_url) && parent.actblue_form_url.present?
        body_blocks << {
          "id" => SecureRandom.uuid,
          "type" => "cta",
          "style" => "link",
          "label" => "Tickets",
          "url" => parent.actblue_form_url
        }
      else
        # Free event invite — seed a per-recipient RSVP CTA. Resolved at
        # send time by DynamicUrlResolver (not approval) so the signed
        # token is always fresh.
        body_blocks << {
          "id" => SecureRandom.uuid,
          "type" => "cta",
          "style" => "button",
          "label" => "RSVP Now",
          "dynamic_url" => "rsvp"
        }
      end
    end

    system = EmailBlockable.system_blocks
    [system[0]] + body_blocks + [system[1]]
  end

  # Returns the instructions string from the run's single ai block. Falls back
  # to the legacy `special_instructions` column for EventEmailRun drafts that
  # were created before the block builder seeded instructions into the ai block
  # itself. Returns nil when nothing is set.
  def generation_instructions
    ai = Array(blocks).find { |b| b.is_a?(Hash) && b["type"] == "ai" }
    from_block = ai && ai["instructions"].presence
    return from_block if from_block.present?
    respond_to?(:special_instructions) ? special_instructions.presence : nil
  end

  # Shared regenerate! — clears generated content on all user_emails belonging
  # to this run, flips the run back to `generating`, and re-enqueues per-email
  # generation jobs via the runnable-aware job class.
  def regenerate!(special_instructions: nil)
    # Atomic status flip — same pattern as EmailRunGenerationService#generate!.
    # Prevents two concurrent regenerate! calls from both winning the race and
    # double-enqueueing every job.
    updated = self.class
      .where(id: id, status: %w[ready_for_review failed generating])
      .update_all(
        status: "generating",
        generated_count: 0,
        approved_count: 0,
        skipped_count: 0,
        generation_started_at: Time.current
      )
    raise "cannot regenerate while status is #{reload.status}" if updated.zero?
    reload

    email_ids = user_emails.pluck(:id)

    ActiveRecord::Base.transaction do
      UserEmail.where(id: email_ids).update_all(
        status: "pending", generated_subject: nil, generated_body: nil,
        final_subject: nil, final_body: nil, diff: nil,
        error_message: nil, personal_references: {}
      )

      if special_instructions.present?
        if respond_to?(:special_instructions=)
          update!(special_instructions: special_instructions)
        end
        updated_blocks = Array(blocks).map do |b|
          if b.is_a?(Hash) && b["type"] == "ai"
            b.merge("instructions" => special_instructions)
          else
            b
          end
        end
        update!(blocks: updated_blocks)
      end
    end

    job_class = case self
    when GenericEmailRun then GenericEmailGenerationJob
    else
      raise "no generation job registered for #{self.class}"
    end

    UserEmail.where(id: email_ids).find_each do |email|
      job_class.perform_later(email.id)
    end

    email_ids.size
  end

  # Shared approve_all! — flips all generated user_emails to "approved",
  # snapshots run.blocks → user_email.blocks for each (see
  # EmailRunApprovalService), and syncs the run's approved_count counter.
  #
  # Bulk write: collapses what was a per-row transaction loop (1 SELECT FOR
  # UPDATE + 1 UPDATE per row, ×N) into a SELECT + a single UPDATE...FROM
  # VALUES that carries each row's frozen blocks. At 5500 recipients the
  # old loop ran for ~4.5 min from a single fiber, pinned a primary AR
  # connection the whole time, and let polling/middleware exhaust the
  # per-process Rails pool (15 slots) — production crashed on 2026-05-11.
  # The bulk write returns in <1s and never holds the connection long
  # enough for pool exhaustion to be possible.
  def approve_all!
    generated = user_emails.where(status: "generated").to_a
    return { approved: 0, total_approved: approved_count } if generated.empty?

    approved_at = Time.current

    values_sql = generated.map do |ue|
      blocks_json = EmailRunApprovalService.new(ue).build_frozen_blocks.to_json
      UserEmail.sanitize_sql_array(["(?, ?::jsonb)", ue.id, blocks_json])
    end.join(", ")

    update_sql = UserEmail.sanitize_sql_array([
      <<~SQL.squish,
        UPDATE user_emails ue
        SET status = ?, approved_at = ?, updated_at = ?, blocks = v.blocks
        FROM (VALUES #{values_sql}) AS v(id, blocks)
        WHERE ue.id = v.id AND ue.status = ?
      SQL
      "approved", approved_at, approved_at, "generated"
    ])
    UserEmail.connection.execute(update_sql)

    update!(approved_count: user_emails.where(status: "approved").count)
    { approved: generated.size, total_approved: reload.approved_count }
  end

  private

  def at_most_one_of_each_system_block
    return if blocks.blank?
    SYSTEM_BLOCK_TYPES.each do |type|
      count = Array(blocks).count { |b| b.is_a?(Hash) && b["type"] == type }
      if count > 1
        errors.add(:blocks, "must contain at most one #{type} block (found #{count})")
      end
    end
  end

  def exactly_one_ai_block
    return if blocks.blank?
    # Zero AI blocks = static run (no LLM call); allowed. Two or more is
    # still a bug — the renderer substitutes ai_body into the single ai
    # block and wouldn't know which one to pick.
    ai_count = Array(blocks).count { |b| b.is_a?(Hash) && b["type"] == "ai" }
    if ai_count > 1
      errors.add(:blocks, "must contain at most one ai block (found #{ai_count})")
    end
  end

  def block_shapes_valid
    return if blocks.blank?
    Array(blocks).each_with_index do |block, idx|
      unless block.is_a?(Hash)
        errors.add(:blocks, "block #{idx} is not a hash")
        next
      end

      type = block["type"]
      unless BLOCK_TYPES.include?(type)
        errors.add(:blocks, "block #{idx} has unknown type: #{type.inspect}")
        next
      end

      send("validate_#{type}_block", block, idx)
    end
  end

  def validate_ai_block(block, idx)
    errors.add(:blocks, "ai block #{idx} missing id") if block["id"].blank?
    errors.add(:blocks, "ai block #{idx} missing instructions") if block["instructions"].blank?
    if block["target_length"].present? && !block["target_length"].is_a?(Integer)
      errors.add(:blocks, "ai block #{idx} target_length must be integer")
    end
  end

  def validate_text_block(block, idx)
    errors.add(:blocks, "text block #{idx} missing id") if block["id"].blank?
    errors.add(:blocks, "text block #{idx} missing content") if block["content"].blank?
    if block["style"].present? && !TEXT_STYLES.include?(block["style"])
      errors.add(:blocks, "text block #{idx} invalid style: #{block['style']}")
    end
  end

  def validate_image_block(block, idx)
    errors.add(:blocks, "image block #{idx} missing id") if block["id"].blank?
    if block["blob_id"].blank? && block["image_url"].blank?
      errors.add(:blocks, "image block #{idx} requires blob_id or image_url")
    end
    if block["align"].present? && !ALIGNS.include?(block["align"])
      errors.add(:blocks, "image block #{idx} invalid align: #{block['align']}")
    end
    if block["max_width"].present? && !block["max_width"].is_a?(Integer)
      errors.add(:blocks, "image block #{idx} max_width must be integer")
    end
  end

  CTA_DYNAMIC_URLS = %w[rsvp].freeze

  def validate_cta_block(block, idx)
    errors.add(:blocks, "cta block #{idx} missing id") if block["id"].blank?
    errors.add(:blocks, "cta block #{idx} missing label") if block["label"].blank?

    has_url = block["url"].present?
    has_dynamic = block["dynamic_url"].present?
    if has_url && has_dynamic
      errors.add(:blocks, "cta block #{idx} cannot have both url and dynamic_url")
    elsif !has_url && !has_dynamic
      errors.add(:blocks, "cta block #{idx} missing url or dynamic_url")
    end
    if has_dynamic && !CTA_DYNAMIC_URLS.include?(block["dynamic_url"])
      errors.add(:blocks, "cta block #{idx} invalid dynamic_url: #{block['dynamic_url']}")
    end

    if block["style"].present? && !CTA_STYLES.include?(block["style"])
      errors.add(:blocks, "cta block #{idx} invalid style: #{block['style']}")
    end
  end

  def validate_divider_block(block, idx)
    errors.add(:blocks, "divider block #{idx} missing id") if block["id"].blank?
    if block["weight"].present? && !DIVIDER_WEIGHTS.include?(block["weight"])
      errors.add(:blocks, "divider block #{idx} invalid weight: #{block['weight']}")
    end
  end

  def validate_greeting_block(block, idx)
    errors.add(:blocks, "greeting block #{idx} missing id") if block["id"].blank?
  end

  def validate_unsubscribe_block(block, idx)
    errors.add(:blocks, "unsubscribe block #{idx} missing id") if block["id"].blank?
  end
end
