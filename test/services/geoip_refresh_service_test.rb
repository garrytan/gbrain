require "test_helper"
require "net/http"

class GeoipRefreshServiceTest < ActiveSupport::TestCase
  setup do
    @service = GeoipRefreshService.new
    @original_mmdb_path = GeoipRefreshService::MMDB_PATH
    @tmp_dir = Dir.mktmpdir("geoip_test")
    @tmp_mmdb_path = Pathname.new(File.join(@tmp_dir, "GeoLite2-City.mmdb"))

    # Override MMDB_PATH to use temp directory
    GeoipRefreshService.send(:remove_const, :MMDB_PATH)
    GeoipRefreshService.const_set(:MMDB_PATH, @tmp_mmdb_path)

    GeoipService.reset!
  end

  teardown do
    GeoipRefreshService.send(:remove_const, :MMDB_PATH)
    GeoipRefreshService.const_set(:MMDB_PATH, @original_mmdb_path)
    FileUtils.rm_rf(@tmp_dir)
    GeoipService.reset!
  end

  # --- download_from_cache! ---

  test "download_from_cache! writes .mmdb from CloudFront and resets GeoipService" do
    CdnUrlService.stubs(:url).with(GeoipRefreshService::S3_KEY).returns("https://cdn.example.com/geoip/GeoLite2-City.mmdb")

    # Stub download_streaming to simulate writing the file
    @service.stubs(:download_streaming).with("https://cdn.example.com/geoip/GeoLite2-City.mmdb", @tmp_mmdb_path).returns(true).then.with do |_url, path|
      File.write(path, "fake mmdb data")
      true
    end
    # Use a block to write the file when download_streaming is called
    @service.define_singleton_method(:download_streaming) do |_url, path, **_opts|
      File.write(path, "fake mmdb data")
      true
    end

    result = @service.download_from_cache!

    assert result
    assert File.exist?(@tmp_mmdb_path)
    assert_equal "fake mmdb data", File.read(@tmp_mmdb_path)
  end

  test "download_from_cache! raises when CDN not configured" do
    CdnUrlService.stubs(:url).with(GeoipRefreshService::S3_KEY).returns(nil)

    error = assert_raises(RuntimeError) { @service.download_from_cache! }
    assert_match(/CloudFront not configured/, error.message)
  end

  test "download_from_cache! raises when download fails" do
    CdnUrlService.stubs(:url).with(GeoipRefreshService::S3_KEY).returns("https://cdn.example.com/geoip/GeoLite2-City.mmdb")

    @service.define_singleton_method(:download_streaming) do |_url, _path, **_opts|
      raise "HTTP 404 downloading cdn.example.com/geoip/GeoLite2-City.mmdb"
    end

    error = assert_raises(RuntimeError) { @service.download_from_cache! }
    assert_match(/HTTP 404/, error.message)
  end

  # --- download_from_maxmind! ---

  test "download_from_maxmind! downloads, extracts .mmdb, and resets GeoipService" do
    Rails.application.credentials.stubs(:dig).with(:maxmind, :license_key).returns("test_key")
    Rails.application.credentials.stubs(:dig).with(:aws, :region).returns("us-west-2")
    Rails.application.credentials.stubs(:dig).with(:aws, :access_key_id).returns("key")
    Rails.application.credentials.stubs(:dig).with(:aws, :secret_access_key).returns("secret")
    Rails.application.credentials.stubs(:dig).with(:aws, :bucket).returns("bucket")
    Rails.application.credentials.stubs(:dig).with(:aws, :cloudfront_host).returns("cdn.example.com")

    mmdb_path = @tmp_mmdb_path
    # Stub download_streaming to write a fake tar.gz
    @service.define_singleton_method(:download_streaming) do |_url, path, **_opts|
      File.write(path, "fake tar content")
      true
    end

    # Stub system() for tar extraction — simulate writing the .mmdb
    @service.stubs(:system).with { |*_args| true }.returns(true)
    # Actually write the .mmdb so the existence check passes
    @service.stubs(:system).with do |*args|
      File.write(mmdb_path, "extracted mmdb data")
      true
    end

    result = @service.download_from_maxmind!
    assert result
    assert File.exist?(@tmp_mmdb_path)
  end

  test "download_from_maxmind! raises without license key" do
    Rails.application.credentials.stubs(:dig).with(:maxmind, :license_key).returns(nil)

    error = assert_raises(RuntimeError) { @service.download_from_maxmind! }
    assert_match(/license key/, error.message)
  end

  test "download_from_maxmind! raises on download failure" do
    Rails.application.credentials.stubs(:dig).with(:maxmind, :license_key).returns("test_key")

    @service.define_singleton_method(:download_streaming) do |_url, _path, **_opts|
      raise "HTTP 403 downloading download.maxmind.com"
    end

    error = assert_raises(RuntimeError) { @service.download_from_maxmind! }
    assert_match(/HTTP 403/, error.message)
  end

  test "download_from_maxmind! raises when .mmdb not found after extraction" do
    Rails.application.credentials.stubs(:dig).with(:maxmind, :license_key).returns("test_key")
    Rails.application.credentials.stubs(:dig).with(:aws, :region).returns("us-west-2")
    Rails.application.credentials.stubs(:dig).with(:aws, :access_key_id).returns("key")
    Rails.application.credentials.stubs(:dig).with(:aws, :secret_access_key).returns("secret")
    Rails.application.credentials.stubs(:dig).with(:aws, :bucket).returns("bucket")
    Rails.application.credentials.stubs(:dig).with(:aws, :cloudfront_host).returns("cdn.example.com")

    # download_streaming writes the tar but extraction produces no .mmdb
    @service.define_singleton_method(:download_streaming) do |_url, path, **_opts|
      File.write(path, "fake tar content")
      true
    end
    @service.stubs(:system).returns(true) # tar "succeeds" but no .mmdb created

    error = assert_raises(RuntimeError) { @service.download_from_maxmind! }
    assert_match(/\.mmdb file not found/, error.message)
  end

  # --- upload_to_s3! ---

  test "upload_to_s3! uploads .mmdb to correct S3 key and returns CDN URL" do
    File.write(@tmp_mmdb_path, "fake mmdb data")

    mock_s3 = mock("s3_client")
    mock_s3.expects(:put_object).with(
      bucket: "test-bucket",
      key: "geoip/GeoLite2-City.mmdb",
      body: instance_of(File),
      content_type: "application/octet-stream"
    )
    @service.stubs(:s3_client).returns(mock_s3)
    @service.stubs(:bucket).returns("test-bucket")
    CdnUrlService.stubs(:url).with(GeoipRefreshService::S3_KEY).returns("https://cdn.example.com/geoip/GeoLite2-City.mmdb")

    result = @service.upload_to_s3!
    assert_equal "https://cdn.example.com/geoip/GeoLite2-City.mmdb", result
  end

  test "upload_to_s3! raises when no local .mmdb file exists" do
    File.delete(@tmp_mmdb_path) if File.exist?(@tmp_mmdb_path)

    error = assert_raises(RuntimeError) { @service.upload_to_s3! }
    assert_match(/No local .mmdb/, error.message)
  end

  # --- download! (fallback chain) ---

  test "download! returns :cache when S3 download succeeds" do
    @service.expects(:download_from_cache!).once.returns(true)
    @service.expects(:download_from_maxmind!).never

    result = @service.download!
    assert_equal :cache, result
  end

  test "download! falls back to MaxMind when S3 fails and returns :maxmind" do
    @service.expects(:download_from_cache!).once.raises(RuntimeError, "HTTP 404")
    @service.expects(:download_from_maxmind!).once.returns(true)

    result = @service.download!
    assert_equal :maxmind, result
  end

  test "download! raises when both S3 and MaxMind fail" do
    @service.expects(:download_from_cache!).once.raises(RuntimeError, "S3 down")
    @service.expects(:download_from_maxmind!).once.raises(RuntimeError, "MaxMind down")

    error = assert_raises(RuntimeError) { @service.download! }
    assert_match(/MaxMind down/, error.message)
  end

  # --- download_streaming (HTTP behavior) ---

  test "download_streaming writes file on successful HTTP response" do
    dest_path = File.join(@tmp_dir, "test_download.bin")
    body_content = "streaming binary content"

    # Create a real-ish response that passes case/when checks
    success_response = Net::HTTPOK.new("1.1", "200", "OK")
    success_response.define_singleton_method(:read_body) { |&block| block.call(body_content) }

    http = stub("http")
    http.stubs(:request).yields(success_response)
    Net::HTTP.stubs(:start).yields(http)

    @service.send(:download_streaming, "https://example.com/file.bin", dest_path)

    assert File.exist?(dest_path)
    assert_equal body_content, File.read(dest_path)
  end

  test "download_streaming follows HTTP redirects" do
    dest_path = File.join(@tmp_dir, "test_redirect.bin")
    body_content = "final content"

    # Redirect response
    redirect_response = Net::HTTPFound.new("1.1", "302", "Found")
    redirect_response["location"] = "https://cdn2.example.com/file.bin"

    # Success response
    success_response = Net::HTTPOK.new("1.1", "200", "OK")
    success_response.define_singleton_method(:read_body) { |&block| block.call(body_content) }

    http_redirect = stub("http_redirect")
    http_redirect.stubs(:request).yields(redirect_response)

    http_success = stub("http_success")
    http_success.stubs(:request).yields(success_response)

    # First call (example.com) → redirect, second call (cdn2.example.com) → success
    Net::HTTP.stubs(:start).with { |host, *| host == "example.com" }.yields(http_redirect)
    Net::HTTP.stubs(:start).with { |host, *| host == "cdn2.example.com" }.yields(http_success)

    @service.send(:download_streaming, "https://example.com/file.bin", dest_path)

    assert File.exist?(dest_path)
    assert_equal body_content, File.read(dest_path)
  end

  test "download_streaming raises on HTTP error" do
    dest_path = File.join(@tmp_dir, "test_error.bin")

    error_response = Net::HTTPForbidden.new("1.1", "403", "Forbidden")

    http = stub("http")
    http.stubs(:request).yields(error_response)
    Net::HTTP.stubs(:start).yields(http)

    error = assert_raises(RuntimeError) do
      @service.send(:download_streaming, "https://example.com/file.bin", dest_path)
    end
    assert_match(/HTTP 403/, error.message)
  end

  test "download_streaming raises on too many redirects" do
    dest_path = File.join(@tmp_dir, "test_redirect_loop.bin")

    redirect_response = Net::HTTPFound.new("1.1", "302", "Found")
    redirect_response["location"] = "https://example.com/file.bin"

    http = stub("http")
    http.stubs(:request).yields(redirect_response)
    Net::HTTP.stubs(:start).yields(http)

    error = assert_raises(RuntimeError) do
      @service.send(:download_streaming, "https://example.com/file.bin", dest_path)
    end
    assert_match(/Too many redirects/, error.message)
  end
end
