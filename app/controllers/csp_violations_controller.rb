class CspViolationsController < ApplicationController
  skip_before_action :verify_authenticity_token
  skip_before_action :require_invite_or_login
  allow_unauthenticated_access

  # POST /csp-violations
  # Receives CSP violation reports from the browser and logs them.
  # Read at most 10KB to limit memory usage. Rack::Attack rate-limits (10/min/IP)
  # but does not cap body size — this read limit is the actual protection.
  def create
    report = begin
      JSON.parse(request.body.read(10_240).to_s)
    rescue JSON::ParserError
      {}
    end

    violation = report.is_a?(Hash) ? (report["csp-report"] || report) : {}
    if violation.is_a?(Hash)
      log_fields = redact_urls(violation.slice("document-uri", "violated-directive", "blocked-uri", "source-file", "line-number"))
      Rails.logger.info("[CSP Violation] #{log_fields.to_json}")
    else
      Rails.logger.info("[CSP Violation] #{violation.to_json}")
    end

    if violation.is_a?(Hash) && violation["violated-directive"].present? && !extension_noise?(violation)
      Sentry.capture_message(
        "[CSP Violation] #{violation['violated-directive']}",
        level: :warning,
        extra: redact_urls(violation.slice("document-uri", "violated-directive", "blocked-uri", "source-file", "line-number"))
      )
    end

    head :no_content
  end

  private

  def extension_noise?(violation)
    blocked = violation["blocked-uri"].to_s
    blocked.start_with?("chrome-extension://", "moz-extension://", "safari-extension://", "safari-web-extension://")
  end

  # Strip path/query from URLs that may contain tokens (magic links, RSVP, etc.)
  def redact_urls(fields)
    %w[document-uri source-file].each do |key|
      next unless fields[key].present?
      uri = URI.parse(fields[key])
      if uri.path
        fields[key] = "#{uri.scheme}://#{uri.host}#{uri.path.gsub(/\/[a-zA-Z0-9_-]{20,}/, '/[REDACTED]')}"
      else
        fields[key] = "#{uri.scheme}:#{uri.opaque&.truncate(50)}"
      end
    rescue URI::InvalidURIError
      fields[key] = "[invalid-uri]"
    end
    fields
  end
end
