module ChangeSetOps
  # jsonb_set(table, id, field, value) — overwrite a jsonb array/object field
  # wholesale. Used as the universal inverse for jsonb_array_upsert /
  # jsonb_array_remove: capturing the entire prior array and writing it back
  # is provably exact, vs. reconstructing per-entry deltas (the bug that
  # burned us before). Self-inverse: returns a jsonb_set to the prior value.
  class JsonbSet < Base
    def execute!
      id = resolved(@op.fetch("id"))
      field = @op.fetch("field")
      row = klass.lock.find(id)
      prior = row[field]
      row.update_column(field, resolved(@op.fetch("value")))
      { "op" => "jsonb_set", "table" => table, "id" => id, "field" => field, "value" => prior }
    end
  end
end
