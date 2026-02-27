class TakedownHash < ApplicationRecord
  belongs_to :content_media, class_name: "ContentMedia", optional: true

  validates :content_hash, presence: true, uniqueness: true
end
