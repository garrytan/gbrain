require "test_helper"

# The CASCADES manifest (ChangeSetOpExecutor) is hand-maintained: when a row
# in one of those tables is deleted, its dependents are snapshotted so revert
# can restore them. This test guards against the manifest drifting from the
# schema.
#
# (The bridge no longer uses a fixed editable-table allowlist — any
# non-system table is editable — so the old "every inbound FK to an editable
# table is accounted for" check no longer applies. CASCADES is now a
# revert-fidelity aid for the tables that have it; tables without a CASCADES
# entry rely on the database's own FK constraints on delete.)
class ChangeSetCascadeParityTest < ActiveSupport::TestCase
  # Brad review: catch CASCADES entries pointing at FKs/columns that no
  # longer exist. A stale entry → revert silently fails to restore children.
  test "every CASCADES entry resolves to a real FK / column in the current schema" do
    conn = ActiveRecord::Base.connection
    stale = []

    ChangeSetOpExecutor::CASCADES.each do |parent, rules|
      rules.each do |rule|
        case rule[:kind]
        when :child_row
          # The child table must have a real FK column referencing the parent.
          fk_exists = conn.exec_query(<<~SQL).first
            SELECT 1
            FROM pg_constraint c
            JOIN pg_class child  ON child.oid  = c.conrelid
            JOIN pg_class parent ON parent.oid = c.confrelid
            JOIN pg_attribute a  ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
            WHERE c.contype = 'f'
              AND child.relname  = #{conn.quote(rule[:table])}
              AND parent.relname = #{conn.quote(parent)}
              AND a.attname      = #{conn.quote(rule[:fk])}
            LIMIT 1
          SQL
          stale << "#{parent}: child_row #{rule[:table]}.#{rule[:fk]} — no such FK" unless fk_exists

        when :jsonb_array_entry
          # The jsonb field column must exist on the table.
          col = conn.columns(rule[:table]).find { |c| c.name == rule[:field] }
          stale << "#{parent}: jsonb_array_entry #{rule[:table]}.#{rule[:field]} — no such column" unless col

        else
          stale << "#{parent}: unknown cascade kind #{rule[:kind].inspect}"
        end
      end
    end

    assert stale.empty?, <<~MSG
      Stale ChangeSetOpExecutor::CASCADES entr(ies) — pointing at FKs/columns
      that no longer exist in the schema:
        #{stale.join("\n  ")}

      A stale cascade makes revert silently fail to restore children. Update
      CASCADES to match the current schema.
    MSG
  end
end
