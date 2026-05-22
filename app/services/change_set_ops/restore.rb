module ChangeSetOps
  # restore(table, parent, dependent_rows, dependent_jsonb_entries) — the
  # inverse of delete. Re-insert the parent at its ORIGINAL pk if that pk is
  # free; if something else took it, insert at a fresh pk and rewire the
  # cascaded children/jsonb entries to the new pk (the A2 decision). Inverse
  # is a delete, so revert-of-a-revert works.
  class Restore < Base
    def execute!
      parent_attrs = @op.fetch("parent")
      original_id = parent_attrs["id"]
      pk_free = klass.where(id: original_id).none?
      target_id = pk_free ? original_id : nil

      sql = JsonbInsertBuilder.new(klass, parent_attrs, id: target_id).to_sql
      new_id = conn.exec_query(sql).first.fetch(klass.primary_key)

      remap = !pk_free

      Array(@op["dependent_rows"]).each do |dr|
        dk = @executor.klass_for(dr["table"])
        attrs = dr["attrs"].dup
        if remap
          fk = @executor.cascades_for(table).find { |c| c[:kind] == :child_row && c[:table] == dr["table"] }&.dig(:fk)
          attrs[fk] = new_id if fk
        end
        conn.exec_query(JsonbInsertBuilder.new(dk, attrs, id: attrs["id"]).to_sql)
      end

      Array(@op["dependent_jsonb_entries"]).each do |de|
        ok = @executor.klass_for(de["table"])
        owner = ok.find_by(id: de["id"]) or next
        entry = de["entry"].dup
        if remap
          mk = @executor.cascades_for(table).find { |c| c[:kind] == :jsonb_array_entry && c[:table] == de["table"] }&.dig(:match_key)
          if mk.nil? || !entry.key?(mk)
            raise ChangeSetOpExecutor::NotEditable,
              "cannot rewire jsonb entry on #{de['table']}: missing match_key " \
              "#{mk.inspect} (would dangle to reused pk #{new_id})"
          end
          entry[mk] = new_id
        end
        arr = Array(owner[de["field"]])
        arr << entry unless arr.include?(entry)
        owner.update_column(de["field"], arr)
      end

      { "op" => "delete", "table" => table, "id" => new_id }
    end
  end
end
