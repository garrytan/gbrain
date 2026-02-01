require "test_helper"

class PdfExtractionServiceTest < ActiveSupport::TestCase
  setup do
    @content_source = ContentSource.create!(
      source_url: "https://example.com/test.pdf",
      source_type: :pdf_document,
      crawl_status: :crawl_pending
    )
  end

  # ─────────────────────────────────────────────────────────
  # Image extraction and attachment
  # ─────────────────────────────────────────────────────────

  test "extract_images! attaches base64 images as files" do
    # Create a minimal valid PNG (1x1 transparent pixel)
    png_base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

    # Simulate Mistral OCR returning image data
    @content_source.update!(
      metadata: {
        "pdf_images" => [
          {
            "page" => 1,
            "type" => "chart",
            "id" => "img_001",
            "base64" => png_base64,
            "short_description" => "GDP growth chart",
            "detailed_description" => "Chart showing GDP growth from 2020-2025"
          },
          {
            "page" => 3,
            "type" => "graph",
            "id" => "img_002",
            "base64" => png_base64,
            "short_description" => "Housing prices graph",
            "detailed_description" => nil
          }
        ]
      }
    )

    service = PdfExtractionService.new(@content_source, verbose: false)

    # Call the private method directly
    result = service.send(:extract_images!)

    assert result, "extract_images! should return true"

    # Check ContentMedia records were created with attached files
    media_records = @content_source.content_media.where(media_type: :pdf_chart)
    assert_equal 2, media_records.count

    media_records.each do |media|
      assert media.attached_file.attached?, "ContentMedia #{media.id} should have attached file"
      assert media.attached_file.content_type.start_with?("image/"), "Attached file should be an image"
    end

    # Verify first image details
    first_media = media_records.find_by(position: 1)
    assert_equal "Chart: GDP growth chart\n\nChart showing GDP growth from 2020-2025", first_media.visual_description
    assert_equal 1, first_media.metadata["page"]
    assert_equal "chart", first_media.metadata["chart_type"]
  end

  test "extract_images! handles missing base64 gracefully" do
    @content_source.update!(
      metadata: {
        "pdf_images" => [
          {
            "page" => 1,
            "type" => "image",
            "id" => "img_no_data",
            "base64" => nil,
            "short_description" => "Image without data"
          }
        ]
      }
    )

    service = PdfExtractionService.new(@content_source, verbose: false)
    result = service.send(:extract_images!)

    assert result, "Should succeed even without base64 data"

    media = @content_source.content_media.first
    assert_not media.attached_file.attached?, "Should not have attached file when base64 is nil"
  end

  test "extract_images! creates ContentMedia with correct metadata" do
    png_base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

    @content_source.update!(
      metadata: {
        "pdf_images" => [
          {
            "page" => 5,
            "type" => "table",
            "id" => "tbl_001",
            "base64" => png_base64,
            "short_description" => "Data table",
            "detailed_description" => "Table of quarterly results",
            "extracted_data" => "Q1: 100, Q2: 150, Q3: 200"
          }
        ]
      }
    )

    service = PdfExtractionService.new(@content_source, verbose: false)
    service.send(:extract_images!)

    media = @content_source.content_media.first
    assert_equal :pdf_chart, media.media_type.to_sym
    assert_equal 5, media.metadata["page"]
    assert_equal "table", media.metadata["chart_type"]
    assert_equal "Data table", media.metadata["short_description"]
    assert_equal "Q1: 100, Q2: 150, Q3: 200", media.extracted_text
  end

  # ─────────────────────────────────────────────────────────
  # Image type detection
  # ─────────────────────────────────────────────────────────

  test "detect_image_type identifies PNG" do
    # PNG magic bytes
    png_data = Base64.decode64("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")

    service = PdfExtractionService.new(@content_source, verbose: false)
    assert_equal "image/png", service.send(:detect_image_type, png_data)
  end

  test "detect_image_type identifies JPEG" do
    # JPEG magic bytes (FFD8FF) - needs at least 12 bytes for ImageFormatDetector
    jpeg_data = [0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01].pack("C*")

    service = PdfExtractionService.new(@content_source, verbose: false)
    assert_equal "image/jpeg", service.send(:detect_image_type, jpeg_data)
  end

  test "detect_image_type defaults to PNG for unknown" do
    service = PdfExtractionService.new(@content_source, verbose: false)
    assert_equal "image/png", service.send(:detect_image_type, "unknown data")
  end

  # ─────────────────────────────────────────────────────────
  # Full extraction flow (mocked)
  # ─────────────────────────────────────────────────────────

  test "extract! processes PDF and attaches images" do
    png_base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

    # Mock MistralOcrService
    MistralOcrService.any_instance.stubs(:extract_from_url).returns({
      success: true,
      text: "This is the extracted PDF text content.",
      pages: 10,
      method: "ocr",
      images: [
        {
          "page" => 3,
          "type" => "chart",
          "id" => "chart_001",
          "base64" => png_base64,
          "short_description" => "Revenue chart",
          "detailed_description" => "Annual revenue by quarter"
        }
      ]
    })

    service = PdfExtractionService.new(@content_source, verbose: false)
    result = service.extract!

    assert_equal "crawl_complete", result.crawl_status
    assert_equal "extraction_complete", result.extraction_status
    assert_equal "This is the extracted PDF text content.", result.raw_content
    assert_equal 10, result.pdf_page_count

    # Verify image was attached
    media = result.content_media.first
    assert_not_nil media
    assert media.attached_file.attached?
    assert_equal "image/png", media.attached_file.content_type
  end

  # ─────────────────────────────────────────────────────────
  # Multiple image types (charts, diagrams, photos)
  # ─────────────────────────────────────────────────────────

  test "extract! handles all image types from PDF (charts, diagrams, photos)" do
    png_base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

    # Mistral returns all visual content as "images" - charts, diagrams, photos, etc.
    MistralOcrService.any_instance.stubs(:extract_from_url).returns({
      success: true,
      text: "Academic paper with figures.",
      pages: 15,
      method: "ocr",
      images: [
        {
          "page" => 2,
          "type" => "image",
          "id" => "fig_photo",
          "base64" => png_base64,
          "short_description" => "Photo of building",
          "detailed_description" => "Photograph showing city skyline"
        },
        {
          "page" => 5,
          "type" => "chart",
          "id" => "fig_chart",
          "base64" => png_base64,
          "short_description" => "Bar chart",
          "detailed_description" => "Chart showing GDP growth by year"
        },
        {
          "page" => 8,
          "type" => "diagram",
          "id" => "fig_diagram",
          "base64" => png_base64,
          "short_description" => "Flow diagram",
          "detailed_description" => "Diagram of the policy process"
        },
        {
          "page" => 12,
          "type" => "graph",
          "id" => "fig_graph",
          "base64" => png_base64,
          "short_description" => "Line graph",
          "detailed_description" => "Graph of population trends"
        }
      ]
    })

    service = PdfExtractionService.new(@content_source, verbose: false)
    result = service.extract!

    # All 4 images should be extracted and attached
    media_records = result.content_media.where(media_type: :pdf_chart)
    assert_equal 4, media_records.count, "Should extract all 4 image types"

    # Each should have an attached file
    media_records.each do |media|
      assert media.attached_file.attached?, "Media #{media.id} should have attached file"
    end

    # Verify page numbers are stored in metadata
    pages = media_records.pluck(:metadata).map { |m| m["page"] }
    assert_includes pages, 2
    assert_includes pages, 5
    assert_includes pages, 8
    assert_includes pages, 12
  end

  # ─────────────────────────────────────────────────────────
  # S3 URL generation for PDF charts
  # ─────────────────────────────────────────────────────────

  test "pdf_chart generates valid S3 URL when attached" do
    png_base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

    @content_source.update!(
      metadata: {
        "pdf_images" => [{
          "page" => 1,
          "type" => "chart",
          "id" => "chart_s3_test",
          "base64" => png_base64,
          "short_description" => "Test chart"
        }]
      }
    )

    service = PdfExtractionService.new(@content_source, verbose: false)
    service.send(:extract_images!)

    media = @content_source.content_media.first

    # Verify S3 key is generated
    assert media.s3_key.present?, "Should have S3 key"
    assert media.s3_key.start_with?("content_media/"), "S3 key should start with content_media/"
    assert media.s3_key.end_with?(".png"), "S3 key should end with .png"

    # Verify S3 URL is valid
    assert media.s3_url.present?, "Should have S3 URL"
    assert media.s3_url.include?("s3.amazonaws.com"), "S3 URL should be AWS"
  end

  # ─────────────────────────────────────────────────────────
  # PDF charts included in needs_ocr scope
  # ─────────────────────────────────────────────────────────

  test "pdf_chart is included in needs_ocr scope for vision analysis" do
    png_base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

    @content_source.update!(
      metadata: {
        "pdf_images" => [{
          "page" => 1,
          "type" => "chart",
          "base64" => png_base64
        }]
      }
    )

    service = PdfExtractionService.new(@content_source, verbose: false)
    service.send(:extract_images!)

    media = @content_source.content_media.first

    # Should be included in needs_ocr (no ocr_completed_at)
    assert_nil media.ocr_completed_at
    assert ContentMedia.needs_ocr.include?(media), "PDF chart should be in needs_ocr scope"

    # After marking as OCR'd, should be excluded
    media.update!(ocr_completed_at: Time.current)
    assert_not ContentMedia.needs_ocr.include?(media), "Should be excluded after OCR"
  end
end
