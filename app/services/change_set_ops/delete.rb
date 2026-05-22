module ChangeSetOps
  # delete(table, id) — snapshot the parent row plus every dependent declared
  # in CASCADES (child rows by FK; jsonb endorsement entries by match_key),
  # refuse if blast radius > MAX unless force, then delete dependents then
  # parent. Inverse is a "restore" op carrying the full snapshot bundle.
  class Delete < Base
    # Dropped from 200 → 25: 200 rows is a migration, not "one human
    # action." Past this the elevated operator path must explicitly
    # unlock via allow_force (typed confirm), never the proposing brain.
    MAX_BLAST = 25

    def execute!
      id = resolved(@op.fetch("id"))
      parent = klass.find(id)
      parent_attrs = parent.attributes

      dep_rows = []
      dep_entries = []
      @executor.cascades_for(table).each do |c|
        case c[:kind]
        when :child_row
          ck = @executor.klass_for(c[:table])
          ck.where(c[:fk] => id).find_each do |child|
            dep_rows << { "table" => c[:table], "attrs" => child.attributes }
          end
        when :jsonb_array_entry
          ek = @executor.klass_for(c[:table])
          ek.where("#{c[:field]} @> ?", [{ c[:match_key] => id }].to_json).find_each do |owner|
            arr = Array(owner[c[:field]])
            arr.each do |entry|
              next unless entry.is_a?(Hash) && entry[c[:match_key]].to_s == id.to_s
              dep_entries << { "table" => c[:table], "id" => owner.id,
                               "field" => c[:field], "entry" => entry }
            end
          end
        end
      end

      # Inbound FK children NOT covered by the CASCADES manifest. The manifest
      # snapshots its children so revert can restore them; uncovered children
      # are either silently cascade-deleted by the DB (revert can't bring them
      # back) or block the delete with a raw FK violation. Either way the
      # proposing brain must not one-click it — gate behind elevated confirm.
      uncovered = uncovered_child_counts(id)

      # `@op["force"]` is INTENTIONALLY ignored: force is a human-only
      # escalation. The proposing brain setting force:true in the op must
      # never bypass the cap — only the operator's typed-confirm path
      # (Api::ChangeSetsController → allow_force) can unlock it.
      blast = 1 + dep_rows.size + dep_entries.size + uncovered.sum { |_t, n| n }
      if uncovered.any? && !@executor.allow_force?
        detail = uncovered.map { |t, n| "#{n} #{t}" }.join(", ")
        raise ChangeSetOpExecutor::BlastRadiusExceeded,
          "delete #{table}##{id} has dependent rows the bridge cannot snapshot " \
          "for revert (#{detail}); requires elevated operator confirmation"
      end
      if blast > MAX_BLAST && !@executor.allow_force?
        raise ChangeSetOpExecutor::BlastRadiusExceeded,
          "delete #{table}##{id} would touch #{blast} rows (max #{MAX_BLAST}); " \
          "requires elevated operator confirmation"
      end
      @executor.add_blast(blast)

      # Remove jsonb entries, then child rows, then parent.
      dep_entries.group_by { |e| [e["table"], e["id"], e["field"]] }.each do |(tbl, oid, field), entries|
        ok = @executor.klass_for(tbl)
        owner = ok.find(oid)
        remaining = Array(owner[field]).reject do |x|
          entries.any? { |e| x == e["entry"] }
        end
        owner.update_column(field, remaining)
      end
      dep_rows.reverse_each do |dr|
        @executor.klass_for(dr["table"]).where(id: dr["attrs"]["id"]).delete_all
      end
      parent.destroy!

      {
        "op" => "restore", "table" => table,
        "parent" => parent_attrs,
        "dependent_rows" => dep_rows,
        "dependent_jsonb_entries" => dep_entries
      }
    end

    private

    # [[child_table, count], ...] for inbound FK children of `table` that the
    # CASCADES manifest does NOT cover. Empty when every inbound FK is either
    # managed or has no rows pointing at this id.
    def uncovered_child_counts(id)
      managed = @executor.cascades_for(table)
                         .select { |c| c[:kind] == :child_row }
                         .map { |c| c[:table] }

      inbound_foreign_keys.reject { |fk| managed.include?(fk[:table]) }.filter_map do |fk|
        n = conn.select_value(
          "SELECT COUNT(*) FROM #{conn.quote_table_name(fk[:table])} " \
          "WHERE #{conn.quote_column_name(fk[:column])} = #{conn.quote(id)}"
        ).to_i
        [fk[:table], n] if n.positive?
      end
    end

    # Every FK constraint in the schema that points AT `table`, as
    # [{ table:, column: }]. pg_constraint walk — Rails' connection.foreign_keys
    # only reports a table's OUTbound FKs.
    def inbound_foreign_keys
      conn.exec_query(<<~SQL).map { |r| { table: r["from_table"], column: r["fk_col"] } }
        SELECT cl.relname AS from_table, a.attname AS fk_col
        FROM pg_constraint c
        JOIN pg_class cl ON cl.oid = c.conrelid
        JOIN pg_class tg ON tg.oid = c.confrelid
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
        WHERE c.contype = 'f' AND tg.relname = #{conn.quote(table)}
      SQL
    end
  end
end
