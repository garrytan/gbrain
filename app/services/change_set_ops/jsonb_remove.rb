module ChangeSetOps
  # jsonb_array_remove(table, id, field, match) — drop every array element
  # matching all key/value pairs in `match`. Inverse is a jsonb_set back to
  # the captured prior array (exact).
  #
  #   { op: "jsonb_array_remove", table: "candidacies", id: 5163,
  #     field: "endorsements", match: { org_id: 84 } }
  class JsonbRemove < Base
    def execute!
      id = resolved(@op.fetch("id"))
      field = @op.fetch("field")
      match = resolved(@op.fetch("match"))

      row = klass.lock.find(id)
      prior = Array(row[field]).map(&:dup)

      arr = Array(row[field]).reject do |x|
        x.is_a?(Hash) && match.all? { |k, v| x[k.to_s].to_s == v.to_s }
      end
      row.update_column(field, arr)

      { "op" => "jsonb_set", "table" => table, "id" => id, "field" => field, "value" => prior }
    end
  end
end
