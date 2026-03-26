class ActionGroupTopic < ApplicationRecord
  belongs_to :action_group
  belongs_to :user

  has_many :votes, class_name: "ActionGroupTopicVote", dependent: :destroy

  validates :title, presence: true

  scope :by_popularity, -> { order(upvotes_count: :desc, created_at: :desc) }
end
