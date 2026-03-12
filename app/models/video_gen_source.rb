# frozen_string_literal: true

# Join table linking VideoGen to ContentMedia with role.
# role: "input" (source videos) or "output" (Mosaic-generated clips).
class VideoGenSource < ApplicationRecord
  belongs_to :video_gen
  belongs_to :content_media
  belongs_to :content_source, optional: true

  validates :role, inclusion: { in: %w[input output] }
end
