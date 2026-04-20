class AddNewsroomToFunnelSnapshots < ActiveRecord::Migration[8.1]
  def up
    add_reference :funnel_snapshots, :newsroom, null: true, foreign_key: true, index: false

    rows_to_backfill = select_value("SELECT COUNT(*) FROM funnel_snapshots WHERE newsroom_id IS NULL").to_i
    default_newsroom_id = select_value("SELECT id FROM newsrooms WHERE slug = 'garrys-list' LIMIT 1")

    if rows_to_backfill > 0 && default_newsroom_id.nil?
      raise "Cannot backfill funnel_snapshots.newsroom_id: no newsroom with slug='garrys-list' exists, " \
            "but #{rows_to_backfill} rows need a value before NOT NULL is enforced. " \
            "Create the default newsroom first, then re-run the migration."
    end

    if default_newsroom_id && rows_to_backfill > 0
      execute <<~SQL
        UPDATE funnel_snapshots
        SET newsroom_id = #{default_newsroom_id}
        WHERE newsroom_id IS NULL
      SQL
    end

    change_column_null :funnel_snapshots, :newsroom_id, false

    remove_index :funnel_snapshots, :date, if_exists: true
    add_index :funnel_snapshots, [:date, :newsroom_id], unique: true
    add_index :funnel_snapshots, :newsroom_id
  end

  def down
    remove_index :funnel_snapshots, [:date, :newsroom_id]
    remove_index :funnel_snapshots, :newsroom_id
    add_index :funnel_snapshots, :date, unique: true
    remove_reference :funnel_snapshots, :newsroom, foreign_key: true
  end
end
