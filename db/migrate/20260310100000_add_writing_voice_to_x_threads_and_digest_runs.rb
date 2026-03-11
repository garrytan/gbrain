# frozen_string_literal: true

# Adds writing_voice_id to x_threads and digest_runs so admins can
# explicitly select which voice to use when generating content.
# NULL means "use default resolution" (post override → author primary → Garry fallback).
class AddWritingVoiceToXThreadsAndDigestRuns < ActiveRecord::Migration[8.1]
  def change
    add_reference :x_threads, :writing_voice, foreign_key: { to_table: :writing_voices }, null: true
    add_reference :digest_runs, :writing_voice, foreign_key: { to_table: :writing_voices }, null: true
  end
end
