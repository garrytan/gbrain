# Generic wrapper for fan-out backfill jobs that need throttling.
#
# All jobs enqueued via BulkJob share a single concurrency pool (default: 2 slots).
# This prevents backfill operations (x:ingest, x:reingest) from saturating all
# worker threads and starving the low queue.
#
# UniqueEnqueue prevents duplicates when "analyze all" is clicked multiple times —
# a second perform_later with the same args is silently skipped.
#
# Usage:
#   BulkJob.perform_later("ProcessJob", xpost.id, concurrency_key)
#   BulkJob.perform_later("PostReingestJob", post.id)
#
class BulkJob < ApplicationJob
  include UniqueEnqueue
  unique_by_arguments!

  queue_as :bulk
  limits_concurrency to: ENV.fetch("BULK_CONCURRENCY", 2).to_i, key: "bulk_processing"

  def perform(job_class_name, *args)
    job_class_name.constantize.perform_now(*args)
  end
end
