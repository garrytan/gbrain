# Delete Ahoy visits and events older than RETENTION_DAYS. Runs daily; keeps
# the analytics database bounded without relying on a vacuum or external
# retention policy. Events are deleted first so the foreign-key-free join to
# visits doesn't leave orphan events after visits are gone.
class AhoyPruneJob < ApplicationJob
  self.priority = Priority::Pipeline
  limits_concurrency to: 1, key: "ahoy_prune"

  RETENTION_DAYS = 180
  BATCH_SIZE = 10_000

  def perform(retention_days: RETENTION_DAYS)
    cutoff = retention_days.days.ago

    events_deleted = delete_in_batches(Ahoy::Event.where("time < ?", cutoff))
    visits_deleted = delete_in_batches(Ahoy::Visit.where("started_at < ?", cutoff))

    Rails.logger.info(
      "[AhoyPruneJob] cutoff=#{cutoff.iso8601} events_deleted=#{events_deleted} visits_deleted=#{visits_deleted}"
    )
  end

  private

  # delete_all in chunks so we don't lock the table or blow up the WAL.
  def delete_in_batches(scope)
    total = 0
    loop do
      deleted = scope.limit(BATCH_SIZE).delete_all
      total += deleted
      break if deleted < BATCH_SIZE
    end
    total
  end
end
