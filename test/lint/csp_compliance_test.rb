# frozen_string_literal: true

require "test_helper"

class CspComplianceTest < ActiveSupport::TestCase
  # Inline event handlers are blocked by CSP when script-src omits 'unsafe-inline'.
  # These can't be nonced — the only fix is to move logic to data-attribute listeners.
  INLINE_HANDLER_RE = /\bon(click|change|submit|mouseover|mouseout|mouseenter|mouseleave|error|load|focus|blur|keydown|keyup|keypress|input|resize|scroll)\s*=/i

  # javascript: URLs are also blocked by CSP without 'unsafe-inline'.
  JAVASCRIPT_URL_RE = /href\s*=\s*["']javascript:/i

  test "no inline event handlers in ERB templates" do
    violations = scan_erb_files(INLINE_HANDLER_RE)

    assert violations.empty?,
      "Inline event handlers are blocked by CSP (use data-attribute listeners instead):\n#{violations.join("\n")}"
  end

  test "no javascript: URLs in ERB templates" do
    violations = scan_erb_files(JAVASCRIPT_URL_RE)

    assert violations.empty?,
      "javascript: URLs are blocked by CSP:\n#{violations.join("\n")}"
  end

  private

  def scan_erb_files(pattern)
    Dir.glob(Rails.root.join("app/views/**/*.erb")).flat_map do |file|
      File.readlines(file).filter_map.with_index do |line, i|
        next if line.match?(/^\s*(#|\/\/|<%#)/) # skip comments

        "#{relative(file)}:#{i + 1}: #{line.strip}" if line.match?(pattern)
      end
    end
  end

  def relative(path)
    Pathname.new(path).relative_path_from(Rails.root).to_s
  end
end
