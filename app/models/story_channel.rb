class StoryChannel < ApplicationRecord
  belongs_to :story
  belongs_to :channel

  validates :channel_id, uniqueness: { scope: :story_id }
end
