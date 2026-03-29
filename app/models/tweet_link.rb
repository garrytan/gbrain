class TweetLink < ApplicationRecord
  # == Data Documentation ==
  # Relationship between a tweet (XPost) and an article URL with sentiment.
  #
  # == Key Columns ==
  # commentary: text (nullable).
  # linked_content_id: integer.
  # sentiment: integer (nullable).
  # sentiment_confidence: float (nullable).
  # tweet_id: integer.
  # x_account_id: integer.

  belongs_to :tweet, class_name: "ContentSource"
  belongs_to :linked_content, class_name: "ContentSource"
  belongs_to :x_account

  enum :sentiment, { negative: -1, neutral: 0, positive: 1 }

  validates :linked_content_id, uniqueness: { scope: :x_account_id }

  # Calculate weighted influence on linked content's score
  # Positive tweet from ally = boost (+)
  # Negative tweet from ally = lower (-)
  # Positive tweet from opponent = lower (-) -- they like bad things
  # Negative tweet from opponent = boost (+) -- they hate good things
  def affinity_influence
    account_affinity = x_account.affinity_score
    sentiment_multiplier = TweetLink.sentiments[sentiment]  # -1, 0, or 1

    account_affinity * sentiment_multiplier
  end

  def to_s
    "#{x_account} -> #{linked_content}"
  end
end
