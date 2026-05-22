module ChangeSetOps
  # update(table, id, fields) — read current values for the touched columns,
  # write the new ones. Inverse restores the prior values.
  #
  #   { op: "update", table: "organizations", id: 84,
  #     fields: { logo_url: "/x.png" } }
  class Update < Base
    def execute!
      id = resolved(@op.fetch("id"))
      fields = resolved(@op.fetch("fields")).stringify_keys
      assert_real_columns!(fields.keys)
      row = klass.lock.find(id)

      prior = {}
      fields.each_key { |k| prior[k] = row.public_send(k) }

      @executor.assert_lock_version!(row, @op["lock_version"])
      row.update!(fields)

      { "op" => "update", "table" => table, "id" => id, "fields" => prior }
    end
  end
end
