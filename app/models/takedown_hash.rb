class TakedownHash < ApplicationRecord
  # == Data Documentation ==
  # TakedownHash.
  #
  # == Key Columns ==
  # content_hash: string.
  # content_media_id: integer (nullable).

  belongs_to :content_media, class_name: "ContentMedia", optional: true

  validates :content_hash, presence: true, uniqueness: true
end
