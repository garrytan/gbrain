class FixPublicationGrowsfSourceType < ActiveRecord::Migration[8.1]
  def up
    # Fix invalid 'growsf' source_type on Publication record.
    # The previous migration (20260203062155) fixed ContentSource rows but missed
    # the Publication record that was creating them via PublicationSyncJob.
    execute <<~SQL
      UPDATE publications
      SET source_type = 'article'
      WHERE source_type = 'growsf'
    SQL
  end

  def down
    # Not reversible — this was a data corruption bug
  end
end
