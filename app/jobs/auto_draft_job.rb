# Auto-generates the next outreach draft when a reply arrives.
# Chained from ConversationIntelligenceJob after extraction completes.
# Human always sends — this only creates the draft.
#
# Same concurrency key as OutreachEmailGenerationJob to prevent races.
class AutoDraftJob < ApplicationJob
  self.priority = Priority::Pipeline

  limits_concurrency to: 1, key: ->(user_id) { "outreach_email_#{user_id}" }

  def perform(user_id)
    user = User.find(user_id)
    membership = user.membership
    return unless membership&.applied?

    # Always regenerate welcome email on reply so Decision tab is ready.
    # Runs before early returns — every reply refreshes the acceptance draft.
    regenerate_welcome_email!(user)

    next_step = OutreachStepService.suggest_next_step(membership)

    # Check if draft already exists for next step
    if user.user_emails.where(email_type: "outreach", outreach_step: next_step)
        .where(status: %w[generating generated pending]).exists?
      Rails.logger.info "[AutoDraftJob] Draft already exists for #{next_step}, skipping"
      return
    end

    # Check unfilled fields — if all filled, no need for more exchanges
    filled = membership.safe_extracted_profile_data.count { |_, v| v.present? }
    if filled >= ConversationIntelligenceExtractor::CIVIC_FIELDS.size
      Rails.logger.info "[AutoDraftJob] All fields filled for membership #{membership.id}, skipping"
      return
    end

    # Generate draft
    email = OutreachEmailGenerator.new(user, step: next_step).generate!
    Rails.logger.info "[AutoDraftJob] Auto-generated #{next_step} draft for user #{user_id}"

    # Broadcast to admin UI via ActionCable (only on successful generation)
    if email&.status == "generated" && defined?(MembershipOutreachChannel)
      MembershipOutreachChannel.broadcast_to(
        membership,
        { type: "draft_ready", step: next_step, email_id: email.id }
      )
    end
  rescue ActiveRecord::RecordNotFound
    Rails.logger.warn "[AutoDraftJob] User #{user_id} not found"
  end

  private

  def regenerate_welcome_email!(user)
    ActiveRecord::Base.transaction do
      user.welcome_emails.where.not(status: "sent").destroy_all
      UserEmail.create!(user: user, email_type: "welcome", status: "generating")
    end
    WelcomeEmailGenerationJob.perform_later(user.id)
    Rails.logger.info "[AutoDraftJob] Queued welcome email regeneration for user #{user.id}"
  end
end
