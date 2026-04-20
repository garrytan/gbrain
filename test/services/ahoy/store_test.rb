require "test_helper"

# Verifies that Ahoy::Store redacts single-use credentials from
# landing_page and referrer before they hit the analytics DB.
#
# Token-bearing routes are discovered at boot from Rails.application.routes
# (any route with a :token path segment), so this suite is property-based:
# it walks the route table, generates a sample URL per :token route, and
# asserts the token is replaced with [REDACTED]. Adding a new :token route
# to routes.rb is automatically covered — no drift.
class Ahoy::StoreTest < ActiveSupport::TestCase
  def scrub(url)
    Ahoy::Store.scrub(url)
  end

  def token_routes
    Rails.application.routes.routes.select { |r| r.path.required_names.include?("token") }
  end

  # Builds a concrete URL from a route's path spec by substituting real-looking
  # values for every :param — `:token` gets a distinctive marker so we can
  # assert it was redacted.
  def sample_url_for(route)
    template = route.path.spec.to_s.sub(/\(\.:format\)\z/, "")
    path = template.gsub(/:(\w+)/) { |m| $1 == "token" ? "s3cret-token-marker" : "placeholder" }
    "https://garryslist.org#{path}"
  end

  test "routes.rb defines at least one :token route" do
    assert token_routes.any?, "expected routes.rb to have at least one :token path — " \
      "if none exist, Ahoy::Store has nothing to redact and this suite is meaningless"
  end

  test "every :token route in routes.rb gets redacted" do
    token_routes.each do |route|
      url = sample_url_for(route)
      scrubbed = scrub(url)
      refute_includes scrubbed, "s3cret-token-marker",
        "token leaked for route #{route.path.spec}: scrub(#{url.inspect}) = #{scrubbed.inspect}"
      assert_includes scrubbed, "[REDACTED]",
        "route #{route.path.spec} did not redact to [REDACTED]: scrub(#{url.inspect}) = #{scrubbed.inspect}"
    end
  end

  test "preserves query string on redacted URLs" do
    url = "https://garryslist.org/auth/magic_link/abc?utm_source=email"
    scrubbed = scrub(url)
    assert_includes scrubbed, "[REDACTED]"
    assert_includes scrubbed, "utm_source=email"
    refute_includes scrubbed, "abc"
  end

  test "preserves non-token segments around the redacted token" do
    # Routes like /review/:token/comments/:id must keep the trailing structure.
    scrubbed = scrub("https://garryslist.org/review/abc123/comments/5")
    assert_equal "https://garryslist.org/review/[REDACTED]/comments/5", scrubbed
  end

  test "leaves non-token paths untouched" do
    [
      "https://garryslist.org/",
      "https://garryslist.org/posts/my-post",
      "https://garryslist.org/events",
      "https://garryslist.org/admin/dashboard",
      "https://garryslist.org/posts?q=foo",
    ].each do |url|
      assert_equal url, scrub(url), "scrub(#{url.inspect}) should be unchanged"
    end
  end

  test "returns original URL on parse failure" do
    garbage = "not a url at all {}[]"
    assert_equal garbage, scrub(garbage)
  end

  test "dropped_payload builds visit warning with landing_page + ua" do
    payload = Ahoy::Store.dropped_payload(:visit, {
      landing_page: "https://garryslist.dev/",
      referrer: nil,
      user_agent: "Mozilla/5.0"
    })
    assert_equal "Ahoy visit dropped: Current.newsroom is nil", payload[:message]
    assert_equal :warning, payload[:level]
    assert_equal :visit, payload[:extra][:kind]
    assert_equal "https://garryslist.dev/", payload[:extra][:landing_page]
    assert_equal "Mozilla/5.0", payload[:extra][:user_agent]
    refute_includes payload[:extra].keys, :referrer, "nil fields should be compacted out"
  end

  test "dropped_payload for event includes event name" do
    payload = Ahoy::Store.dropped_payload(:event, { name: "$view", properties: {} })
    assert_equal "Ahoy event dropped: Current.newsroom is nil", payload[:message]
    assert_equal "$view", payload[:extra][:name]
    assert_equal :event, payload[:extra][:kind]
  end
end
