# frozen_string_literal: true

require "test_helper"

# Verifies the queue priority contract.
# Every job MUST declare a known Priority constant.
# Queue assignment is derived from priority in ApplicationJob.
class QueueAssignmentTest < ActiveSupport::TestCase
  # Jobs that run on a dedicated queue pool (config/queue.yml) opt out of the
  # priority system — their queue isn't derived from priority, so a Priority
  # constant would be misleading. ChatResponderJob uses :ai_chat for isolation
  # from the wildcard pool (see app/jobs/chat_responder_job.rb).
  DEDICATED_QUEUE_JOBS = %w[ChatResponderJob].freeze

  test "every ApplicationJob subclass declares a known Priority" do
    job_files = Dir[Rails.root.join("app/jobs/**/*.rb")]
    job_classes = job_files.filter_map do |file|
      basename = File.basename(file, ".rb")
      # Abstract base classes don't set priority themselves — subclasses do.
      next if basename == "application_job" || basename == "high_memory_job" || basename == "priority"
      next if basename.start_with?("concerns")

      begin
        basename.camelize.constantize
      rescue NameError
        nil
      end
    end

    job_classes = job_classes.select { |klass| klass < ApplicationJob }
    job_classes = job_classes.reject { |klass| DEDICATED_QUEUE_JOBS.include?(klass.name) }

    job_classes.each do |job_class|
      assert_includes Priority::ALL, job_class.priority,
        "#{job_class.name}.priority = #{job_class.priority.inspect} is not a known Priority constant"
    end
  end

  test "queue is derived from priority — User::Waiting gets realtime, others get default" do
    # Create a minimal job subclass to test the derivation
    critical_job = Class.new(ApplicationJob) { self.priority = Priority::User::Waiting }
    default_job = Class.new(ApplicationJob) { self.priority = Priority::User::Async }
    pipeline_job = Class.new(ApplicationJob) { self.priority = Priority::Pipeline }

    assert_equal "realtime", critical_job.new.queue_name
    assert_equal "default", default_job.new.queue_name
    assert_equal "default", pipeline_job.new.queue_name
  end

  test "priority constants are defined and ordered" do
    assert_equal 0, Priority::User::Waiting
    assert_equal 10, Priority::User::Async
    assert_equal 20, Priority::Admin::Waiting
    assert_equal 30, Priority::Admin::Scheduled
    assert_equal 40, Priority::Admin::Async
    assert_equal 50, Priority::Pipeline
  end

  test "ActionMailer delivers to critical queue" do
    assert_equal "realtime",
      Rails.application.config.action_mailer.deliver_later_queue_name.to_s
  end
end
