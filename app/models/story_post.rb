class StoryPost < ApplicationRecord
  belongs_to :story
  belongs_to :post
end
