# frozen_string_literal: true

# Join table linking VideoGen to ContentMedia with role.
# role: "input" (source videos) or "output" (Mosaic-generated clips).
class VideoGenSource < ApplicationRecord
  # == Data Documentation ==
  # VideoGenSource.
  #
  # == Key Columns ==
  # video_gen_id: integer.
  # content_media_id: integer.
  # content_source_id: integer (nullable).
  # role: string.

  belongs_to :video_gen
  belongs_to :content_media
  belongs_to :content_source, optional: true

  validates :role, inclusion: { in: %w[input output] }
end
