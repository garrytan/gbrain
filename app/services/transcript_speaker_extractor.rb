# Extracts speaker names from meeting transcript text.
#
# Shared by CivicAlertExtractionService and MeetingStoryExtractionService
# to build RAG queries for background context on participants.
#
# Usage:
#   names = TranscriptSpeakerExtractor.extract(text, limit: 10)
#   # => ["Chan", "Mandelman", "Peskin"]
#
module TranscriptSpeakerExtractor
  TITLE_PATTERN = /(?:SUPERVISOR|COMMISSIONER|PRESIDENT|CHAIR|DIRECTOR)\s+([A-Z][A-Z]{2,})/i
  NOISE_NAMES = %w[Present Absent Thank Thanks None Report].freeze

  def self.extract(text, limit: 10)
    text.scan(TITLE_PATTERN)
      .flatten
      .map(&:capitalize)
      .reject { |n| n.in?(NOISE_NAMES) }
      .tally
      .sort_by { |_, count| -count }
      .first(limit)
      .map(&:first)
  end
end
