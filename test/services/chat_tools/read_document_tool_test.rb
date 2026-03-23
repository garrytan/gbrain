require "test_helper"
require "resolv"

class ChatTools::ReadDocumentToolTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @tool = ChatTools::ReadDocumentTool.new(user: @user)
    Rails.cache.clear

    # Default: stub DNS resolution to a safe public IP
    Resolv.stubs(:getaddress).returns("93.184.216.34")
  end

  # ─────────────────────────────────────────────────────────
  # Input Validation
  # ─────────────────────────────────────────────────────────

  test "blank urls returns error" do
    result = @tool.call({ "urls" => [] })
    assert_includes result, "Please provide at least one image or PDF URL"
  end

  test "nil urls returns error" do
    result = @tool.call({})
    assert_includes result, "Please provide at least one image or PDF URL"
  end

  test "non-HTTP URL returns per-url error" do
    stub_image_success
    result = @tool.call({ "urls" => ["ftp://bad.com/image.jpg"] })
    assert_includes result, "Not a valid HTTP/HTTPS URL"
  end

  test "caps urls at MAX_URLS_PER_CALL" do
    stub_download_jpeg
    stub_image_format("image/jpeg")
    stub_ocr_result(visual_description: "desc", extracted_text: "text")

    # 5 URLs provided — process_url should only be called for the first 3
    urls = (1..5).map { |i| "https://example.com/#{i}.jpg" }
    result = @tool.call({ "urls" => urls })

    # Should have "Document 1", "Document 2", "Document 3" but not 4 or 5
    assert_includes result, "Document 1"
    assert_includes result, "Document 3"
    refute_includes result, "Document 4"
  end

  # ─────────────────────────────────────────────────────────
  # SSRF Validation
  # ─────────────────────────────────────────────────────────

  test "rejects localhost" do
    Resolv.stubs(:getaddress).returns("127.0.0.1")
    result = @tool.call({ "urls" => ["https://localhost/image.jpg"] })
    assert_includes result, "blocked address"
  end

  test "rejects private IP 10.x" do
    Resolv.stubs(:getaddress).returns("10.0.0.1")
    result = @tool.call({ "urls" => ["https://internal.corp/image.jpg"] })
    assert_includes result, "blocked address"
  end

  test "rejects private IP 172.16.x" do
    Resolv.stubs(:getaddress).returns("172.16.0.1")
    result = @tool.call({ "urls" => ["https://internal.corp/image.jpg"] })
    assert_includes result, "blocked address"
  end

  test "rejects private IP 192.168.x" do
    Resolv.stubs(:getaddress).returns("192.168.1.1")
    result = @tool.call({ "urls" => ["https://internal.corp/image.jpg"] })
    assert_includes result, "blocked address"
  end

  test "rejects AWS metadata IP 169.254.x" do
    Resolv.stubs(:getaddress).returns("169.254.169.254")
    result = @tool.call({ "urls" => ["https://metadata.internal/image.jpg"] })
    assert_includes result, "blocked address"
  end

  test "DNS resolution failure returns error" do
    Resolv.stubs(:getaddress).raises(Resolv::ResolvError.new("no address"))
    result = @tool.call({ "urls" => ["https://nonexistent.invalid/image.jpg"] })
    assert_includes result, "Could not resolve hostname"
  end

  # ─────────────────────────────────────────────────────────
  # Image: Successful Extraction
  # ─────────────────────────────────────────────────────────

  test "returns visual description and extracted text for image" do
    stub_download_jpeg
    stub_image_format("image/jpeg")
    stub_ocr_result(
      visual_description: "A scanned newspaper front page from 1979",
      extracted_text: "HEADLINE: City approves new housing plan"
    )

    result = @tool.call({ "urls" => ["https://i.redd.it/newspaper.jpg"] })

    assert_includes result, "A scanned newspaper front page from 1979"
    assert_includes result, "HEADLINE: City approves new housing plan"
  end

  test "image with no text returns no-text message" do
    stub_download_jpeg
    stub_image_format("image/jpeg")
    stub_ocr_result(visual_description: "A photo of a sunset", extracted_text: nil)

    result = @tool.call({ "urls" => ["https://example.com/sunset.jpg"] })

    assert_includes result, "A photo of a sunset"
    assert_includes result, "No text found"
  end

  # ─────────────────────────────────────────────────────────
  # Image: Format Validation
  # ─────────────────────────────────────────────────────────

  test "non-image non-PDF content returns error" do
    stub_download_html
    ImageFormatDetector.stubs(:detect).returns(nil)

    result = @tool.call({ "urls" => ["https://example.com/page.html"] })
    assert_includes result, "Not a recognized image or PDF format"
  end

  # ─────────────────────────────────────────────────────────
  # Image: Download Errors
  # ─────────────────────────────────────────────────────────

  test "HTTP 403 returns download error" do
    stub_http_error(403)
    result = @tool.call({ "urls" => ["https://example.com/private.jpg"] })
    assert_includes result, "Could not download"
    assert_includes result, "403"
  end

  test "HTTP 404 returns download error" do
    stub_http_error(404)
    result = @tool.call({ "urls" => ["https://example.com/missing.jpg"] })
    assert_includes result, "Could not download"
    assert_includes result, "404"
  end

  test "network timeout returns error" do
    Net::HTTP.any_instance.stubs(:request).raises(Net::ReadTimeout)
    result = @tool.call({ "urls" => ["https://example.com/slow.jpg"] })
    assert_includes result, "timed out"
  end

  test "connection refused returns error" do
    Net::HTTP.any_instance.stubs(:request).raises(Errno::ECONNREFUSED)
    result = @tool.call({ "urls" => ["https://example.com/down.jpg"] })
    assert_includes result, "Could not connect"
  end

  # ─────────────────────────────────────────────────────────
  # Image: Download Size Limit
  # ─────────────────────────────────────────────────────────

  test "file over 20MB returns too large error" do
    # Stub a response with body > 20MB
    large_body = "x" * (21.megabytes)
    response = stub_http_response(200, large_body, "image/jpeg")
    Net::HTTP.any_instance.stubs(:request).returns(response)

    result = @tool.call({ "urls" => ["https://example.com/huge.jpg"] })
    assert_includes result, "too large"
  end

  # ─────────────────────────────────────────────────────────
  # Image: Redirects
  # ─────────────────────────────────────────────────────────

  test "follows redirects up to 3 times" do
    redirect1 = stub_redirect_response("https://example.com/redirect2.jpg")
    redirect2 = stub_redirect_response("https://example.com/redirect3.jpg")
    final = stub_http_response(200, jpeg_bytes, "image/jpeg")

    # First call → redirect1, second → redirect2, third → final
    Net::HTTP.any_instance.stubs(:request).returns(redirect1).then.returns(redirect2).then.returns(final)

    stub_image_format("image/jpeg")
    stub_ocr_result(visual_description: "desc", extracted_text: "text")

    result = @tool.call({ "urls" => ["https://example.com/start.jpg"] })
    assert_includes result, "desc"
    assert_includes result, "text"
  end

  test "redirect to blocked IP is rejected (SSRF)" do
    # Initial URL resolves to safe IP
    redirect = stub_redirect_response("https://evil.com/metadata")
    Net::HTTP.any_instance.stubs(:request).returns(redirect)

    # Redirect target resolves to AWS metadata IP
    Resolv.stubs(:getaddress).with("example.com").returns("93.184.216.34")
    Resolv.stubs(:getaddress).with("evil.com").returns("169.254.169.254")

    result = @tool.call({ "urls" => ["https://example.com/start.jpg"] })
    assert_includes result, "blocked address"
  end

  test "redirect to private IP is rejected (SSRF)" do
    redirect = stub_redirect_response("https://internal.corp/admin")
    Net::HTTP.any_instance.stubs(:request).returns(redirect)

    Resolv.stubs(:getaddress).with("example.com").returns("93.184.216.34")
    Resolv.stubs(:getaddress).with("internal.corp").returns("10.0.0.1")

    result = @tool.call({ "urls" => ["https://example.com/start.jpg"] })
    assert_includes result, "blocked address"
  end

  test "too many redirects returns error" do
    redirect = stub_redirect_response("https://example.com/loop.jpg")
    Net::HTTP.any_instance.stubs(:request).returns(redirect)

    result = @tool.call({ "urls" => ["https://example.com/loop.jpg"] })
    assert_includes result, "Too many redirects"
  end

  # ─────────────────────────────────────────────────────────
  # Image: Resize
  # ─────────────────────────────────────────────────────────

  test "image under 5MB is not resized" do
    small_body = jpeg_bytes
    response = stub_http_response(200, small_body, "image/jpeg")
    Net::HTTP.any_instance.stubs(:request).returns(response)

    stub_image_format("image/jpeg")
    stub_ocr_result(visual_description: "desc", extracted_text: "text")

    # MiniMagick should NOT be called
    MiniMagick::Image.expects(:read).never

    result = @tool.call({ "urls" => ["https://example.com/small.jpg"] })
    assert_includes result, "text"
  end

  test "image over 5MB is resized via MiniMagick" do
    large_body = jpeg_bytes + ("x" * (6.megabytes))
    response = stub_http_response(200, large_body, "image/jpeg")
    Net::HTTP.any_instance.stubs(:request).returns(response)

    stub_image_format("image/jpeg")

    # Mock MiniMagick resize chain
    mock_image = mock("mini_magick_image")
    mock_image.expects(:resize).with("1500x1500>")
    mock_image.expects(:format).with("jpeg")
    mock_image.expects(:to_blob).returns(jpeg_bytes)
    MiniMagick::Image.expects(:read).returns(mock_image)

    stub_ocr_result(visual_description: "resized desc", extracted_text: "resized text")

    result = @tool.call({ "urls" => ["https://example.com/big.jpg"] })
    assert_includes result, "resized text"
  end

  test "resize failure returns error" do
    large_body = jpeg_bytes + ("x" * (6.megabytes))
    response = stub_http_response(200, large_body, "image/jpeg")
    Net::HTTP.any_instance.stubs(:request).returns(response)

    stub_image_format("image/jpeg")
    MiniMagick::Image.stubs(:read).raises(MiniMagick::Error.new("corrupt"))

    result = @tool.call({ "urls" => ["https://example.com/corrupt.jpg"] })
    assert_includes result, "too large to process even after resize"
  end

  # ─────────────────────────────────────────────────────────
  # Image: OCR Errors
  # ─────────────────────────────────────────────────────────

  test "Vision API error returns per-url error" do
    stub_download_jpeg
    stub_image_format("image/jpeg")
    MediaTextExtractor.stubs(:analyze_image).raises(RuntimeError.new("API timeout"))

    result = @tool.call({ "urls" => ["https://example.com/broken.jpg"] })
    assert_includes result, "Failed to process"
  end

  # ─────────────────────────────────────────────────────────
  # PDF: Fast Path (.pdf extension)
  # ─────────────────────────────────────────────────────────

  test "pdf URL skips download and calls MistralOcr extract_from_url" do
    MistralOcrService.any_instance.expects(:extract_from_url)
      .with("https://example.com/report.pdf")
      .returns({ success: true, text: "PDF content here", pages: 3, images: [] })

    # Net::HTTP should NOT be called (fast path skips download)
    Net::HTTP.any_instance.expects(:request).never

    result = @tool.call({ "urls" => ["https://example.com/report.pdf"] })
    assert_includes result, "PDF content here"
    assert_includes result, "PDF document, 3 pages"
  end

  test "pdf URL with query params still matches fast path" do
    MistralOcrService.any_instance.expects(:extract_from_url)
      .returns({ success: true, text: "Content", pages: 1, images: [] })

    result = @tool.call({ "urls" => ["https://example.com/doc.pdf?token=abc123"] })
    assert_includes result, "Content"
    assert_includes result, "1 page"
  end

  test "pdf fast path with Mistral ApiKeyMissingError" do
    MistralOcrService.any_instance.stubs(:extract_from_url)
      .raises(MistralOcrService::ApiKeyMissingError.new("MISTRAL_API_KEY not configured"))

    result = @tool.call({ "urls" => ["https://example.com/report.pdf"] })
    assert_includes result, "PDF reading is not currently available"
  end

  test "pdf fast path with Mistral failure response" do
    MistralOcrService.any_instance.stubs(:extract_from_url)
      .returns({ success: false, error: "Bad request" })

    result = @tool.call({ "urls" => ["https://example.com/report.pdf"] })
    assert_includes result, "PDF processing failed"
  end

  test "pdf fast path with unexpected error" do
    MistralOcrService.any_instance.stubs(:extract_from_url)
      .raises(RuntimeError.new("network down"))

    result = @tool.call({ "urls" => ["https://example.com/report.pdf"] })
    assert_includes result, "Failed to process PDF"
  end

  # ─────────────────────────────────────────────────────────
  # PDF: Fallback (magic bytes detection)
  # ─────────────────────────────────────────────────────────

  test "PDF detected via magic bytes routes to MistralOcr extract_from_file" do
    # URL doesn't end in .pdf, but content starts with %PDF
    pdf_body = "%PDF-1.4 fake pdf content"
    response = stub_http_response(200, pdf_body, "application/octet-stream")
    Net::HTTP.any_instance.stubs(:request).returns(response)

    MistralOcrService.any_instance.expects(:extract_from_file)
      .returns({ success: true, text: "Extracted from magic bytes", pages: 2, images: [] })

    result = @tool.call({ "urls" => ["https://example.com/document"] })
    assert_includes result, "Extracted from magic bytes"
    assert_includes result, "2 pages"
  end

  test "PDF fallback with ApiKeyMissingError" do
    pdf_body = "%PDF-1.4 fake pdf content"
    response = stub_http_response(200, pdf_body, "application/octet-stream")
    Net::HTTP.any_instance.stubs(:request).returns(response)

    MistralOcrService.any_instance.stubs(:extract_from_file)
      .raises(MistralOcrService::ApiKeyMissingError.new("MISTRAL_API_KEY not configured"))

    result = @tool.call({ "urls" => ["https://example.com/document"] })
    assert_includes result, "PDF reading is not currently available"
  end

  test "PDF fallback with extraction failure" do
    pdf_body = "%PDF-1.4 fake pdf content"
    response = stub_http_response(200, pdf_body, "application/octet-stream")
    Net::HTTP.any_instance.stubs(:request).returns(response)

    MistralOcrService.any_instance.stubs(:extract_from_file)
      .returns({ success: false, error: "Corrupt PDF" })

    result = @tool.call({ "urls" => ["https://example.com/document"] })
    assert_includes result, "PDF processing failed"
  end

  # ─────────────────────────────────────────────────────────
  # Output Formatting
  # ─────────────────────────────────────────────────────────

  test "single URL has no Document N label" do
    stub_download_jpeg
    stub_image_format("image/jpeg")
    stub_ocr_result(visual_description: "desc", extracted_text: "text")

    result = @tool.call({ "urls" => ["https://example.com/single.jpg"] })
    refute_includes result, "Document 1"
  end

  test "multiple URLs have Document N labels" do
    stub_download_jpeg
    stub_image_format("image/jpeg")
    stub_ocr_result(visual_description: "desc", extracted_text: "text")

    result = @tool.call({ "urls" => ["https://example.com/a.jpg", "https://example.com/b.jpg"] })
    assert_includes result, "Document 1"
    assert_includes result, "Document 2"
  end

  test "mixed success and failure results" do
    # First URL succeeds (image), second fails (bad content)
    good_response = stub_http_response(200, jpeg_bytes, "image/jpeg")
    bad_response = stub_http_response(200, "<!DOCTYPE html>", "text/html")

    Net::HTTP.any_instance.stubs(:request).returns(good_response).then.returns(bad_response)

    ImageFormatDetector.stubs(:detect).with(jpeg_bytes).returns("image/jpeg")
    ImageFormatDetector.stubs(:detect).with("<!DOCTYPE html>").returns(nil)

    stub_ocr_result(visual_description: "desc", extracted_text: "text")

    result = @tool.call({ "urls" => ["https://example.com/good.jpg", "https://example.com/bad.html"] })

    assert_includes result, "Document 1"
    assert_includes result, "text"
    assert_includes result, "Document 2"
    assert_includes result, "Error"
  end

  test "mixed PDF and image results" do
    # First URL is a PDF, second is an image
    MistralOcrService.any_instance.stubs(:extract_from_url)
      .returns({ success: true, text: "PDF text", pages: 1, images: [] })

    stub_download_jpeg
    stub_image_format("image/jpeg")
    stub_ocr_result(visual_description: "Image desc", extracted_text: "Image text")

    result = @tool.call({ "urls" => ["https://example.com/doc.pdf", "https://example.com/pic.jpg"] })

    assert_includes result, "Document 1"
    assert_includes result, "PDF text"
    assert_includes result, "Document 2"
    assert_includes result, "Image text"
  end

  # ─────────────────────────────────────────────────────────
  # Rate Limiting
  # ─────────────────────────────────────────────────────────

  test "rate limit reached returns message" do
    with_caching do
      max = AppConstants.read_document[:chat_rate_limit_per_hour] || 5
      rate_limit_key = "read_document_rate/user/#{@user.id}/#{Time.current.strftime('%Y%m%d%H')}"
      Rails.cache.write(rate_limit_key, max, expires_in: 1.hour)

      result = @tool.call({ "urls" => ["https://example.com/image.jpg"] })
      assert_includes result, "rate limit reached"
    end
  end

  test "different users have separate rate limits" do
    with_caching do
      max = AppConstants.read_document[:chat_rate_limit_per_hour] || 5
      rate_limit_key = "read_document_rate/user/#{@user.id}/#{Time.current.strftime('%Y%m%d%H')}"
      Rails.cache.write(rate_limit_key, max, expires_in: 1.hour)

      stub_download_jpeg
      stub_image_format("image/jpeg")
      stub_ocr_result(visual_description: "desc", extracted_text: "text")

      other_tool = ChatTools::ReadDocumentTool.new(user: users(:admin_user))
      result = other_tool.call({ "urls" => ["https://example.com/image.jpg"] })
      refute_includes result, "rate limit reached"
    end
  end

  # ─────────────────────────────────────────────────────────
  # Tool Definition
  # ─────────────────────────────────────────────────────────

  test "tool definition has correct name and schema" do
    defn = ChatTools::ReadDocumentTool.to_tool_definition
    assert_equal "read_document", defn[:name]
    assert_equal ["urls"], defn[:input_schema][:required]
    assert_equal "array", defn[:input_schema][:properties][:urls][:type]
  end

  test "tool registered in ChatResponderService TOOLS" do
    assert_includes ChatResponderService::TOOLS, ChatTools::ReadDocumentTool
  end

  # ─────────────────────────────────────────────────────────
  # Helpers
  # ─────────────────────────────────────────────────────────

  private

  def jpeg_bytes
    # Valid JPEG magic bytes prefix
    "\xFF\xD8\xFF\xE0" + "\x00" * 100
  end

  def stub_download_jpeg
    response = stub_http_response(200, jpeg_bytes, "image/jpeg")
    Net::HTTP.any_instance.stubs(:request).returns(response)
  end

  def stub_download_html
    response = stub_http_response(200, "<!DOCTYPE html><html>", "text/html")
    Net::HTTP.any_instance.stubs(:request).returns(response)
  end

  def stub_http_error(code)
    response = stub_http_response(code, "Error", "text/plain")
    Net::HTTP.any_instance.stubs(:request).returns(response)
  end

  def stub_http_response(code, body, content_type)
    # Use proper subclass so case/when pattern matching works via ===
    klass = case code
    when 200 then Net::HTTPOK
    when 301 then Net::HTTPMovedPermanently
    when 302 then Net::HTTPFound
    when 403 then Net::HTTPForbidden
    when 404 then Net::HTTPNotFound
    else Net::HTTPResponse
    end

    response = klass.allocate
    response.stubs(:code).returns(code.to_s)
    response.stubs(:body).returns(body)
    response.stubs(:content_type).returns(content_type)
    response.stubs(:[]).with("location").returns(nil)
    response
  end

  def stub_redirect_response(location)
    response = stub_http_response(302, "", "text/html")
    response.stubs(:[]).with("location").returns(location)
    response
  end

  def stub_image_format(media_type)
    ImageFormatDetector.stubs(:detect).returns(media_type)
  end

  def stub_ocr_result(visual_description:, extracted_text:)
    MediaTextExtractor.stubs(:analyze_image).returns({
      visual_description: visual_description,
      extracted_text: extracted_text
    })
  end

  def stub_image_success
    stub_download_jpeg
    stub_image_format("image/jpeg")
    stub_ocr_result(visual_description: "An image", extracted_text: "Some text")
  end
end
