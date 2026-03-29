class StoryChannel < ApplicationRecord
  # == Data Documentation ==
  # StoryChannel.
  #
  # == Key Columns ==
  # story_id: integer.
  # channel_id: integer.

  belongs_to :story
  belongs_to :channel
end
