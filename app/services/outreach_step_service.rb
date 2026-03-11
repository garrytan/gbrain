# Manages outreach state machine for conversational onboarding.
# Does NOT gate accept/reject — admin can decide at any stage.
#
# Usage:
#   OutreachStepService.send_outreach!(membership, step: "step_1")
#   OutreachStepService.accept!(membership, with_email: true)
#   OutreachStepService.reject!(membership, with_email: false)
#   OutreachStepService.ping!(membership)
#
class OutreachStepService
  class << self
    # Generate + create outreach email for given step.
    # Sets up conversation_id on first outreach.
    def send_outreach!(membership, step:, corrections: nil)
      user = membership.user

      # Generate the email
      email = OutreachEmailGenerator.new(user, step: step, corrections: corrections).generate!

      # Link conversation to membership if this is the first outreach
      if membership.outreach_conversation_id.blank? && email.conversation_id.present?
        membership.update!(outreach_conversation_id: email.conversation_id)
      end

      # Track the outreach step on the membership
      membership.update!(outreach_step: step)

      email
    end

    # Accept applicant. Optionally generates a welcome email.
    def accept!(membership, with_email: true, approved_by: nil)
      user = membership.user

      if with_email
        email = OutreachEmailGenerator.new(user, step: "accept").generate!

        if membership.outreach_conversation_id.blank? && email.conversation_id.present?
          membership.update_columns(outreach_conversation_id: email.conversation_id)
        end
      end

      membership.approve!(approved_by: approved_by)

      email
    end

    # Reject applicant. Optionally generates a rejection email.
    def reject!(membership, with_email: true)
      user = membership.user

      if with_email
        email = OutreachEmailGenerator.new(user, step: "reject").generate!
      end

      membership.reject!

      email
    end

    # Send a ping (check-in) email. Max 1 per outreach step.
    # Requires at least one sent outreach email to exist.
    def ping!(membership)
      if membership.ping_sent_at.present? && membership.ping_sent_at > 1.day.ago
        Rails.logger.info "[OutreachStepService] Ping already sent for membership #{membership.id} within 24h, skipping"
        return nil
      end

      unless membership.user.user_emails.outreach.where(status: "sent").exists?
        Rails.logger.info "[OutreachStepService] No sent outreach for membership #{membership.id}, skipping ping"
        return nil
      end

      user = membership.user
      email = OutreachEmailGenerator.new(user, step: "ping").generate!

      membership.update!(ping_sent_at: Time.current)

      email
    end

    # Generate a reply to an applicant-initiated email.
    def reply_to_applicant!(membership, corrections: nil)
      user = membership.user
      OutreachEmailGenerator.new(user, step: "reply", corrections: corrections).generate!
    end

    # Called when a reply is received. Suggests next step and triggers rescoring.
    def on_reply_received!(membership, reply)
      # Queue rescoring (enriches profile_snapshot + rescores)
      OutreachRescorerJob.perform_later(membership.user_id) if defined?(OutreachRescorerJob)

      # Clear ping tracking since they replied
      membership.update!(ping_sent_at: nil) if membership.ping_sent_at.present?

      # Return suggested next step for admin
      suggest_next_step(membership)
    end

    # Suggest the next outreach step based on conversation state.
    def suggest_next_step(membership)
      case membership.outreach_step
      when nil, ""
        "step_1"
      when "step_1"
        "step_2"
      when "step_2"
        # Check if last reply was terse
        "step_2b" # Admin can override to accept/reject
      when "step_2b"
        nil # Admin decides: accept or reject
      else
        nil
      end
    end
  end
end
