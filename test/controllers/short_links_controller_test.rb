require "test_helper"

class ShortLinksControllerTest < ActionDispatch::IntegrationTest
  # Integration tests simulate the redirect by setting the Host header to match
  # the short URL domain. In test env, AppConstants.short_url_host = "short.test".

  test "redirects to original URL for valid code" do
    sl = short_links(:post_link)
    get "/#{sl.code}", headers: { "Host" => "short.test" }

    assert_redirected_to sl.original_url
    assert_response :found
  end

  test "redirects to homepage for unknown code" do
    get "/zzzz9999", headers: { "Host" => "short.test" }

    assert_redirected_to "https://#{AppConstants.site_host}"
  end

  test "enqueues RecordLinkClickJob on redirect" do
    sl = short_links(:post_link)
    token = ClickAttribution.encode(1, 2)

    assert_enqueued_with(job: RecordLinkClickJob) do
      get "/#{sl.code}?c=#{token}", headers: { "Host" => "short.test" }
    end

    assert_redirected_to sl.original_url
  end

  test "redirects even without attribution token" do
    sl = short_links(:apply_link)
    get "/#{sl.code}", headers: { "Host" => "short.test" }

    assert_redirected_to sl.original_url
  end

  test "redirects even with invalid attribution token" do
    sl = short_links(:post_link)
    get "/#{sl.code}?c=invalid_token", headers: { "Host" => "short.test" }

    assert_redirected_to sl.original_url
  end

  test "root redirects to main site" do
    get "/", headers: { "Host" => "short.test" }

    assert_redirected_to "https://#{AppConstants.site_host}"
  end

  test "does not match on main domain" do
    sl = short_links(:post_link)
    get "/#{sl.code}", headers: { "Host" => "localhost" }

    # Should NOT match the short link route — falls through to other routes
    assert_response :not_found
  end
end
