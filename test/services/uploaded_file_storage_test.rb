require "test_helper"

class UploadedFileStorageTest < ActiveSupport::TestCase
  setup { @store = UploadedFileStorage.new }

  test "stores an allowed image as an ActiveStorage blob and returns a URL" do
    assert_difference -> { ActiveStorage::Blob.count }, 1 do
      url = @store.store(StringIO.new("pngbytes"), content_type: "image/png", filename: "Acme Logo.png")
      assert url.present?
      assert_match(%r{\Ahttps?://|\A/}, url, "expected an absolute URL or a root-relative path")
    end
    blob = ActiveStorage::Blob.last
    assert_equal "image/png", blob.content_type
    assert_equal "acme-logo.png", blob.filename.to_s
  end

  test "the stored bytes survive a re-read (durable, not echoed input)" do
    @store.store(StringIO.new("realbytes"), content_type: "image/webp")
    assert_equal "realbytes", ActiveStorage::Blob.last.download
  end

  test "returns a durable CDN URL (or a Rails blob path when no CDN host)" do
    url = @store.store(StringIO.new("x"), content_type: "image/png")
    if CdnUrlService.enabled?
      assert url.start_with?("https://#{CdnUrlService.host}/"), "expected a CloudFront URL, got #{url}"
    else
      assert url.start_with?("/"), "expected a root-relative Rails blob path, got #{url}"
    end
  end

  test "rejects disallowed content types" do
    assert_raises(UploadedFileStorage::InvalidUpload) do
      @store.store(StringIO.new("x"), content_type: "application/pdf")
    end
  end

  test "rejects empty and oversized files" do
    assert_raises(UploadedFileStorage::InvalidUpload) do
      @store.store(StringIO.new(""), content_type: "image/png")
    end
    big = "x" * (UploadedFileStorage::MAX_BYTES + 1)
    assert_raises(UploadedFileStorage::InvalidUpload) do
      @store.store(StringIO.new(big), content_type: "image/png")
    end
  end
end
