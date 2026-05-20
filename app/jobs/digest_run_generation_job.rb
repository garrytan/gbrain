# Resolves digest subscribers, inserts pending UserEmails, and bulk-enqueues
# the per-recipient generation jobs for a claimed DigestRun.
#
# Why this exists: Admin::DigestsController#create used to call
# DigestGenerationService#generate! inline, so clicking "Generate New Digest"
# on the ~5k-subscriber audience froze the request for 30s+ before
# redirecting. The controller now does only the cheap claim
# (DigestGenerationService#claim! — period + post catalog + create the run)
# and hands the heavy subscriber fan-out here, then redirects to the digest
# reviewer immediately (which polls + Turbo-streams as recipients generate).
#
# Idempotent: fan_out! guards on status == "generating" AND no existing
# rows, so a SolidQueue retry (deploy SIGTERM, watchdog) no-ops rather than
# double-inserting subscribers.
class DigestRunGenerationJob < ApplicationJob
  # An admin is sitting on the digest reviewer waiting for rows to appear.
  self.priority = Priority::Admin::Waiting
  # Opts into kernel-enforced TCP_USER_TIMEOUT (issue #943). Pure DB work —
  # generous ceiling for very large subscriber lists.
  self.max_execution_time = 5.minutes

  # The run was deleted between claim and fan-out — nothing to do.
  discard_on ActiveRecord::RecordNotFound

  # `newsroom_slug` is required for the controller path: claim! defers the
  # post-catalog build, so fan_out! needs the newsroom to build it (DigestRun
  # has no newsroom column). The controller passes Current.newsroom.slug.
  def perform(run_id, limit = nil, newsroom_slug = nil)
    run = DigestRun.find(run_id)
    newsroom = Newsroom.find_by(slug: newsroom_slug) if newsroom_slug.present?
    DigestGenerationService.fan_out!(run, limit: limit, newsroom: newsroom)
  end
end
