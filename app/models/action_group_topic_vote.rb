class ActionGroupTopicVote < ApplicationRecord
  belongs_to :action_group_topic, counter_cache: :upvotes_count
  belongs_to :user

  validates :user_id, uniqueness: { scope: :action_group_topic_id }
end
