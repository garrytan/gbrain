class BackfillRsvpCtaOnInflightInvites < ActiveRecord::Migration[8.1]
  # The mailer used to inject per-recipient RSVP CTAs at send time for
  # free (non-ActBlue) event invite runs. That injection is gone — CTAs
  # are now explicit blocks in run.blocks, resolved at approval time.
  # In-flight runs (draft / ready-for-review / generating) were built
  # against the old mailer and don't have an RSVP CTA in their blocks.
  # This backfill adds one so those runs still send with a working RSVP.
  #
  # Idempotent: skips any run that already has an RSVP CTA.
  # Only touches non-sent runs. Sent rows are history, never modified.
  def up
    return unless defined?(GenericEmailRun)

    scope = GenericEmailRun
      .where(status: %w[pending generating ready_for_review failed])
      .where.not(event_id: nil)
      .where(email_type: %w[initial_invite follow_up])

    scope.find_each do |run|
      event = run.event
      next if event.nil?
      # ActBlue events use a generic ActBlue URL, no per-user token needed.
      # Admin can add an ActBlue CTA manually if one isn't already present.
      next if event.respond_to?(:ticketed?) && event.ticketed? &&
              event.respond_to?(:actblue_form_url) && event.actblue_form_url.present?

      blocks = Array(run.blocks).map(&:dup)
      next if blocks.any? { |b| b.is_a?(Hash) && b["type"] == "cta" && b["dynamic_url"] == "rsvp" }

      rsvp_cta = {
        "id" => SecureRandom.uuid,
        "type" => "cta",
        "style" => "button",
        "label" => "RSVP Now",
        "dynamic_url" => "rsvp"
      }

      # Insert before the unsubscribe system block if present (so RSVP sits
      # in the body area), else append to the end.
      unsub_idx = blocks.index { |b| b.is_a?(Hash) && b["type"] == "unsubscribe" }
      unsub_idx ? blocks.insert(unsub_idx, rsvp_cta) : blocks.push(rsvp_cta)

      run.update_column(:blocks, blocks)
    end
  end

  def down
    # Not reversible — we can't cleanly distinguish backfilled CTAs from
    # admin-added ones after the fact. Rollback is a no-op; the admin
    # can delete any unwanted CTA via the builder.
  end
end
