require "test_helper"
require "aws-sdk-s3"

class AwsFastFailTest < ActiveSupport::TestCase
  # Smoke test: the config that prevents 3-minute S3 wedges in parallel
  # test workers is actually in effect. Constructs a fresh client with NO
  # per-client overrides and asserts the SDK's global-to-client config
  # merge propagates Aws.config values. (A cheap Aws.config[:retry_limit]
  # check alone would miss the case where the global is set but the merge
  # is broken — e.g., a future SDK change to plugin ordering.)
  test "Aws::S3::Client construction inherits fast-fail config in test env" do
    client = Aws::S3::Client.new(
      region:            "us-east-1",
      access_key_id:     "test",
      secret_access_key: "test"
    )
    assert_equal 0, client.config.retry_limit,
      "S3 client retry_limit should be 0 in test env (got #{client.config.retry_limit}). " \
      "Without this, a leaked S3 call wedges a parallel worker for ~3min."
    assert_equal 1, client.config.http_open_timeout,
      "S3 client http_open_timeout should be 1s in test env"
    assert_equal 2, client.config.http_read_timeout,
      "S3 client http_read_timeout should be 2s in test env"
  end

  test "Aws.config global also reflects the fast-fail values" do
    # Belt-and-suspenders. If someone moves Aws.config.update out of
    # config/environments/test.rb, this catches it directly.
    assert_equal 0, Aws.config[:retry_limit]
    assert_equal 1, Aws.config[:http_open_timeout]
    assert_equal 2, Aws.config[:http_read_timeout]
  end
end
