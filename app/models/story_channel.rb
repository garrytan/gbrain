class StoryChannel < ApplicationRecord
  belongs_to :story
  belongs_to :channel
end
