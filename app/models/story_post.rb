class StoryPost < ApplicationRecord
  # == Data Documentation ==
  # StoryPost.
  #
  # == Key Columns ==
  # story_id: integer.
  # post_id: integer.
  # commentary: text (nullable).

  belongs_to :story
  belongs_to :post
end
