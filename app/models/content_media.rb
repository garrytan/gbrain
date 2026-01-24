class ContentMedia < ApplicationRecord
  self.table_name = "content_media"

  belongs_to :content_source

  has_one_attached :file, service: :amazon

  before_validation :ensure_source_id

  enum :media_type, {
    photo: "photo",
    video: "video",
    animated_gif: "animated_gif",
    youtube: "youtube"
  }

  validates :media_type, presence: true
  validates :position, presence: true

  default_scope { order(position: :asc) }

  scope :photos, -> { where(media_type: :photo) }
  scope :videos, -> { where(media_type: [:video, :animated_gif, :youtube]) }
  scope :needs_ocr, -> { photos.where(ocr_completed_at: nil) }
  scope :needs_transcript, -> { videos.where(ocr_completed_at: nil) }
  scope :with_extracted_text, -> { where.not(extracted_text: nil) }

  def ocr_completed?
    ocr_completed_at.present?
  end

  def needs_text_extraction?
    extracted_text.blank? && ocr_completed_at.nil?
  end

  def image?
    photo?
  end

  def video?
    media_type.in?(%w[video animated_gif youtube])
  end

  # S3 key using stable identifiers (not DB IDs)
  # Format: content_media/{source_id}.{ext}
  # source_id varies by content type:
  #   - Twitter: media_id (e.g., "2011657446205566976")
  #   - YouTube: video_id (e.g., "dQw4w9WgXcQ")
  #   - Articles/Other: UUID (e.g., "a1b2c3d4-e5f6-...")
  def generate_s3_key
    ext = file_extension
    return nil unless ext  # No file for YouTube
    "content_media/#{source_id}.#{ext}"
  end

  def file_extension
    case media_type
    when "photo" then original_url&.match(/\.(jpg|jpeg|png|gif|webp)/i)&.[](1) || "jpg"
    when "video", "animated_gif" then "mp4"
    when "youtube" then nil  # No file stored for YouTube
    end
  end

  private

  # Generate a UUID for source_id if not provided (for non-Twitter media)
  def ensure_source_id
    self.source_id ||= SecureRandom.uuid
  end
end
