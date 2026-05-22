module ChangeSetOps
  # create(table, attrs) — insert a row. The assigned PK is stashed in the
  # executor's ref table so later ops in the same change set can reference it
  # via {"ref" => <this op's idx>}. Inverse deletes the created row.
  #
  #   { op: "create", table: "races", attrs: { name: "LA Mayor", ... } }
  class Create < Base
    def execute!
      attrs = resolved(@op.fetch("attrs")).stringify_keys
      assert_real_columns!(attrs.keys)
      row = klass.new(attrs)
      row.save!

      @executor.register_pk(@idx, row.id)

      { "op" => "delete", "table" => table, "id" => row.id, "_created" => true }
    end
  end
end
