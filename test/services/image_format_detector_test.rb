require "test_helper"

class ImageFormatDetectorTest < ActiveSupport::TestCase
  # ─────────────────────────────────────────────────────────
  # Magic Bytes Test Data
  # ─────────────────────────────────────────────────────────

  # JPEG magic bytes: FF D8 FF
  JPEG_MAGIC = [0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01].pack("C*")

  # PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
  PNG_MAGIC = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D].pack("C*")

  # GIF87a magic bytes
  GIF87A_MAGIC = "GIF87a" + "\x00" * 6

  # GIF89a magic bytes
  GIF89A_MAGIC = "GIF89a" + "\x00" * 6

  # WebP magic bytes: RIFF....WEBP
  WEBP_MAGIC = "RIFF" + "\x00\x00\x00\x00" + "WEBP"

  # ─────────────────────────────────────────────────────────
  # .detect tests
  # ─────────────────────────────────────────────────────────

  test "detect returns image/jpeg for JPEG data" do
    assert_equal "image/jpeg", ImageFormatDetector.detect(JPEG_MAGIC)
  end

  test "detect returns image/png for PNG data" do
    assert_equal "image/png", ImageFormatDetector.detect(PNG_MAGIC)
  end

  test "detect returns image/gif for GIF87a data" do
    assert_equal "image/gif", ImageFormatDetector.detect(GIF87A_MAGIC)
  end

  test "detect returns image/gif for GIF89a data" do
    assert_equal "image/gif", ImageFormatDetector.detect(GIF89A_MAGIC)
  end

  test "detect returns image/webp for WebP data" do
    assert_equal "image/webp", ImageFormatDetector.detect(WEBP_MAGIC)
  end

  test "detect returns nil for unknown format" do
    assert_nil ImageFormatDetector.detect("not an image")
  end

  test "detect returns nil for nil data" do
    assert_nil ImageFormatDetector.detect(nil)
  end

  test "detect returns nil for data too short" do
    assert_nil ImageFormatDetector.detect("short")
  end

  test "detect returns nil for empty data" do
    assert_nil ImageFormatDetector.detect("")
  end

  # ─────────────────────────────────────────────────────────
  # .detect! tests
  # ─────────────────────────────────────────────────────────

  test "detect! returns format for valid image" do
    assert_equal "image/jpeg", ImageFormatDetector.detect!(JPEG_MAGIC)
    assert_equal "image/png", ImageFormatDetector.detect!(PNG_MAGIC)
  end

  test "detect! raises for unknown format" do
    assert_raises(ImageFormatDetector::UnknownFormatError) do
      ImageFormatDetector.detect!("not an image at all")
    end
  end

  test "detect! raises for nil data" do
    assert_raises(ImageFormatDetector::UnknownFormatError) do
      ImageFormatDetector.detect!(nil)
    end
  end

  # ─────────────────────────────────────────────────────────
  # .valid? tests
  # ─────────────────────────────────────────────────────────

  test "valid? returns true for valid image data" do
    assert ImageFormatDetector.valid?(JPEG_MAGIC)
    assert ImageFormatDetector.valid?(PNG_MAGIC)
    assert ImageFormatDetector.valid?(GIF87A_MAGIC)
    assert ImageFormatDetector.valid?(WEBP_MAGIC)
  end

  test "valid? returns false for unknown data" do
    assert_not ImageFormatDetector.valid?("not an image")
    assert_not ImageFormatDetector.valid?(nil)
    assert_not ImageFormatDetector.valid?("")
  end

  # ─────────────────────────────────────────────────────────
  # VALID_TYPES constant
  # ─────────────────────────────────────────────────────────

  test "VALID_TYPES contains all supported formats" do
    assert_includes ImageFormatDetector::VALID_TYPES, "image/jpeg"
    assert_includes ImageFormatDetector::VALID_TYPES, "image/png"
    assert_includes ImageFormatDetector::VALID_TYPES, "image/gif"
    assert_includes ImageFormatDetector::VALID_TYPES, "image/webp"
    assert_includes ImageFormatDetector::VALID_TYPES, "image/avif"
    assert_equal 5, ImageFormatDetector::VALID_TYPES.length
  end

  # ─────────────────────────────────────────────────────────
  # Real file tests (using fixtures)
  # ─────────────────────────────────────────────────────────

  test "detect works with real JPEG file" do
    jpeg_path = Rails.root.join("test/fixtures/files/test_image.jpg")
    skip "Test JPEG file not found" unless File.exist?(jpeg_path)

    data = File.binread(jpeg_path)
    assert_equal "image/jpeg", ImageFormatDetector.detect(data)
  end

  test "detect works with real PNG file" do
    png_path = Rails.root.join("test/fixtures/files/test_image.png")
    skip "Test PNG file not found" unless File.exist?(png_path)

    data = File.binread(png_path)
    assert_equal "image/png", ImageFormatDetector.detect(data)
  end
end
