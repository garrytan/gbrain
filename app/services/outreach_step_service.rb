# Manages outreach state machine for conversational onboarding.
# Does NOT gate accept/reject — admin can decide at any stage.
#
# Usage:
#   OutreachStepService.send_outreach!(membership, step: "step_1")
#   OutreachStepService.accept!(membership, with_email: true)
#   OutreachStepService.reject!(membership, with_email: false)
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

    # Generate a reply to an applicant-initiated email.
    def reply_to_applicant!(membership, corrections: nil)
      user = membership.user
      OutreachEmailGenerator.new(user, step: "reply", corrections: corrections).generate!
    end

    # Called when a reply is received. Triggers rescoring.
    def on_reply_received!(membership, reply)
      # Queue rescoring (enriches profile_snapshot + rescores)
      OutreachRescorerJob.perform_later(membership.user_id) if defined?(OutreachRescorerJob)

      # Return suggested next step for admin
      suggest_next_step(membership)
    end

    # Suggest the next outreach step based on sent emails.
    # Dynamic: counts sent step_N emails and returns step_{N+1}.
    def suggest_next_step(membership)
      max_step = membership.user.user_emails.where(email_type: "outreach")
        .where("outreach_step ~ ?", "^step_\\d+$")
        .where(status: %w[approved sent])
        .pluck(:outreach_step)
        .map { |s| s.delete_prefix("step_").to_i }
        .max || 0
      "step_#{max_step + 1}"
    end
  end
end
