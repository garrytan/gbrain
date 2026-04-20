# frozen_string_literal: true

# Base class for models stored in the analytics database (separate logical DB
# on the same Postgres cluster). Analytics tables live apart from operational
# data so heavy event volume doesn't affect operational queries, and so we
# can move them to a dedicated cluster later by swapping the URL.
#
# Cross-DB joins do not work — analytics queries that need newsroom/post
# enrichment must be two-step (query analytics for IDs/aggregates, then
# load from primary).
class AnalyticsRecord < ApplicationRecord
  self.abstract_class = true

  connects_to database: { writing: :analytics, reading: :analytics }
end
