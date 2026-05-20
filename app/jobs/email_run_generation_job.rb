# Resolves recipients, inserts pending UserEmails, and bulk-enqueues the
# per-recipient generation jobs for a claimed email run.
#
# Why this exists: the controller used to do all of this inline, so clicking
# "Generate" on a ~5k-recipient run froze the request for 30s+ before
# redirecting. The controller now only does the cheap atomic claim
# (EmailRunGenerationService#claim!) and hands the heavy fan-out here, then
# redirects immediately to the reviewer (which polls + Turbo-streams as
# recipients generate).
#
# Idempotent: fan_out! guards on status == "generating", so a SolidQueue
# retry or watchdog re-run after a deploy SIGTERM no-ops rather than
# double-inserting recipients.
class EmailRunGenerationJob < ApplicationJob
  # An admin is sitting on the reviewer page waiting for rows to appear.
  self.priority = Priority::Admin::Waiting
  # Opts into kernel-enforced TCP_USER_TIMEOUT (issue #943). Pure DB work —
  # generous ceiling for very large audiences.
  self.max_execution_time = 5.minutes

  # The run was deleted between claim and fan-out — nothing to do, never
  # going to succeed on retry.
  discard_on ActiveRecord::RecordNotFound

  def perform(run_id)
    run = GenericEmailRun.find(run_id)
    EmailRunGenerationService.new(run).fan_out!
  end
end
