# Manages outreach state machine for conversational onboarding.
# Does NOT gate accept/reject — admin can decide at any stage.
#
# Accept/reject flow (async):
#   1. Membership status updated immediately (approve!/reject!)
#   2. Email generation queued as background job
#   3. On generation complete, auto-approved and sent via approve_and_queue!
#   4. If email gen fails, membership is still in correct state; admin can retry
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

    # Accept applicant. Membership is approved immediately; email generation
    # is async so the admin isn't blocked by LLM latency.
    def accept!(membership, with_email: true, approved_by: nil)
      membership.approve!(approved_by: approved_by)

      if with_email
        OutreachEmailGenerationJob.perform_later(membership.user_id, step: "accept")
      end
    end

    # Reject applicant. Membership is rejected immediately; email generation
    # is async so the admin isn't blocked by LLM latency.
    def reject!(membership, with_email: true)
      membership.reject!

      if with_email
        OutreachEmailGenerationJob.perform_later(membership.user_id, step: "reject")
      end
    end

    # Generate a reply to an applicant-initiated email.
    def reply_to_applicant!(membership, corrections: nil)
      user = membership.user
      OutreachEmailGenerator.new(user, step: "reply", corrections: corrections).generate!
    end

    # Called when a reply is received. Updates conversation state.
    # NOTE: Rescoring is handled by the caller (ProcessUserReplyJob queues
    # OutreachRescorerJob). Do NOT queue it here to avoid double-rescoring.
    def on_reply_received!(membership, reply)
      next_step = suggest_next_step(membership)
      membership.update_columns(outreach_step: next_step, last_activity_at: Time.current)
      next_step
    end

    # Transition a generated email to approved and queue for delivery.
    def approve_and_queue!(email)
      return unless email&.status == "generated"

      email.update!(
        status: "approved",
        approved_at: Time.current,
        final_subject: email.final_subject || email.generated_subject,
        final_body: email.final_body || email.generated_body
      )
      OutreachMailJob.perform_later(email.id)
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
