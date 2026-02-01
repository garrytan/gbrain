require "test_helper"

class VerboseLoggingTest < ActiveSupport::TestCase
  class TestService
    include VerboseLogging

    def initialize(verbose: false)
      self.verbose_logging = verbose
    end

    def process_with_indent
      log "Starting"
      indent do
        log "Step 1"
        indent do
          log "Step 1.1"
        end
        log "Step 2"
      end
      log "Done"
    end
  end

  test "log outputs nothing when verbose_logging is false" do
    service = TestService.new(verbose: false)

    assert_output("") do
      service.log("test message")
    end
  end

  test "log outputs message when verbose_logging is true" do
    service = TestService.new(verbose: true)

    assert_output("test message\n") do
      service.log("test message")
    end
  end

  test "indent increases indent level" do
    service = TestService.new(verbose: true)

    output = capture_io do
      service.process_with_indent
    end.first

    assert_includes output, "Starting"
    assert_includes output, "  Step 1"
    assert_includes output, "    Step 1.1"
    assert_includes output, "  Step 2"
    assert_includes output, "Done"
  end

  test "indent restores indent level after block" do
    service = TestService.new(verbose: true)

    output = capture_io do
      service.log "Before"
      service.indent do
        service.log "Inside"
      end
      service.log "After"
    end.first

    lines = output.lines.map(&:chomp)
    assert_equal "Before", lines[0]
    assert_equal "  Inside", lines[1]
    assert_equal "After", lines[2]
  end

  test "indent level is thread-safe" do
    results = []

    threads = 3.times.map do |i|
      Thread.new do
        service = TestService.new(verbose: true)
        service.indent do
          results << [i, service.log_indent_level]
          sleep 0.01
        end
        results << [i, service.log_indent_level]
      end
    end

    threads.each(&:join)

    # Each thread should have indent level 1 inside block and 0 outside
    inside_levels = results.select { |_, level| level == 1 }
    outside_levels = results.select { |_, level| level == 0 }

    assert_equal 3, inside_levels.count
    assert_equal 3, outside_levels.count
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # FILE LOGGING TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "setup_file_logging creates file and writes header" do
    service = TestService.new(verbose: true)
    temp_path = Rails.root.join("tmp/test_verbose_#{SecureRandom.hex(4)}.log")

    begin
      service.setup_file_logging(temp_path)

      assert File.exist?(temp_path), "Should create log file"

      service.teardown_file_logging

      content = File.read(temp_path)
      assert_includes content, "Log started"
      assert_includes content, "Log ended"
    ensure
      File.delete(temp_path) if File.exist?(temp_path)
    end
  end

  test "log writes to file when file logging is active" do
    service = TestService.new(verbose: true)
    temp_path = Rails.root.join("tmp/test_verbose_#{SecureRandom.hex(4)}.log")

    begin
      service.setup_file_logging(temp_path)
      service.log("Test file message")
      service.teardown_file_logging

      content = File.read(temp_path)
      assert_includes content, "Test file message"
    ensure
      File.delete(temp_path) if File.exist?(temp_path)
    end
  end

  test "log_file_path returns current log path" do
    service = TestService.new(verbose: true)
    temp_path = Rails.root.join("tmp/test_verbose_#{SecureRandom.hex(4)}.log")

    begin
      service.setup_file_logging(temp_path)
      assert_equal temp_path.to_s, service.log_file_path
      service.teardown_file_logging
    ensure
      File.delete(temp_path) if File.exist?(temp_path)
    end
  end

  test "enable_verbose_logging! and disable_verbose_logging!" do
    service = TestService.new(verbose: false)

    assert_not service.verbose_logging

    service.enable_verbose_logging!
    assert service.verbose_logging

    service.disable_verbose_logging!
    assert_not service.verbose_logging
  end
end
