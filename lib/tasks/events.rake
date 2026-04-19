namespace :events do
  desc "Auto-confirm EventInvitations flagged non_member where the payment matches a tier and capacity allows. Set DRY_RUN=1 to preview without writing."
  task backfill_non_member_reviews: :environment do
    dry_run = ENV["DRY_RUN"] == "1"
    log = ->(msg) { puts "[#{Time.current.strftime('%H:%M:%S')}] #{msg}" }

    # Pick a system admin to attribute audit entries to. First admin by id is
    # a stable, one-shot choice — no dedicated bot user needed.
    system_admin = User.where(admin: true).order(:id).first
    unless system_admin
      abort "No admin user found — AdminAuditEvent requires an admin_user_id. Aborting."
    end

    scope = EventInvitation.needs_review.where(review_reason: "non_member")
    total = scope.count
    confirmed = 0
    skipped_custom = 0
    skipped_capacity = 0
    skipped_missing_amount = 0
    skipped_other = 0

    mode = dry_run ? "DRY RUN (no writes)" : "LIVE (writes enabled)"
    log.call("Backfilling #{total} non_member review invitations — #{mode} — audit attributed to admin_user_id=#{system_admin.id}")

    scope.find_each do |invitation|
      event = invitation.event

      if invitation.amount_cents.blank?
        skipped_missing_amount += 1
        log.call("inv=#{invitation.id} event=#{event.id} SKIP — amount_cents is nil, cannot match tier")
        next
      end

      tier = event.tier_for(invitation.amount_cents)

      unless tier
        skipped_custom += 1
        if dry_run
          log.call("[DRY] inv=#{invitation.id} event=#{event.id} would reclassify non_member → custom_amount (amount=#{invitation.amount_cents}, tiers=#{event.ticket_tiers.map { |t| t['amount_cents'] }.inspect})")
        else
          invitation.flag_for_review!("custom_amount")
          log.call("inv=#{invitation.id} event=#{event.id} reclassified non_member → custom_amount (amount=#{invitation.amount_cents})")
        end
        next
      end

      if event.at_capacity? && invitation.status != "confirmed"
        skipped_capacity += 1
        if dry_run
          log.call("[DRY] inv=#{invitation.id} event=#{event.id} would reclassify non_member → at_capacity")
        else
          invitation.flag_for_review!("at_capacity")
          log.call("inv=#{invitation.id} event=#{event.id} reclassified non_member → at_capacity")
        end
        next
      end

      if dry_run
        log.call("[DRY] inv=#{invitation.id} event=#{event.id} user=#{invitation.user_id} would confirm (tier=#{tier['name']}, amount=#{invitation.amount_cents}, current_status=#{invitation.status})")
        confirmed += 1
        next
      end

      ActiveRecord::Base.transaction do
        invitation.with_lock do
          invitation.update!(actblue_tier_name: tier["name"]) if invitation.actblue_tier_name.blank? || invitation.actblue_tier_name == "Custom"
          invitation.confirm!
          invitation.clear_review!
        end
        AdminAuditEvent.create!(
          admin_user: system_admin,
          action: "event_invitation_confirmed",
          target_user: invitation.user,
          target_type: "EventInvitation",
          target_id: invitation.id,
          metadata: {
            event_id: event.id,
            source: "system_backfill",
            task: "events:backfill_non_member_reviews",
            review_reason_before: "non_member",
            tier_name: tier["name"]
          }
        )
      end
      confirmed += 1
      log.call("inv=#{invitation.id} event=#{event.id} user=#{invitation.user_id} confirmed (tier=#{tier['name']})")
    rescue => e
      skipped_other += 1
      log.call("inv=#{invitation.id} ERROR: #{e.class}: #{e.message.truncate(200)}")
      Rails.logger.error("[events:backfill_non_member_reviews] inv=#{invitation.id}: #{e.class}: #{e.message}\n#{e.backtrace.first(10).join("\n")}")
    end

    log.call("Done (#{mode}). confirmed=#{confirmed} custom_amount=#{skipped_custom} at_capacity=#{skipped_capacity} missing_amount=#{skipped_missing_amount} errors=#{skipped_other} total=#{total}")
  end
end
