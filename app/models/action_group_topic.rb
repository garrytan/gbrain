class ActionGroupTopic < ApplicationRecord
  # == Data Documentation ==
  # ActionGroupTopic.
  #
  # == Key Columns ==
  # action_group_id: integer.
  # user_id: integer.
  # title: string.
  # description: text (required).
  # upvotes_count: integer.

  belongs_to :action_group
  belongs_to :user

  has_many :votes, class_name: "ActionGroupTopicVote", dependent: :destroy

  validates :title, presence: true
  validates :description, presence: true

  scope :by_popularity, -> { order(upvotes_count: :desc, created_at: :desc) }
end
