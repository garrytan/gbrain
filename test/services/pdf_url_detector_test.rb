require "test_helper"

class PdfUrlDetectorTest < ActiveSupport::TestCase
  test "detects .pdf extension URLs" do
    assert PdfUrlDetector.pdf_url?("https://example.com/document.pdf")
  end

  test "detects .pdf URLs with query params" do
    assert PdfUrlDetector.pdf_url?("https://example.com/document.pdf?download=true")
  end

  test "detects /pdf/ path URLs" do
    assert PdfUrlDetector.pdf_url?("https://example.com/pdf/document")
  end

  test "detects arxiv.org/pdf/ URLs" do
    assert PdfUrlDetector.pdf_url?("https://arxiv.org/pdf/2301.12345.pdf")
  end

  test "detects papers.ssrn.com URLs" do
    assert PdfUrlDetector.pdf_url?("https://papers.ssrn.com/sol3/papers.cfm?abstract_id=12345")
  end

  test "detects sfgov.org PDF URLs" do
    assert PdfUrlDetector.pdf_url?("https://sfgov.org/documents/report.pdf")
  end

  test "returns false for non-PDF URLs" do
    refute PdfUrlDetector.pdf_url?("https://example.com/page.html")
    refute PdfUrlDetector.pdf_url?("https://example.com/image.jpg")
    refute PdfUrlDetector.pdf_url?("https://youtube.com/watch?v=abc123")
  end

  test "handles case-insensitive .PDF extension" do
    assert PdfUrlDetector.pdf_url?("https://example.com/document.PDF")
  end

  test "extract_filename returns filename from URL" do
    assert_equal "document.pdf", PdfUrlDetector.extract_filename("https://example.com/path/document.pdf")
  end

  test "extract_filename removes query params" do
    assert_equal "document.pdf", PdfUrlDetector.extract_filename("https://example.com/document.pdf?dl=1")
  end

  test "normalize_url removes tracking params" do
    url = "https://example.com/doc.pdf?utm_source=twitter&id=123"
    normalized = PdfUrlDetector.normalize_url(url)
    assert_includes normalized, "id=123"
    refute_includes normalized, "utm_source"
  end
end
