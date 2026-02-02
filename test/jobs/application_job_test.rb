require "test_helper"

class ApplicationJobTest < ActiveJob::TestCase
  # Test job for verifying process title behavior
  class TestJob < ApplicationJob
    queue_as :default

    def perform(id, sleep_time = 0)
      sleep(sleep_time) if sleep_time > 0
      "done-#{id}"
    end
  end

  setup do
    # Clear any leftover state
    ApplicationJob.instance_variable_get(:@active_jobs_mutex).synchronize do
      ApplicationJob.instance_variable_get(:@active_jobs).clear
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # Thread-safe job registry tests
  # ═══════════════════════════════════════════════════════════════════════════

  test "register_active_job adds job to registry" do
    ApplicationJob.register_active_job(123, "TestJob(#1)")

    active_jobs = ApplicationJob.instance_variable_get(:@active_jobs)
    assert_equal({ 123 => "TestJob(#1)" }, active_jobs)
  ensure
    ApplicationJob.unregister_active_job(123)
  end

  test "unregister_active_job removes job from registry" do
    ApplicationJob.register_active_job(123, "TestJob(#1)")
    ApplicationJob.unregister_active_job(123)

    active_jobs = ApplicationJob.instance_variable_get(:@active_jobs)
    assert_empty active_jobs
  end

  test "update_active_job changes description" do
    ApplicationJob.register_active_job(123, "TestJob(#1) step1")
    ApplicationJob.update_active_job(123, "TestJob(#1) step2")

    active_jobs = ApplicationJob.instance_variable_get(:@active_jobs)
    assert_equal "TestJob(#1) step2", active_jobs[123]
  ensure
    ApplicationJob.unregister_active_job(123)
  end

  test "update_active_job ignores unknown thread" do
    ApplicationJob.update_active_job(999, "Unknown")

    active_jobs = ApplicationJob.instance_variable_get(:@active_jobs)
    assert_empty active_jobs
  end

  test "process title shows idle when no jobs" do
    ApplicationJob.send(:update_process_title)
    # Can't easily test Process.setproctitle was called with "worker: idle"
    # but we can verify it doesn't raise
    assert true
  end

  test "process title shows all active jobs" do
    ApplicationJob.register_active_job(1, "JobA")
    ApplicationJob.register_active_job(2, "JobB")

    active_jobs = ApplicationJob.instance_variable_get(:@active_jobs)
    assert_equal 2, active_jobs.size
    assert_includes active_jobs.values, "JobA"
    assert_includes active_jobs.values, "JobB"
  ensure
    ApplicationJob.unregister_active_job(1)
    ApplicationJob.unregister_active_job(2)
  end

  test "concurrent threads can register safely" do
    threads = 10.times.map do |i|
      Thread.new do
        ApplicationJob.register_active_job(Thread.current.object_id, "Job#{i}")
        sleep(0.01)
        ApplicationJob.unregister_active_job(Thread.current.object_id)
      end
    end

    threads.each(&:join)

    active_jobs = ApplicationJob.instance_variable_get(:@active_jobs)
    assert_empty active_jobs, "All jobs should be unregistered after threads complete"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # around_perform integration tests
  # ═══════════════════════════════════════════════════════════════════════════

  test "around_perform registers and unregisters job" do
    # Run the job synchronously
    TestJob.perform_now(42)

    # After job completes, thread should be unregistered
    active_jobs = ApplicationJob.instance_variable_get(:@active_jobs)
    assert_not active_jobs.key?(Thread.current.object_id)
  end

  test "around_perform unregisters job even on exception" do
    # Create a job that raises
    error_job = Class.new(ApplicationJob) do
      def perform
        raise "Intentional error"
      end
    end

    assert_raises(RuntimeError) do
      error_job.perform_now
    end

    # Thread should still be unregistered
    active_jobs = ApplicationJob.instance_variable_get(:@active_jobs)
    assert_not active_jobs.key?(Thread.current.object_id)
  end
end
