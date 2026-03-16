# Interface for models that participate in election deduplication.
# Models implement: dedup_key, format_for_dedup(index), merge_from!(other, reason:)
#
# This pushes the case-statement polymorphism from ElectionDeduplicationService
# onto the models themselves — each model knows how to identify, display,
# and absorb duplicates of itself.
module Deduplicatable
  extend ActiveSupport::Concern

  # Returns a comparable key for deterministic duplicate matching.
  # Records with the same dedup_key are considered exact matches.
  def dedup_key
    raise NotImplementedError, "#{self.class}#dedup_key must be implemented"
  end

  # Returns a human-readable string for LLM classification prompts.
  def format_for_dedup(index)
    raise NotImplementedError, "#{self.class}#format_for_dedup must be implemented"
  end

  # Absorbs a duplicate record into self: moves associations, merges metadata, destroys other.
  def merge_from!(other, reason:)
    raise NotImplementedError, "#{self.class}#merge_from! must be implemented"
  end

  private

  # Shared helper: merge data_sources JSONB from another record
  def merge_data_sources_from!(other)
    return unless other.respond_to?(:data_sources) && respond_to?(:data_sources)
    self.data_sources = (data_sources || {}).merge(other.data_sources || {})
  end

  # Shared helper: backfill a field from another record if ours is blank
  def backfill_from!(other, *fields)
    fields.each do |field|
      next unless respond_to?(field) && other.respond_to?(field)
      send("#{field}=", other.send(field)) if other.send(field).present? && send(field).blank?
    end
  end
end
