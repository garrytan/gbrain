# Skip SSO token resolution when Rails has its own AWS credentials.
#
# The AWS Ruby SDK reads ~/.aws/config on boot. If the default profile
# has `sso_session`, the SDK tries to refresh the SSO token — even when
# explicit access_key_id/secret_access_key are provided via storage.yml.
# An expired `aws sso login` token then prevents Rails from booting
# entirely (can't run migrations, tests, console, anything).
#
# Fix: point AWS_CONFIG_FILE at /dev/null so the SDK never sees the
# SSO session config. Rails credentials provide everything we need.
if ENV["AWS_CONFIG_FILE"].blank? && !Rails.env.production?
  ENV["AWS_CONFIG_FILE"] = "/dev/null"
end
