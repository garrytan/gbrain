class StoryPost < ApplicationRecord
  belongs_to :story
  belongs_to :post

  validates :post_id, uniqueness: { scope: :story_id }
end
