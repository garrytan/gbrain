require "test_helper"

class PdfCardRendererTest < ActiveSupport::TestCase
  # ─────────────────────────────────────────────────────────
  # render (from ContentSource)
  # ─────────────────────────────────────────────────────────

  test "render returns empty for nil source" do
    result = PdfCardRenderer.render(nil)

    assert_equal "", result
  end

  test "render creates card with title" do
    source = ContentSource.create!(
      source_url: "https://example.com/report.pdf",
      source_type: :pdf_document,
      title: "Annual Budget Report 2025",
      crawl_status: :crawl_complete
    )

    result = PdfCardRenderer.render(source)

    assert_includes result, "Annual Budget Report 2025"
    assert_includes result, "<figure"
    assert_includes result, "<a href="
  ensure
    source&.destroy
  end

  test "render uses default title when source has no title" do
    source = ContentSource.create!(
      source_url: "https://example.com/untitled.pdf",
      source_type: :pdf_document,
      title: nil,
      crawl_status: :crawl_complete
    )

    result = PdfCardRenderer.render(source)

    assert_includes result, "PDF Document"
  ensure
    source&.destroy
  end

  test "render includes page count" do
    source = ContentSource.create!(
      source_url: "https://example.com/big-report.pdf",
      source_type: :pdf_document,
      title: "Big Report",
      pdf_page_count: 42,
      crawl_status: :crawl_complete
    )

    result = PdfCardRenderer.render(source)

    assert_includes result, "42 pages"
  ensure
    source&.destroy
  end

  test "render includes word count when over 1000" do
    source = ContentSource.create!(
      source_url: "https://example.com/long-doc.pdf",
      source_type: :pdf_document,
      title: "Long Document",
      word_count: 25000,
      crawl_status: :crawl_complete
    )

    result = PdfCardRenderer.render(source)

    assert_includes result, "25.0k words"
  ensure
    source&.destroy
  end

  test "render omits word count when under 1000" do
    source = ContentSource.create!(
      source_url: "https://example.com/short-doc.pdf",
      source_type: :pdf_document,
      title: "Short Document",
      word_count: 500,
      crawl_status: :crawl_complete
    )

    result = PdfCardRenderer.render(source)

    refute_includes result, "words"
  ensure
    source&.destroy
  end

  test "render includes source domain" do
    source = ContentSource.create!(
      source_url: "https://senate.gov/reports/2025/budget.pdf",
      source_type: :pdf_document,
      title: "Senate Budget",
      crawl_status: :crawl_complete
    )

    result = PdfCardRenderer.render(source)

    assert_includes result, "senate.gov"
  ensure
    source&.destroy
  end

  test "render strips www from domain" do
    source = ContentSource.create!(
      source_url: "https://www.example.com/doc.pdf",
      source_type: :pdf_document,
      title: "Example Doc",
      crawl_status: :crawl_complete
    )

    result = PdfCardRenderer.render(source)

    assert_includes result, "example.com"
    refute_includes result, "www.example.com"
  ensure
    source&.destroy
  end

  test "render includes PDF icon" do
    source = ContentSource.create!(
      source_url: "https://example.com/doc.pdf",
      source_type: :pdf_document,
      title: "Test Doc",
      crawl_status: :crawl_complete
    )

    result = PdfCardRenderer.render(source)

    assert_includes result, "<svg"
    assert_includes result, "text-red-600"  # PDF icon color
  ensure
    source&.destroy
  end

  test "render escapes title for XSS" do
    source = ContentSource.create!(
      source_url: "https://example.com/xss.pdf",
      source_type: :pdf_document,
      title: '<script>alert("xss")</script>',
      crawl_status: :crawl_complete
    )

    result = PdfCardRenderer.render(source)

    refute_includes result, '<script>'
    assert_includes result, "&lt;script&gt;"
  ensure
    source&.destroy
  end

  test "render includes all metadata with separators" do
    source = ContentSource.create!(
      source_url: "https://city.gov/budget.pdf",
      source_type: :pdf_document,
      title: "City Budget Report",
      pdf_page_count: 24,
      word_count: 15000,
      crawl_status: :crawl_complete
    )

    result = PdfCardRenderer.render(source)

    assert_includes result, "City Budget Report"
    assert_includes result, "24 pages"
    assert_includes result, "15.0k words"
    assert_includes result, "city.gov"
    assert_includes result, "·"  # Separator
  ensure
    source&.destroy
  end

  # ─────────────────────────────────────────────────────────
  # render_from_url (fallback)
  # ─────────────────────────────────────────────────────────

  test "render_from_url finds existing ContentSource" do
    source = ContentSource.create!(
      source_url: "https://example.com/existing.pdf",
      source_type: :pdf_document,
      title: "Existing PDF",
      pdf_page_count: 10,
      crawl_status: :crawl_complete
    )

    result = PdfCardRenderer.render_from_url("https://example.com/existing.pdf")

    assert_includes result, "Existing PDF"
    assert_includes result, "10 pages"
  ensure
    source&.destroy
  end

  test "render_from_url creates fallback card for unknown URL" do
    result = PdfCardRenderer.render_from_url("https://unknown.com/new-document.pdf")

    assert_includes result, "PDF Document"  # Default title
    assert_includes result, "unknown.com"
    assert_includes result, 'href="https://unknown.com/new-document.pdf"'
  end

  # ─────────────────────────────────────────────────────────
  # render_fallback_card
  # ─────────────────────────────────────────────────────────

  test "render_fallback_card creates basic card" do
    result = PdfCardRenderer.send(:render_fallback_card, "https://docs.example.com/manual.pdf")

    assert_includes result, "<figure"
    assert_includes result, "PDF Document"
    assert_includes result, "docs.example.com"
    assert_includes result, 'href="https://docs.example.com/manual.pdf"'
  end

  test "render_fallback_card handles invalid URL gracefully" do
    result = PdfCardRenderer.send(:render_fallback_card, "not a valid url")

    assert_includes result, "PDF Document"
    assert_includes result, "PDF"  # Default domain
  end

  test "render_fallback_card escapes URL for XSS" do
    result = PdfCardRenderer.send(:render_fallback_card, 'https://example.com/doc.pdf"><script>alert(1)</script>')

    refute_includes result, "<script>"
    assert_includes result, "&lt;script&gt;"
  end

  # ─────────────────────────────────────────────────────────
  # Inline iframe viewer
  # ─────────────────────────────────────────────────────────

  test "render includes iframe for hosted PDF on CloudFront" do
    hosted_file = PdfHostedFile.create!(
      source_url: "https://example.com/original.pdf",
      content_hash: SecureRandom.hex(32),
      s3_key: "pdfs/#{SecureRandom.hex(8)}.pdf"
    )
    source = ContentSource.create!(
      source_url: "https://example.com/original.pdf",
      source_type: :pdf_document,
      title: "Hosted PDF",
      crawl_status: :crawl_complete,
      pdf_hosted_file: hosted_file
    )

    # Stub public_url to return a CloudFront URL
    hosted_file.stubs(:public_url).returns("https://d123abc.cloudfront.net/pdfs/report.pdf")

    result = PdfCardRenderer.render(source)

    assert_includes result, "<iframe"
    assert_includes result, "cloudfront.net"
    assert_includes result, 'sandbox="allow-same-origin allow-scripts"'
  ensure
    source&.destroy
    hosted_file&.destroy
  end

  test "render does NOT include iframe for non-hosted PDF" do
    source = ContentSource.create!(
      source_url: "https://senate.gov/docs/report.pdf",
      source_type: :pdf_document,
      title: "External PDF",
      crawl_status: :crawl_complete
    )

    result = PdfCardRenderer.render(source)

    refute_includes result, "<iframe"
  ensure
    source&.destroy
  end

  test "render iframe has sandbox attribute" do
    hosted_file = PdfHostedFile.create!(
      source_url: "https://example.com/secure.pdf",
      content_hash: SecureRandom.hex(32),
      s3_key: "pdfs/#{SecureRandom.hex(8)}.pdf"
    )
    source = ContentSource.create!(
      source_url: "https://example.com/secure.pdf",
      source_type: :pdf_document,
      title: "Secure PDF",
      crawl_status: :crawl_complete,
      pdf_hosted_file: hosted_file
    )
    hosted_file.stubs(:public_url).returns("https://mybucket.s3.amazonaws.com/pdfs/secure.pdf")

    result = PdfCardRenderer.render(source)

    assert_includes result, "<iframe"
    assert_includes result, "sandbox="
  ensure
    source&.destroy
    hosted_file&.destroy
  end
end
