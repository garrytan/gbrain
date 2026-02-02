# Detects image format from magic bytes (file signature)
# Use this instead of relying on file extensions or content-type headers
# which may be incorrect or missing.
#
# Usage:
#   ImageFormatDetector.detect(image_data)  # => "image/jpeg" or nil
#   ImageFormatDetector.detect!(image_data) # => "image/jpeg" or raises
#
module ImageFormatDetector
  class UnknownFormatError < StandardError; end

  # MIME types for valid image formats
  VALID_TYPES = %w[image/jpeg image/png image/gif image/webp image/avif].freeze

  # Detect image format from binary data
  # Returns MIME type string or nil if unknown
  def self.detect(data)
    return nil if data.nil? || data.length < 12

    bytes = data[0, 12].bytes

    # JPEG: FF D8 FF
    if bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF
      return "image/jpeg"
    end

    # PNG: 89 50 4E 47 0D 0A 1A 0A
    if bytes[0] == 0x89 && bytes[1] == 0x50 && bytes[2] == 0x4E && bytes[3] == 0x47 &&
       bytes[4] == 0x0D && bytes[5] == 0x0A && bytes[6] == 0x1A && bytes[7] == 0x0A
      return "image/png"
    end

    # GIF: GIF87a or GIF89a
    if bytes[0] == 0x47 && bytes[1] == 0x49 && bytes[2] == 0x46 && bytes[3] == 0x38 &&
       (bytes[4] == 0x37 || bytes[4] == 0x39) && bytes[5] == 0x61
      return "image/gif"
    end

    # WebP: RIFF....WEBP (bytes 8-11 are "WEBP")
    if bytes[0] == 0x52 && bytes[1] == 0x49 && bytes[2] == 0x46 && bytes[3] == 0x46 &&
       bytes[8] == 0x57 && bytes[9] == 0x45 && bytes[10] == 0x42 && bytes[11] == 0x50
      return "image/webp"
    end

    # AVIF: ftyp box with avif/avis/mif1 brand
    # Bytes 4-7 are "ftyp", bytes 8-11 are the brand
    if bytes[4] == 0x66 && bytes[5] == 0x74 && bytes[6] == 0x79 && bytes[7] == 0x70
      brand = data[8, 4]
      if brand&.start_with?("avif", "avis", "mif1")
        return "image/avif"
      end
    end

    nil
  end

  # Detect image format, raising if unknown
  def self.detect!(data)
    result = detect(data)
    raise UnknownFormatError, "Unable to detect image format from magic bytes" unless result
    result
  end

  # Check if data is a valid image format
  def self.valid?(data)
    detect(data).present?
  end
end
