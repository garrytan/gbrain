class ContentClassification < ApplicationRecord
  belongs_to :content_source
  belongs_to :channel

  validates :confidence, numericality: { in: 0.0..1.0 }
  validates :classification_source, inclusion: { in: %w[keyword llm manual] }
  validates :content_source_id, uniqueness: { scope: :channel_id }

  scope :high_confidence, -> { where("confidence >= 0.8") }
  scope :by_source, ->(source) { where(classification_source: source) }

  def self.classify_source(content_source, channels:, source:, confidence: 1.0, reasoning: nil)
    channels.each do |channel|
      find_or_create_by(content_source: content_source, channel: channel) do |cc|
        cc.confidence = confidence
        cc.classification_source = source
        cc.reasoning = reasoning
      end
    end
  end
end
