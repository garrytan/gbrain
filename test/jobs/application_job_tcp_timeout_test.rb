require "test_helper"
require Rails.root.join("lib/tcp_connection")

class ApplicationJobTcpTimeoutTest < ActiveSupport::TestCase
  # Probe job — captures TcpConnection.active_seconds during perform so we
  # can verify the around_perform hook tightened it.
  class ProbeJob < ApplicationJob
    self.priority = Priority::Admin::Async # not Critical (avoids the User::Waiting branch)
    self.max_execution_time = 60.seconds

    cattr_accessor :captured_seconds

    def perform
      ProbeJob.captured_seconds = TcpConnection.active_seconds
    end
  end

  class UnboundedProbeJob < ApplicationJob
    self.priority = Priority::Admin::Async
    # No max_execution_time — should not wrap in with_timeout

    cattr_accessor :captured_seconds

    def perform
      UnboundedProbeJob.captured_seconds = TcpConnection.active_seconds
    end
  end

  setup do
    @prior_global = TcpConnection.global_default_seconds
    TcpConnection.global_default_seconds = nil
    Thread.current[TcpConnection::THREAD_LOCAL_KEY] = nil
    ProbeJob.captured_seconds = nil
    UnboundedProbeJob.captured_seconds = nil
  end

  teardown do
    TcpConnection.global_default_seconds = @prior_global
    Thread.current[TcpConnection::THREAD_LOCAL_KEY] = nil
  end

  test "around_perform wraps in TcpConnection.with_timeout when max_execution_time is set" do
    ProbeJob.perform_now

    # 60s max_execution_time minus 5s headroom = 55s
    assert_equal 55, ProbeJob.captured_seconds
  end

  test "around_perform does NOT wrap when max_execution_time is unset" do
    TcpConnection.global_default_seconds = 600

    UnboundedProbeJob.perform_now

    # No with_timeout wrap → falls back to global default
    assert_equal 600, UnboundedProbeJob.captured_seconds
  end

  test "headroom never produces a non-positive timeout" do
    klass = Class.new(ApplicationJob) do
      self.priority = Priority::Admin::Async
      self.max_execution_time = 1.second # would be 1 - 5 = -4
      cattr_accessor :captured_seconds
      def perform
        self.class.captured_seconds = TcpConnection.active_seconds
      end
    end

    klass.perform_now
    assert_operator klass.captured_seconds, :>=, 1, "must not be 0 or negative"
  end
end
