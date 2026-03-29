class ActionGroupTopicVote < ApplicationRecord
  # == Data Documentation ==
  # ActionGroupTopicVote.
  #
  # == Key Columns ==
  # action_group_topic_id: integer.
  # user_id: integer.

  belongs_to :action_group_topic, counter_cache: :upvotes_count
  belongs_to :user

  validates :user_id, uniqueness: { scope: :action_group_topic_id }
end
