module ChangeSetOps
  # jsonb_array_upsert(table, id, field, match_key, entry) — replace the array
  # element whose match_key equals entry[match_key], or append if none.
  # Inverse is a jsonb_set back to the captured prior array (exact).
  #
  #   { op: "jsonb_array_upsert", table: "candidacies", id: 5163,
  #     field: "endorsements", match_key: "org_id",
  #     entry: { org_id: {ref: 0}, position: "endorse", source_url: "..." } }
  class JsonbUpsert < Base
    def execute!
      id = resolved(@op.fetch("id"))
      field = @op.fetch("field")
      match_key = @op.fetch("match_key")
      entry = resolved(@op.fetch("entry"))

      row = klass.lock.find(id)
      prior = Array(row[field]).map(&:dup)

      arr = Array(row[field]).reject do |x|
        x.is_a?(Hash) && x[match_key].to_s == entry[match_key].to_s
      end
      arr << entry
      row.update_column(field, arr)

      { "op" => "jsonb_set", "table" => table, "id" => id, "field" => field, "value" => prior }
    end
  end
end
