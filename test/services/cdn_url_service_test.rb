require "test_helper"

class CdnUrlServiceTest < ActiveSupport::TestCase
  setup do
    CdnUrlService.reset!
  end

  teardown do
    CdnUrlService.reset!
  end

  test ".enabled? returns true when cloudfront_host credential is set" do
    Rails.application.credentials.stubs(:dig).with(:aws, :cloudfront_host).returns("d1234.cloudfront.net")
    CdnUrlService.reset!
    assert CdnUrlService.enabled?
  end

  test ".enabled? returns false when cloudfront_host credential is nil" do
    Rails.application.credentials.stubs(:dig).with(:aws, :cloudfront_host).returns(nil)
    CdnUrlService.reset!
    assert_not CdnUrlService.enabled?
  end

  test ".url returns CDN URL when enabled" do
    Rails.application.credentials.stubs(:dig).with(:aws, :cloudfront_host).returns("d1234.cloudfront.net")
    CdnUrlService.reset!
    assert_equal "https://d1234.cloudfront.net/path/to/file.jpg", CdnUrlService.url("path/to/file.jpg")
  end

  test ".url returns nil when disabled" do
    Rails.application.credentials.stubs(:dig).with(:aws, :cloudfront_host).returns(nil)
    CdnUrlService.reset!
    assert_nil CdnUrlService.url("path/to/file.jpg")
  end

  test ".url returns nil when key is blank" do
    Rails.application.credentials.stubs(:dig).with(:aws, :cloudfront_host).returns("d1234.cloudfront.net")
    CdnUrlService.reset!
    assert_nil CdnUrlService.url(nil)
    assert_nil CdnUrlService.url("")
  end

  test ".host returns the cached credential" do
    Rails.application.credentials.stubs(:dig).with(:aws, :cloudfront_host).returns("cdn.example.com")
    CdnUrlService.reset!
    assert_equal "cdn.example.com", CdnUrlService.host
  end

  test ".reset! clears the cached host" do
    Rails.application.credentials.stubs(:dig).with(:aws, :cloudfront_host).returns("old.cloudfront.net")
    CdnUrlService.reset!
    CdnUrlService.host # cache it

    Rails.application.credentials.stubs(:dig).with(:aws, :cloudfront_host).returns("new.cloudfront.net")
    CdnUrlService.reset!
    assert_equal "new.cloudfront.net", CdnUrlService.host
  end
end
