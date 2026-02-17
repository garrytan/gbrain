require "test_helper"

class PdfHostedFileTest < ActiveSupport::TestCase
  setup do
    CdnUrlService.reset!
    @pdf = PdfHostedFile.create!(
      content_hash: "abc123sha256",
      source_url: "https://example.com/report.pdf",
      s3_key: "pdfs/abc123.pdf"
    )
  end

  teardown do
    CdnUrlService.reset!
  end

  # ─── validations ──────────────────────────────────────────

  test "requires content_hash" do
    pdf = PdfHostedFile.new(source_url: "https://x.com/a.pdf", s3_key: "pdfs/x.pdf")
    assert_not pdf.valid?
    assert pdf.errors[:content_hash].any?
  end

  test "requires source_url" do
    pdf = PdfHostedFile.new(content_hash: "xyz", s3_key: "pdfs/y.pdf")
    assert_not pdf.valid?
    assert pdf.errors[:source_url].any?
  end

  test "requires s3_key" do
    pdf = PdfHostedFile.new(content_hash: "xyz2", source_url: "https://x.com/b.pdf")
    assert_not pdf.valid?
    assert pdf.errors[:s3_key].any?
  end

  test "content_hash must be unique" do
    dupe = PdfHostedFile.new(
      content_hash: @pdf.content_hash,
      source_url: "https://other.com/report.pdf",
      s3_key: "pdfs/other.pdf"
    )
    assert_not dupe.valid?
    assert dupe.errors[:content_hash].any?
  end

  test "s3_key must be unique" do
    dupe = PdfHostedFile.new(
      content_hash: "unique_hash",
      source_url: "https://other.com/report.pdf",
      s3_key: @pdf.s3_key
    )
    assert_not dupe.valid?
    assert dupe.errors[:s3_key].any?
  end

  # ─── public_url ───────────────────────────────────────────

  test "public_url returns CDN URL when CDN is enabled" do
    CdnUrlService.stubs(:enabled?).returns(true)
    CdnUrlService.stubs(:url).with("pdfs/abc123.pdf").returns("https://cdn.example.com/pdfs/abc123.pdf")

    assert_equal "https://cdn.example.com/pdfs/abc123.pdf", @pdf.public_url
  end

  test "public_url falls back to S3 URL when CDN is disabled" do
    CdnUrlService.stubs(:url).returns(nil)
    Rails.application.credentials.stubs(:dig).with(:aws, :bucket).returns("my-bucket")

    assert_equal "https://my-bucket.s3.amazonaws.com/pdfs/abc123.pdf", @pdf.public_url
  end

  # ─── cdn_url ──────────────────────────────────────────────

  test "cdn_url delegates to CdnUrlService.url" do
    CdnUrlService.stubs(:url).with("pdfs/abc123.pdf").returns("https://cdn.example.com/pdfs/abc123.pdf")
    assert_equal "https://cdn.example.com/pdfs/abc123.pdf", @pdf.cdn_url
  end

  test "cdn_url returns nil when CdnUrlService is disabled" do
    CdnUrlService.stubs(:url).returns(nil)
    assert_nil @pdf.cdn_url
  end

  # ─── s3_url ───────────────────────────────────────────────

  test "s3_url returns direct S3 URL" do
    Rails.application.credentials.stubs(:dig).with(:aws, :bucket).returns("my-bucket")
    assert_equal "https://my-bucket.s3.amazonaws.com/pdfs/abc123.pdf", @pdf.s3_url
  end

  test "s3_url returns nil when s3_key is blank" do
    @pdf.s3_key = nil
    assert_nil @pdf.s3_url
  end

  # ─── finders ──────────────────────────────────────────────

  test ".find_by_hash finds by content_hash" do
    found = PdfHostedFile.find_by_hash("abc123sha256")
    assert_equal @pdf, found
  end

  test ".find_by_hash returns nil for unknown hash" do
    assert_nil PdfHostedFile.find_by_hash("nonexistent")
  end

  test ".find_by_source_url finds by source_url" do
    found = PdfHostedFile.find_by_source_url("https://example.com/report.pdf")
    assert_equal @pdf, found
  end

  test ".find_by_source_url returns nil for unknown URL" do
    assert_nil PdfHostedFile.find_by_source_url("https://unknown.com/nope.pdf")
  end
end
