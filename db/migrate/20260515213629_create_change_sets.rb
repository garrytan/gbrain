# One ChangeSet row = one operator-approved batch of typed DB ops + the
# inverse captured at apply time. See ChangeSet model + ChangeSetOpExecutor.
#
#   proposed ──apply!──> applied ──revert!──> reverted
#         └────reject!──> rejected
#
class CreateChangeSets < ActiveRecord::Migration[8.0]
  def change
    create_table :change_sets do |t|
      t.string  :status, null: false, default: "proposed"
      t.text    :summary
      t.string  :source
      t.text    :instruction
      t.jsonb   :ops, null: false, default: []
      t.jsonb   :inverse_ops, null: false, default: []
      t.integer :blast_radius
      t.datetime :applied_at
      t.datetime :reverted_at
      t.references :applied_by, foreign_key: { to_table: :users }
      t.integer :lock_version, null: false, default: 0
      t.timestamps
    end

    add_index :change_sets, :status
    add_index :change_sets, :source
    add_check_constraint :change_sets,
      "status IN ('proposed','applied','rejected','reverted')",
      name: "change_sets_status_check"
  end
end
