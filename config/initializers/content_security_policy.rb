# Be sure to restart your server when you modify this file.

# Define an application-wide content security policy.
# See the Securing Rails Applications Guide for more information:
# https://guides.rubyonrails.org/security.html#content-security-policy-header

Rails.application.configure do
  config.content_security_policy do |policy|
    policy.default_src :self
    policy.font_src    :self, "https://fonts.gstatic.com"
    policy.style_src   :self, :unsafe_inline, "https://fonts.googleapis.com"
    # PostHog's SDK injects inline scripts at runtime (dead-click autocapture).
    # These will trigger CSP violations, but the feature is non-critical and
    # the hash changes with every SDK update, so we don't try to allowlist it.
    policy.script_src  :self, "https://platform.twitter.com", "https://maps.googleapis.com", "https://us.posthog.com"
    policy.frame_src   :self, "https://www.youtube.com", "https://platform.twitter.com"
    policy.img_src     :self, :data, :blob, :https
    policy.media_src   :self, "https://dm2nowkhw0ff4.cloudfront.net", "https://*.s3.amazonaws.com"
    policy.connect_src :self, "https://us.posthog.com", "https://*.ingest.us.sentry.io"
    policy.object_src  :none

    # Send CSP violation reports to our logging endpoint
    policy.report_uri "/csp-violations"
  end

  # Generate nonces for inline script tags (used via content_security_policy_nonce helper).
  # Uses SecureRandom per request — session.id can be nil/empty before session is initialized.
  config.content_security_policy_nonce_generator = ->(request) { SecureRandom.base36(16) }
  config.content_security_policy_nonce_directives = %w[script-src]

  # Report-only mode: log violations without blocking anything.
  # Monitor /csp-violations logs for 24h, then flip to enforced (false).
  config.content_security_policy_report_only = true
end
