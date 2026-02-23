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

    violation = report["csp-report"] || report
    Rails.logger.info("[CSP Violation] #{violation.to_json}")

    head :no_content
  end
end
