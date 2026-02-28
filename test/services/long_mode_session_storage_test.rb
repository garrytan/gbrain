require "test_helper"

class LongModeSessionStorageTest < ActiveSupport::TestCase
  setup do
    LongModeSessionStorage.instance_variable_set(:@s3_client, nil)
    @tmp_dir = Dir.mktmpdir("long_mode_test")
    @original_local_dir = LongModeSessionStorage::LOCAL_DIR
    # Point local saves to temp dir
    LongModeSessionStorage.send(:remove_const, :LOCAL_DIR)
    LongModeSessionStorage.const_set(:LOCAL_DIR, @tmp_dir)
  end

  teardown do
    FileUtils.remove_entry(@tmp_dir) if Dir.exist?(@tmp_dir)
    LongModeSessionStorage.send(:remove_const, :LOCAL_DIR)
    LongModeSessionStorage.const_set(:LOCAL_DIR, @original_local_dir)
  end

  test "upload with hash stores JSON to S3 and locally" do
    mock_client = mock("s3_client")
    mock_client.expects(:put_object).once.with(
      has_entries(bucket: "test-bucket", content_type: "application/json")
    )
    LongModeSessionStorage.stubs(:s3_client).returns(mock_client)
    LongModeSessionStorage.stubs(:bucket).returns("test-bucket")
    CdnUrlService.stubs(:url).returns("https://cdn.example.com/test")

    session = {
      username: "garrytan",
      branch: "garrytan/feature-x",
      task_description: "Add notification preferences",
      decisions: [{ type: "architecture", chosen: "new model" }]
    }

    result = LongModeSessionStorage.upload(session)

    assert_match %r{long-mode-session-history/garrytan_feature-x/}, result[:s3_key]
    assert_match(/_garrytan\.json$/, result[:s3_key])
    assert_equal "https://cdn.example.com/test", result[:s3_url]
    assert result[:local_path].start_with?(@tmp_dir)
    assert File.exist?(result[:local_path])

    saved = JSON.parse(File.read(result[:local_path]))
    assert_equal "garrytan", saved["username"]
    assert_equal "Add notification preferences", saved["task_description"]
  end

  test "upload with file path reads and uploads existing JSON" do
    mock_client = mock("s3_client")
    mock_client.expects(:put_object).once
    LongModeSessionStorage.stubs(:s3_client).returns(mock_client)
    LongModeSessionStorage.stubs(:bucket).returns("test-bucket")
    CdnUrlService.stubs(:url).returns("https://cdn.example.com/test")

    session = { "username" => "garrytan", "branch" => "garrytan/feature-y" }
    file_path = File.join(@tmp_dir, "input.json")
    File.write(file_path, JSON.pretty_generate(session))

    result = LongModeSessionStorage.upload(file_path)

    assert result[:s3_key].present?
    assert result[:local_path].present?
    assert_nil result[:error]
  end

  test "upload rescues S3 errors and still saves locally" do
    mock_client = mock("s3_client")
    mock_client.expects(:put_object).raises(Aws::S3::Errors::ServiceError.new(nil, "boom"))
    LongModeSessionStorage.stubs(:s3_client).returns(mock_client)
    LongModeSessionStorage.stubs(:bucket).returns("test-bucket")

    session = { username: "garrytan", branch: "garrytan/broken" }
    result = LongModeSessionStorage.upload(session)

    assert_nil result[:s3_key]
    assert_match(/boom/, result[:error])
    assert result[:local_path].present?
    assert File.exist?(result[:local_path])
  end

  test "upload handles missing branch gracefully" do
    mock_client = mock("s3_client")
    mock_client.expects(:put_object).once
    LongModeSessionStorage.stubs(:s3_client).returns(mock_client)
    LongModeSessionStorage.stubs(:bucket).returns("test-bucket")
    LongModeSessionStorage.stubs(:current_branch).returns("main")
    CdnUrlService.stubs(:url).returns("https://cdn.example.com/test")

    session = { username: "garrytan" }
    result = LongModeSessionStorage.upload(session)

    assert_match %r{long-mode-session-history/main/}, result[:s3_key]
  end

  test "list returns sorted JSON keys for branch" do
    mock_client = mock("s3_client")
    mock_resp = OpenStruct.new(contents: [
      OpenStruct.new(key: "long-mode-session-history/garrytan_feature/2026-02-28_143200_garrytan.json"),
      OpenStruct.new(key: "long-mode-session-history/garrytan_feature/2026-02-27_100000_garrytan.json")
    ])
    mock_client.stubs(:list_objects_v2).returns(mock_resp)
    LongModeSessionStorage.stubs(:s3_client).returns(mock_client)
    LongModeSessionStorage.stubs(:bucket).returns("test-bucket")

    keys = LongModeSessionStorage.list("garrytan/feature")
    assert_equal 2, keys.count
    assert_equal "long-mode-session-history/garrytan_feature/2026-02-27_100000_garrytan.json", keys.first
  end

  test "sanitize_branch strips special characters" do
    assert_equal "garrytan_feature-x", LongModeSessionStorage.sanitize_branch("garrytan/feature-x")
    assert_equal "main", LongModeSessionStorage.sanitize_branch("main")
  end

  test "local save creates directory and writes valid JSON" do
    mock_client = mock("s3_client")
    mock_client.expects(:put_object).once
    LongModeSessionStorage.stubs(:s3_client).returns(mock_client)
    LongModeSessionStorage.stubs(:bucket).returns("test-bucket")
    CdnUrlService.stubs(:url).returns("https://cdn.example.com/test")

    session = {
      username: "garrytan",
      branch: "garrytan/test-local",
      decisions: [{ type: "architecture", chosen: "option A" }],
      test_results: { bin_test_lane: { passed: 100, failed: 0 } }
    }

    result = LongModeSessionStorage.upload(session)

    assert File.exist?(result[:local_path])
    assert_match(/long-mode-garrytan-.*-garrytan_test-local\.json/, File.basename(result[:local_path]))

    parsed = JSON.parse(File.read(result[:local_path]))
    assert_equal "option A", parsed["decisions"].first["chosen"]
    assert_equal 100, parsed["test_results"]["bin_test_lane"]["passed"]
  end
end
