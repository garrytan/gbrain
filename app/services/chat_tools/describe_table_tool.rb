module ChatTools
  # Describe an arbitrary Garry's List table's columns + types so the propose
  # agent can write a ChangeSet op for tables outside the voter-guide core
  # without guessing column names.
  #
  # Read-only by design. Resolves the table name through the same
  # ApplicationRecord-only path the executor uses, refuses system tables
  # the executor would refuse anyway, and never touches data — just the
  # schema. Returns a plain-text manifest the agent can read directly.
  class DescribeTableTool < BaseTool
    # Columns every AR table has that the agent should never write directly.
    SUPPRESS = %w[id created_at updated_at lock_version].freeze

    def self.name = "describe_table"
    def self.terminal? = false

    def self.description
      "Return the column names + types for a Garry's List table so you can " \
      "build a ChangeSet op against it. Use this for ANY table not listed " \
      "in the propose-agent prompt before writing fields you aren't sure " \
      "exist. Accepts the canonical table name (e.g. action_groups, " \
      "newsrooms, posts) or the model name (ActionGroup, Newsroom, Post)."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          table: { type: "string",
                   description: "Table or model name (action_groups OR ActionGroup)" }
        },
        required: %w[table]
      }
    end

    def call(input)
      raw = input["table"].to_s.strip
      return "Error: table is required." if raw.empty?

      if ChangeSetOpExecutor.protected_table?(raw)
        return "Refused: #{raw.inspect} is a system/infrastructure table and " \
               "cannot be edited via a ChangeSet (see ChangeSetOpExecutor::PROTECTED_TABLES)."
      end

      klass = resolve_model(raw)
      return "Unknown table: #{raw.inspect}. No ApplicationRecord model resolves from that name." unless klass

      if ChangeSetOpExecutor.protected_table?(klass.table_name)
        return "Refused: #{klass.table_name.inspect} is a system/infrastructure table."
      end

      format_manifest(klass)
    end

    private

    def resolve_model(raw)
      k = raw.classify.safe_constantize
      return k if k.is_a?(Class) && k < ApplicationRecord

      nil
    end

    def format_manifest(klass)
      cols = klass.columns_hash
      writeable = klass.column_names - SUPPRESS
      lines = writeable.map do |name|
        col = cols[name]
        "  #{name} (#{col_summary(col)})"
      end

      "Table: #{klass.table_name} (model: #{klass.name})\n" \
      "Editable columns (write any of these in your op's fields/attrs):\n" \
      "#{lines.join("\n")}\n" \
      "Implicit columns (set automatically — DO NOT include in ops): " \
      "#{(SUPPRESS & klass.column_names).join(', ')}"
    end

    def col_summary(col)
      return "?" unless col

      type = col.type.to_s
      type += ", nullable" if col.null
      type += ", default=#{col.default.inspect}" unless col.default.nil?
      type
    end
  end
end
