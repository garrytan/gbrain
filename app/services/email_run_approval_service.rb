# Flips status="generated" → "approved" for a single user_email.
#
# Approval is purely a status transition — no per-row blocks snapshot.
# At send time, GenericEmailMailer reads run.blocks + user_email.body
# and EmailBlockRenderer substitutes the body into the ai block.
#
# History note: this service used to also snapshot run.blocks onto
# user_email.blocks at approval time, on the theory that "what was
# approved should be frozen." That snapshot forced per-row writes
# during approve_all!, which forced hand-assembled SQL, which produced
# the 2026-05-11 production outage (ActiveRecord::PreparedStatementInvalid
# when LLM-generated bodies contained `?` characters). The snapshot
# was deleted along with the bug class. Run.blocks at send time is
# the same content the snapshot would have held, minus the duplication.
class EmailRunApprovalService
  def initialize(user_email)
    @user_email = user_email
  end

  # Atomically flips status="generated" → "approved" and bumps the parent
  # run's `approved_count` counter. Only transitions rows currently in
  # "generated" state to prevent racing with skip/regenerate/unapprove
  # flips. Returns true when THIS call did the transition, false otherwise.
  def approve!
    flipped = UserEmail.where(id: @user_email.id, status: "generated")
      .update_all(status: "approved", approved_at: Time.current, updated_at: Time.current)
    return false if flipped.zero?

    GenericEmailRun.increment_counter(:approved_count, @user_email.generic_email_run_id) if @user_email.generic_email_run_id
    true
  end
end
