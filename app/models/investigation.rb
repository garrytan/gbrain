# Persistent investigation record for journalist bias analysis.
# Tracks hypotheses, per-article diary entries, and synthesized reports.
#
# Status lifecycle: draft → collecting → diarizing → synthesizing → complete
#
# The diary JSONB stores per-article structured notes:
#   [{title, url, date, byline, hypotheses: {h1: {for: [], against: []}},
#     source_audit: {sources: [], missing: []}, serendipitous: [],
#     steelman: "", contrary_evidence: [], assessment: ""}]
#
# Resumability: check which articles already have diary entries and skip them.
class Investigation < ApplicationRecord
  # == Data Documentation ==
  # Investigation.
  #
  # == Status Lifecycle ==
  # draft | collecting | diarizing | synthesizing | complete
  #
  # == Key Columns ==
  # writer_id: integer.
  # publication_id: integer.
  # created_by_id: integer.
  # title: string.
  # status: string.
  # hypotheses: jsonb.
  # diary: jsonb.
  # report: text.
  # public_report: text.
  # metadata: jsonb.
  # session_id: string.

  belongs_to :writer, optional: true
  belongs_to :publication, optional: true
  belongs_to :created_by, class_name: "User", optional: true

  validates :title, presence: true
  validates :status, inclusion: { in: %w[draft collecting diarizing synthesizing complete] }

  STATUSES = %w[draft collecting diarizing synthesizing complete].freeze

  scope :active, -> { where.not(status: "complete") }
  scope :complete, -> { where(status: "complete") }
  scope :for_writer, ->(writer) { where(writer: writer) }

  def diary_entries
    diary || []
  end

  def diarized_urls
    diary_entries.map { |e| e["url"] || e[:url] }.compact.to_set
  end

  def add_diary_entry(entry)
    self.diary ||= []
    self.diary << entry.deep_stringify_keys
    save!
  end

  def corpus_size
    metadata&.dig("corpus_stats", "total_articles") || diary_entries.size
  end

  def transition_to!(new_status)
    unless STATUSES.include?(new_status)
      raise ArgumentError, "Invalid status: #{new_status}"
    end
    update!(status: new_status)
  end
end
