# Orchestrates event invitation email sending with delivery tracking.
#
# All event emails go through this service to get:
# - UserEmail records for delivery tracking (status, error_message, sent_message_id)
# - Exponential backoff via ResendBatchSender (batch sends)
# - Bounce checking before send
# - Drip state updates only after confirmed delivery
#
# Data flow:
#   send_batch!  → create UserEmails → ResendBatchSender → on_sent: update drip
#   send_single! → bounce check → create UserEmail → deliver_now → update drip
#   retry_failed! → ResendBatchSender.retry_failed! → on_sent: update drip
#   backfill!    → cross-ref EmailEvent → create tracking records → re-send undelivered
#
class EventEmailSendService
  include VerboseLogging

  # EmailEvent.mailer_class values are set by ResendWebhookController as
  # "EventMailer_drip_1", "EventMailer_drip_2", etc. If the naming convention
  # changes, update this constant — backfill! will silently find nothing otherwise.
  DRIP_MAILER_PREFIX = "EventMailer_drip_"

  # Batch send emails to a list of invitations via ResendBatchSender.
  # Creates UserEmail records (idempotent via find_or_create_by!), then sends
  # in chunks of 100 with exponential backoff on rate limits.
  #
  # @param invitations [ActiveRecord::Relation|Array<EventInvitation>]
  # @param drip_step [Integer] which drip email to send (1, 2, or 3)
  # @return [Hash] { sent:, failed:, skipped:, errors: [] }
  def send_batch!(invitations, drip_step: 1)
    invitation_list = invitations.to_a
    opted_out = invitation_list.select { |inv| !inv.user.event_notifications }
    invitation_list -= opted_out
    log "[EventEmailSendService].send_batch! - #{invitation_list.size} invitations (#{opted_out.size} opted out), drip_step=#{drip_step}"

    user_emails = invitation_list.map { |inv| create_user_email(inv, drip_step) }
    sendable = UserEmail.where(id: user_emails.map(&:id), status: "approved")

    results = ResendBatchSender.new.send_batch!(sendable,
      mailer_method: method(:mailer_for),
      on_sent: ->(ue) { safe_update_drip!(ue, drip_step) }
    )

    log "[EventEmailSendService].send_batch! - sent=#{results[:sent]} failed=#{results[:failed]} skipped=#{results[:skipped]}"
    results
  end

  # Send a single email with delivery tracking.
  # Used by single invite from admin UI, drip jobs, and auto-invite job.
  #
  # @param invitation [EventInvitation]
  # @param drip_step [Integer]
  # @return [UserEmail] the created/updated UserEmail record
  # @raise [StandardError] re-raises after marking UserEmail as failed
  def send_single!(invitation, drip_step:)
    # Opt-out check — user unsubscribed from event emails via RFC 8058 one-click
    unless invitation.user.event_notifications
      log "[EventEmailSendService].send_single! - opted out, skipping [EventInvitation:#{invitation.id}]"
      ue = create_user_email(invitation, drip_step)
      ue.update!(status: "skipped", error_message: "User opted out of event emails")
      return ue
    end

    # Bounce check — same protection as ResendBatchSender#filter_emails
    if EmailEvent.bounced?(invitation.user.email_address)
      log "[EventEmailSendService].send_single! - bounced, skipping [EventInvitation:#{invitation.id}]"
      ue = create_user_email(invitation, drip_step)
      ue.update!(status: "bounced", error_message: "Recipient address bounced")
      return ue
    end

    user_email = create_user_email(invitation, drip_step)
    message = mailer_for(user_email).deliver_now
    resend_id = message.message_id&.delete("<>")
    user_email.update!(sent_message_id: resend_id, status: "sent", sent_at: Time.current)
    safe_update_drip!(user_email, drip_step)
    log "[EventEmailSendService].send_single! - sent [EventInvitation:#{invitation.id}]"
    user_email
  rescue => e
    user_email&.update!(status: "failed", error_message: "#{e.class}: #{e.message}".truncate(500))
    log "[EventEmailSendService].send_single! - failed [EventInvitation:#{invitation.id}]: #{e.class}: #{e.message}"
    raise
  end

  # Retry all failed event emails for an event via ResendBatchSender.
  #
  # @param event [Event]
  # @return [Hash] { sent:, failed:, skipped:, errors: [] }
  def self.retry_failed!(event)
    failed = UserEmail.where(
      email_type: "event_invitation",
      event_invitation_id: event.event_invitation_ids,
      status: "failed"
    )
    return { sent: 0, failed: 0, skipped: 0, errors: [] } if failed.none?

    service = new
    ResendBatchSender.retry_failed!(failed,
      mailer_method: ->(ue) { service.mailer_for(ue) },
      on_sent: ->(ue) {
        step = ue.user_context&.dig("drip_step") || 1
        service.safe_update_drip!(ue, step)
      }
    )
  end

  # Backfill delivery tracking for pre-migration invitations.
  # Cross-references EmailEvent to determine which emails were actually delivered.
  #
  # For each untracked invitation:
  # - Counts how many drip steps have confirmed delivery in EmailEvent
  # - Creates "sent" UserEmail records for confirmed deliveries
  # - Resets drip_step to match actual delivery count (so scheduler resumes remaining drips)
  # - Re-sends drip_1 via send_batch! for invitations with zero confirmed deliveries
  #
  # @param event [Event]
  # @return [Hash] { confirmed: N, reset: N, resent: { sent:, failed:, ... } }
  def self.backfill!(event)
    service = new

    # Find invitations with drip_step >= 1 that have NO UserEmail records
    invitations = event.event_invitations
      .where("drip_step >= 1")
      .where.not(id: UserEmail.where(email_type: "event_invitation").select(:event_invitation_id))
      .includes(:user)
      .to_a

    return { confirmed: 0, reset: 0, resent: { sent: 0, failed: 0, skipped: 0, errors: [] } } if invitations.empty?

    # Batch-load all relevant EmailEvents upfront (avoids N+1)
    email_addresses = invitations.map { |inv| inv.user.email_address.strip.downcase }.uniq
    delivered_lookup = EmailEvent.where(
      email_address: email_addresses,
      event_type: %w[sent delivered]
    ).where("mailer_class LIKE '#{DRIP_MAILER_PREFIX}%'")
      .pluck(:email_address, :mailer_class, :resend_email_id, :created_at)

    # Build lookup: { "user@example.com" => { "EventMailer_drip_1" => { resend_email_id:, created_at: }, ... } }
    delivery_map = {}
    delivered_lookup.each do |addr, mailer_class, resend_id, created_at|
      delivery_map[addr] ||= {}
      # Keep the earliest delivery event per mailer_class
      existing = delivery_map[addr][mailer_class]
      if existing.nil? || created_at < existing[:created_at]
        delivery_map[addr][mailer_class] = { resend_email_id: resend_id, created_at: created_at }
      end
    end

    confirmed_count = 0
    reset_count = 0
    undelivered = []

    invitations.each do |inv|
      addr = inv.user.email_address.strip.downcase
      user_deliveries = delivery_map[addr] || {}

      # Count how many drip steps were actually delivered
      delivered_steps = (1..EventInvitation::DRIP_STEPS).select do |step|
        user_deliveries.key?("#{DRIP_MAILER_PREFIX}#{step}")
      end

      # Create "sent" UserEmail records for each confirmed delivery
      delivered_steps.each do |step|
        event_record = user_deliveries["#{DRIP_MAILER_PREFIX}#{step}"]
        UserEmail.find_or_create_by!(
          event_invitation: inv,
          email_type: "event_invitation",
          user_context: { "drip_step" => step, "backfilled" => true }
        ) do |ue|
          ue.user = inv.user
          ue.status = "sent"
          ue.sent_at = event_record[:created_at] || inv.invited_at
          ue.sent_message_id = event_record[:resend_email_id]
        end
        confirmed_count += 1
      end

      actual_count = delivered_steps.size

      if actual_count == 0
        # No deliveries confirmed — re-send drip_1
        undelivered << inv
      elsif actual_count < inv.drip_step && inv.status == "awaiting_reply"
        # Partial delivery — reset drip_step so scheduler resumes remaining drips
        inv.update!(
          drip_step: actual_count,
          next_drip_at: inv.event.drip_interval_days.days.from_now
        )
        reset_count += 1
      end
      # If all drips delivered or invitation is confirmed/declined, no action needed
    end

    # Re-send drip_1 for invitations with zero confirmed deliveries
    resent_results = if undelivered.any?
      service.send_batch!(undelivered, drip_step: 1)
    else
      { sent: 0, failed: 0, skipped: 0, errors: [] }
    end

    { confirmed: confirmed_count, reset: reset_count, resent: resent_results }
  end

  # Public for use by retry_failed! lambdas
  def mailer_for(user_email)
    step = user_email.user_context&.dig("drip_step") || 1
    EventMailer.public_send("drip_#{step}", user_email.event_invitation)
  end

  # Public for use by retry_failed! lambdas
  def safe_update_drip!(user_email, drip_step)
    inv = user_email.event_invitation
    if drip_step == 1
      inv.start_drip!(inv.event.drip_interval_days)
    else
      inv.advance_drip!(inv.event.drip_interval_days)
    end
  rescue => e
    # Email was already sent — don't let drip-state update failure mask that.
    # The admin can see the email was sent; drip state can be fixed manually.
    Rails.logger.error("[EventEmailSendService] Failed to update drip state for invitation ##{inv.id}: #{e.class}: #{e.message}")
  end

  private

  def create_user_email(invitation, drip_step)
    UserEmail.find_or_create_by!(
      event_invitation: invitation,
      email_type: "event_invitation",
      user_context: { "drip_step" => drip_step }
    ) do |ue|
      ue.user = invitation.user
      ue.status = "approved"
    end
  end
end
