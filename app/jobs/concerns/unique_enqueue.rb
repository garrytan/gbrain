# Prevents duplicate job enqueues in Solid Queue.
#
# Include this concern and call `unique_by_arguments!` to skip enqueue
# when an unfinished job with the same class + arguments already exists.
#
# Uses `around_enqueue` so dedup happens at enqueue time, not perform time.
# Falls through gracefully if the queue DB is unavailable (e.g. test env).
#
# Usage:
#   class MyJob < ApplicationJob
#     include UniqueEnqueue
#     unique_by_arguments!
#   end
#
#   MyJob.perform_later(42)  # enqueues
#   MyJob.perform_later(42)  # skipped (already queued)
#   MyJob.perform_later(99)  # enqueues (different args)
#
module UniqueEnqueue
  extend ActiveSupport::Concern

  class_methods do
    def unique_by_arguments!
      around_enqueue do |job, block|
        # Wrap in a SAVEPOINT so a failed query (e.g. missing SolidQueue tables
        # in test env) doesn't poison the outer transaction. Without this,
        # PostgreSQL aborts the entire transaction on any StatementInvalid,
        # making all subsequent DB operations fail.
        already_queued = begin
          ActiveRecord::Base.transaction(requires_new: true) do
            SolidQueue::Job
              .where(class_name: job.class.name, finished_at: nil)
              .where("arguments::jsonb -> 'arguments' = ?::jsonb", job.arguments.to_json)
              .exists?
          end
        rescue ActiveRecord::StatementInvalid
          # Queue DB not available (e.g. test environment) — assume not queued
          false
        end

        if already_queued
          Rails.logger.debug { "[UniqueEnqueue] Skipping #{job.class.name}(#{job.arguments.to_json}) — already queued" }
        else
          block.call
        end
      end
    end
  end
end
