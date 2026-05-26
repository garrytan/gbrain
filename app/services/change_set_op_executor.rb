# Runs one typed op against the DB and returns its inverse. Owns the
# editable-table gate, the cascade manifest, cross-op {ref} resolution, and
# optimistic-lock enforcement.
#
# ─── Editability ───────────────────────────────────────────────
#
# Any application table and column is editable EXCEPT the system /
# infrastructure tables in PROTECTED_TABLES. There is no per-table column
# allowlist and no newsroom gate: the safety model is propose + confirm —
# the brain can only PROPOSE a change set (over MCP), and a human operator
# reviews and confirms it before anything is written. The bulk/destructive
# gating still applies regardless of table (see ChangeSet): > MAX_OPS is
# refused outright, and any delete or a large batch demands typed human
# confirmation.
#
# ─── Op dispatch ───────────────────────────────────────────────
#
#   execute!(op, idx:)                 execute_inverse!(inv_op)
#     │  gate: not a protected table     │  (no gating — replays a
#     │  resolve {ref} placeholders      │   previously-captured inverse)
#     ▼                                  ▼
#   ChangeSetOps::{Update,Create,Delete,JsonbUpsert,JsonbRemove}
#                              │
#                              ▼ returns inverse op hash
#   Delete → Restore (original pk if free, else new pk + rewire children)
#   jsonb_* → JsonbSet (write prior array back, exact)
#
class ChangeSetOpExecutor
  class NotEditable < StandardError; end
  # Retained for caller `rescue` compatibility (Api::ChangeSetsController,
  # ApplyChangeSetTool). No longer raised — the newsroom gate is gone.
  class NotPermitted < StandardError; end
  class BlastRadiusExceeded < StandardError; end

  # System / infrastructure tables a change set must never touch — editing
  # them would break Rails, the job queue, or the bridge's own audit trail.
  # Everything else is fair game (a human still confirms each change set).
  PROTECTED_TABLES = %w[
    schema_migrations ar_internal_metadata
    change_sets sessions
  ].freeze

  # Tables whose names carry an infrastructure prefix are also protected
  # (Solid Queue / Cache / Cable back the job queue, cache, and websockets).
  PROTECTED_PREFIXES = %w[solid_].freeze

  # Gate on a *real* table name (the name of an existing DB table) — NOT a
  # raw proposed string. `assert_editable!` resolves the model first and
  # passes `klass.table_name` here, so a non-canonical alias ("change_set",
  # "Session") that classifies to a protected model cannot slip the gate.
  def self.protected_table?(table)
    t = table.to_s
    PROTECTED_TABLES.include?(t) || PROTECTED_PREFIXES.any? { |p| t.start_with?(p) }
  end

  # Delete cascade manifest: when a row in one of these tables is deleted,
  # its dependents are snapshotted so revert can restore them. Tables not
  # listed have no managed cascade — a delete blocked by a DB foreign-key
  # constraint fails the apply cleanly (the transaction rolls back) rather
  # than orphaning rows.
  CASCADES = {
    "races"  => [{ kind: :child_row, table: "candidacies", fk: "race_id" }],
    "people" => [{ kind: :child_row, table: "candidacies", fk: "person_id" }],
    "organizations" => [
      { kind: :jsonb_array_entry, table: "candidacies",     field: "endorsements", match_key: "org_id" },
      { kind: :jsonb_array_entry, table: "ballot_measures", field: "endorsements", match_key: "org_id" }
    ]
  }.freeze

  OP_CLASSES = {
    "update"             => ChangeSetOps::Update,
    "create"             => ChangeSetOps::Create,
    "delete"             => ChangeSetOps::Delete,
    "restore"            => ChangeSetOps::Restore,
    "jsonb_array_upsert" => ChangeSetOps::JsonbUpsert,
    "jsonb_array_remove" => ChangeSetOps::JsonbRemove,
    "jsonb_set"          => ChangeSetOps::JsonbSet
  }.freeze

  # The voter-guide tables the propose agent edits in almost every change set.
  # Their real columns are listed in the agent prompt so it never has to guess
  # a column name (any OTHER table is still editable — see editable_columns_doc).
  CORE_EDITABLE_TABLES = %w[
    organizations people candidacies races ballot_measures elections
  ].freeze

  # Editability summary interpolated into the propose agent's prompt and the
  # propose tool description. The core tables' columns are read live from the
  # schema, so the prompt can never drift from the actual DB.
  def self.editable_columns_doc
    listed = CORE_EDITABLE_TABLES.filter_map do |t|
      klass = t.classify.safe_constantize
      next unless klass.respond_to?(:column_names)

      cols = klass.column_names - %w[id created_at updated_at lock_version]
      "  #{t}: #{cols.join(', ')}"
    end

    "Any Garry's List table and column can be edited — a human operator " \
    "reviews and confirms every change set before it is applied (you only " \
    "propose it). The ONLY off-limits tables are system/infrastructure " \
    "tables (#{PROTECTED_TABLES.join(', ')}, and any solid_* table).\n\n" \
    "Column names must be EXACT. The core voter-guide tables and their real " \
    "columns:\n#{listed.join("\n")}\n\n" \
    "For any OTHER table (action_groups, newsrooms, posts, articles, " \
    "users, anything else), call `describe_table` on it first to get its " \
    "real column names + types before writing fields. The bridge will " \
    "accept ops against any non-system table; describe_table is how you " \
    "find out what to put in them. Never invent a column name.\n\n" \
    "Keep a change set focused; a delete, or a batch larger than " \
    "#{ChangeSet::LARGE_OPS_THRESHOLD} ops, requires the operator to type " \
    "a confirmation word."
  end

  attr_reader :blast_total

  def initialize(operator: nil, allow_force: false)
    @operator = operator
    @allow_force = allow_force
    @ref_pks = {}
    @blast_total = 0
  end

  # Ops that exist ONLY as captured inverses — never proposable. Letting a
  # proposed op of this kind through execute! would bypass the editable
  # gate (restore → raw INSERT into any table).
  INVERSE_ONLY = %w[restore jsonb_set].freeze

  # Forward op: gate, then dispatch. Returns the inverse op hash.
  def execute!(op, idx:)
    op = op.deep_stringify_keys
    kind = op.fetch("op")
    tbl = op["table"]

    if INVERSE_ONLY.include?(kind)
      raise NotEditable, "#{kind} is an inverse-only op and cannot be proposed"
    end

    assert_editable!(tbl)

    op_class(kind).new(self, op, idx: idx).execute!
  end

  # Replay a previously-captured inverse op. The inverse was produced by an
  # already-permitted forward op, but inverse_ops is stored as JSONB on a
  # row — re-assert the table gate so a tampered inverse can't widen the
  # blast surface (defense in depth).
  def execute_inverse!(op)
    op = op.deep_stringify_keys
    assert_editable!(op["table"]) if op["table"].present?
    op_class(op.fetch("op")).new(self, op, idx: nil).execute!
  end

  # Resolve a table name (or non-canonical alias) to its ActiveRecord model.
  # The result is ALWAYS an ApplicationRecord subclass — `constantize` on an
  # arbitrary string could otherwise hand back any constant (Kernel, File),
  # which is both wrong and a needless class-resolution gadget.
  def klass_for(table)
    k = table.to_s.classify.constantize
    raise NotEditable, "no ActiveRecord model for table #{table.inspect}" unless ar_model?(k)

    k
  rescue NameError
    raise NotEditable, "no ActiveRecord model for table #{table.inspect}"
  end
  alias klass_for_table klass_for

  def cascades_for(table) = CASCADES.fetch(table, [])

  def allow_force? = @allow_force

  def register_pk(idx, pk) = (@ref_pks[idx] = pk if idx)

  def add_blast(n) = (@blast_total += n)

  # Recurse into hashes/arrays replacing {"ref" => N} with the PK assigned by
  # the Nth op in this change set. Top-level scalars pass through.
  def deep_resolve_refs(value)
    case value
    when Hash
      if value.keys.map(&:to_s) == ["ref"]
        ref = value["ref"] || value[:ref]
        @ref_pks.fetch(ref) { raise KeyError, "unresolved {ref: #{ref}} (no PK registered)" }
      else
        value.transform_values { |v| deep_resolve_refs(v) }
      end
    when Array
      value.map { |v| deep_resolve_refs(v) }
    else
      value
    end
  end

  def assert_lock_version!(row, expected)
    return if expected.nil?
    actual = row.respond_to?(:lock_version) ? row.lock_version : nil
    return if actual.nil?
    return if actual.to_i == expected.to_i

    raise ActiveRecord::StaleObjectError.new(row, "apply ChangeSet op")
  end

  private

  def op_class(kind)
    OP_CLASSES.fetch(kind) { raise NotEditable, "unknown op: #{kind.inspect}" }
  end

  # The only table-level gate: system/infrastructure tables are off-limits.
  # Any other table (and any column on it) is editable — a human confirms
  # the change set, and ChangeSet's bulk/destructive gating still applies.
  #
  # The gate runs against the *resolved model's real table name*, never the
  # raw proposed string: "change_set", "Change_Set", "ChangeSet" all
  # classify to the ChangeSet model whose table_name is "change_sets" — so
  # every alias of a protected table is refused, not just its canonical form.
  def assert_editable!(table)
    raise NotEditable, "table not editable: #{table.inspect}" if table.blank?

    real = klass_for(table).table_name
    return unless self.class.protected_table?(real)

    raise NotEditable,
      "table not editable: #{real.inspect} — system/infrastructure tables " \
      "cannot be changed through the edit bridge"
  end

  def ar_model?(const)
    const.is_a?(Class) && const < ApplicationRecord
  end
end
