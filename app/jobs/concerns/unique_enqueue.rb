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
        needle = job.arguments.to_json
        already_queued = SolidQueue::Job
          .where(class_name: job.class.name, finished_at: nil)
          .where("arguments LIKE ?", "%\"arguments\":#{needle}%")
          .exists?

        if already_queued
          Rails.logger.debug { "[UniqueEnqueue] Skipping #{job.class.name}(#{needle}) — already queued" }
        else
          block.call
        end
      rescue ActiveRecord::StatementInvalid
        # Queue DB not available (e.g. test environment) — enqueue anyway
        block.call
      end
    end
  end
end
