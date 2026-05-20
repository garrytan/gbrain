# Extracts a frame from a video at a specific timestamp using FFmpeg.
# Creates a new ContentMedia (photo) with the extracted frame and sets it
# as the video's thumbnail.
#
# Usage:
#   frame = VideoFrameExtractor.extract(video_media, 10.5)
#   # => ContentMedia (photo) with thumbnail image
#
class VideoFrameExtractor
  include VerboseLogging

  class ExtractionError < StandardError; end

  def self.extract(video_media, timestamp)
    new(video_media, timestamp).extract
  end

  def initialize(video_media, timestamp)
    @video_media = video_media
    @timestamp = timestamp.to_f
  end

  def extract
    log "[VideoFrameExtractor:#{@video_media.id}].extract - starting at timestamp #{@timestamp}s"

    validate_video!

    video_path = nil
    frame_path = nil

    begin
      video_path = download_video
      frame_path = extract_frame(video_path)

      frame = create_frame_media(frame_path)
      @video_media.update!(thumbnail: frame)

      log "[VideoFrameExtractor:#{@video_media.id}].extract - complete, thumbnail_id=#{frame.id}"
      frame
    ensure
      if video_path
        FileUtils.rm_f(video_path)
        FileUtils.rm_f(video_path.sub(/\.[^.]+$/, "_frame.jpg"))
      end
    end
  end

  private

  def validate_video!
    unless @video_media.video?
      raise ExtractionError, "ContentMedia #{@video_media.id} is not a video"
    end

    unless @video_media.public_url.present?
      raise ExtractionError, "Video has no accessible URL"
    end
  end

  def download_video
    log "[VideoFrameExtractor:#{@video_media.id}].download_video - downloading from CDN"

    temp_path = Rails.root.join("tmp", "video_#{@video_media.id}_#{SecureRandom.hex(4)}.mp4").to_s
    url = @video_media.public_url

    # Socket-level timeouts so a wedged CDN connection can't hold a worker
    # forever. See CLAUDE.md "HTTP client timeouts" rule.
    URI.open(url, open_timeout: 5, read_timeout: 60) do |remote| # rubocop:disable Security/Open
      File.open(temp_path, "wb") do |file|
        file.write(remote.read)
      end
    end

    file_size = File.size(temp_path)
    log "[VideoFrameExtractor:#{@video_media.id}].download_video - downloaded #{file_size} bytes"
    temp_path
  end

  def extract_frame(video_path)
    frame_path = video_path.sub(/\.[^.]+$/, "_frame.jpg")

    log "[VideoFrameExtractor:#{@video_media.id}].extract_frame - extracting at #{@timestamp}s"

    # Use FFmpeg to extract a single frame at the specified timestamp
    # -y: overwrite output
    # -ss: seek to timestamp (before -i for fast seeking)
    # -i: input file
    # -frames:v 1: extract only one frame
    # -q:v 2: high quality JPEG (lower = better, 2-5 is good)
    success = system(
      "ffmpeg",
      "-y",
      "-ss", @timestamp.to_s,
      "-i", video_path,
      "-frames:v", "1",
      "-q:v", "2",
      frame_path,
      exception: false,
      out: File::NULL,
      err: File::NULL
    )

    unless success && File.exist?(frame_path)
      raise ExtractionError, "FFmpeg failed to extract frame at #{@timestamp}s"
    end

    log "[VideoFrameExtractor:#{@video_media.id}].extract_frame - frame extracted, #{File.size(frame_path)} bytes"
    frame_path
  end

  def create_frame_media(frame_path)
    log "[VideoFrameExtractor:#{@video_media.id}].create_frame_media - creating ContentMedia"

    frame = ContentMedia.create!(
      content_source: @video_media.content_source,
      media_type: :photo,
      original_url: "thumbnail://frame/#{@video_media.id}/#{@timestamp}",
      processing_status: :complete,
      metadata: {
        "source" => "manual_frame_capture",
        "video_media_id" => @video_media.id,
        "timestamp" => @timestamp
      }
    )

    frame.file.attach(
      io: File.open(frame_path),
      filename: "frame_#{@video_media.id}_#{@timestamp.to_i}.jpg",
      content_type: "image/jpeg"
    )

    # Analyze to get dimensions
    frame.file.analyze if frame.file.attached?

    frame
  end
end
