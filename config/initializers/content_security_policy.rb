# Be sure to restart your server when you modify this file.

# Define an application-wide content security policy.
# See the Securing Rails Applications Guide for more information:
# https://guides.rubyonrails.org/security.html#content-security-policy-header

Rails.application.configure do
  config.content_security_policy do |policy|
    policy.default_src :self
    policy.font_src    :self, "https://fonts.gstatic.com"
    policy.style_src   :self, :unsafe_inline, "https://fonts.googleapis.com"
    policy.script_src  :self, :unsafe_inline, "https://platform.twitter.com", "https://us.i.posthog.com", "https://us-assets.i.posthog.com", "https://maps.googleapis.com"
    policy.frame_src   "https://www.youtube.com", "https://platform.twitter.com"
    policy.img_src     :self, :data, :blob, :https
    policy.media_src   :self, "https://dm2nowkhw0ff4.cloudfront.net", "https://*.s3.amazonaws.com"
    policy.connect_src :self, "https://us.i.posthog.com", "https://us-assets.i.posthog.com"
    policy.object_src  :none

    # Send CSP violation reports to our logging endpoint
    policy.report_uri "/csp-violations"
  end

  # Report violations without enforcing the policy.
  config.content_security_policy_report_only = true
end
