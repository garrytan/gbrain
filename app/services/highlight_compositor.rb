# Generates a composited image from an original ContentMedia and highlight regions.
# Uses multiply blend mode for a real highlighter-pen effect: dark text shows through,
# white paper gets colored. Returns raw image bytes — caller creates the new ContentMedia.
#
# Usage:
#   compositor = HighlightCompositor.new(highlight_set)
#   blob = compositor.generate
#   # blob is a PNG binary string ready for ContentMedia attachment
#
class HighlightCompositor
  HIGHLIGHT_COLOR = "rgb(255, 209, 102)" # Warm yellow-orange highlighter (matches canvas)

  class CompositorError < StandardError; end

  def initialize(highlight_set)
    @highlight_set = highlight_set
    @content_media = highlight_set.content_media
  end

  # Generate a composited image with highlights drawn on the original.
  # @return [String] PNG image binary data
  def generate
    raise CompositorError, "No file attached to ContentMedia" unless @content_media.attached_file.attached?
    raise CompositorError, "No active regions to composite" if regions.empty?

    original_data = @content_media.attached_file.download
    image = MiniMagick::Image.read(original_data)

    width = image.width
    height = image.height

    result = multiply_highlights(image, width, height)
    result.format("png")
    result.to_blob
  end

  private

  def regions
    @regions ||= @highlight_set.active_regions || []
  end

  # Create a white overlay with colored rectangles, then multiply-composite
  # onto the original. White areas pass through unchanged; colored areas
  # tint the paper while dark text stays fully visible.
  def multiply_highlights(image, width, height)
    overlay_file = Tempfile.new(["highlight_overlay", ".png"])

    begin
      # Build overlay: white background + orange highlight rectangles
      MiniMagick.convert do |cmd|
        cmd.size "#{width}x#{height}"
        cmd << "xc:white"
        cmd.fill HIGHLIGHT_COLOR

        regions.each do |region|
          region = region.is_a?(Hash) ? region.symbolize_keys : region.to_h.symbolize_keys

          x1 = (region[:xStart].to_f * width).round.clamp(0, width - 1)
          y1 = (region[:yTop].to_f * height).round.clamp(0, height - 1)
          x2 = (region[:xEnd].to_f * width).round.clamp(0, width - 1)
          y2 = (region[:yBottom].to_f * height).round.clamp(0, height - 1)

          cmd.draw "rectangle #{x1},#{y1} #{x2},#{y2}"
        end

        cmd << overlay_file.path
      end

      # Multiply composite: paper gets highlighted, text stays dark
      overlay = MiniMagick::Image.open(overlay_file.path)
      image.composite(overlay) do |c|
        c.compose "Multiply"
      end
    ensure
      overlay_file.close
      overlay_file.unlink
    end
  end
end
