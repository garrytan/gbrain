# Builds a raw INSERT for restoring a deleted row at a chosen primary key.
#
# ActiveRecord's quoting can't round-trip Array/Hash values into jsonb columns
# (it stringifies them), so jsonb columns are JSON-encoded and ::jsonb-cast
# explicitly. Used only by ChangeSetOps::Delete's inverse (row restore).
#
#   JsonbInsertBuilder.new(Organization, row_hash, id: 84).to_sql
#   => INSERT INTO organizations (...) OVERRIDING SYSTEM VALUE
#      VALUES (...) ...
#
# `id:` is optional. When given, the row is forced to that PK (OVERRIDING
# SYSTEM VALUE so an identity column accepts the explicit value). When nil,
# the id column is omitted and the sequence assigns a fresh PK.
class JsonbInsertBuilder
  def initialize(klass, attributes, id: nil)
    @klass = klass
    @attributes = attributes.stringify_keys
    @forced_id = id
  end

  def to_sql
    conn = @klass.connection
    table = conn.quote_table_name(@klass.table_name)

    cols = @attributes.dup
    if @forced_id
      cols["id"] = @forced_id
    else
      cols.delete("id")
    end

    columns = cols.keys
    quoted_cols = columns.map { |c| conn.quote_column_name(c) }.join(", ")
    values = columns.map { |c| literal_for(conn, c, cols[c]) }.join(", ")

    overriding = @forced_id ? " OVERRIDING SYSTEM VALUE" : ""
    pk = conn.quote_column_name(@klass.primary_key)
    "INSERT INTO #{table} (#{quoted_cols})#{overriding} VALUES (#{values}) RETURNING #{pk}"
  end

  private

  def literal_for(conn, column_name, value)
    col = @klass.columns_hash[column_name]
    if col && col.type == :jsonb
      return "NULL" if value.nil?
      "#{conn.quote(value.to_json)}::jsonb"
    elsif value.is_a?(Array) || value.is_a?(Hash)
      "#{conn.quote(value.to_json)}::jsonb"
    else
      conn.quote(value)
    end
  end
end
