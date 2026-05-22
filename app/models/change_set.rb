class ChangeSet < ApplicationRecord
  # == Data Documentation ==
  # One operator-approved batch of typed DB ops + the inverse captured at apply.
  #
  # == Key Columns ==
  # status: string. proposed | applied | rejected | reverted. Lifecycle below.
  # summary: text (nullable). One-line human description of the batch.
  # source: string (nullable). Origin tag, e.g. "hosted-gbrain" | "agent".
  # instruction: text (nullable). The operator's original plain-English request.
  # ops: jsonb. Ordered array of op hashes to apply (shapes below).
  # inverse_ops: jsonb. Array captured at apply!, replayed by revert!.
  # blast_radius: integer (nullable). Rows touched (set on apply; delete cascades).
  # applied_at: datetime (nullable). When apply! succeeded.
  # reverted_at: datetime (nullable). When revert! succeeded.
  # applied_by_id: bigint (nullable). FK users — the operator who applied it.
  # lock_version: integer. Optimistic lock on the change_set row itself.
  #
  # == Status Lifecycle ==
  #   proposed ──apply!──> applied ──revert!──> reverted
  #         └────reject!──> rejected
  #
  # == JSONB Schemas ==
  # ops: Array of op hashes (see ChangeSetOpExecutor / ChangeSetOps::*):
  #   { op:"update", table:, id:, fields:{} }
  #   { op:"create", table:, attrs:{} }            # PK reusable via {ref: <idx>}
  #   { op:"delete", table:, id:, force?:bool }
  #   { op:"jsonb_array_upsert", table:, id:, field:, match_key:, entry:{} }
  #   { op:"jsonb_array_remove", table:, id:, field:, match:{} }
  # inverse_ops: Array captured at apply!, replayed (in order) by revert!.
  #
  # == Quirks ==
  # - apply!/revert! run the whole batch in ONE transaction. Partial apply is
  #   impossible by design — all ops commit or none do.
  # - apply! takes a row lock per touched row and enforces optimistic locking
  #   (op may carry "lock_version"); a concurrent edit raises StaleObjectError.
  # - inverse_ops is stored reversed so revert! replays straight through.
  # - Bulk/destructive guardrail: > MAX_OPS ops is refused outright; a
  #   destructive (any delete) or large (> LARGE_OPS_THRESHOLD) proposal
  #   demands typed human confirmation in the operator UI, never one click.
  #   Severity is classified here so GL is the source of truth the gbrain
  #   card reads — the brain cannot soften its own gate.
  STATUSES = %w[proposed applied rejected reverted].freeze

  # A delete fans out (children + jsonb endorsement entries) and is the
  # least cleanly reversible op — it always demands typed confirm.
  DESTRUCTIVE_OP_KINDS = %w[delete].freeze

  # Now that every table is editable, a change set CAN touch auth/permission
  # columns. Editing them is allowed, but writing one must never be a
  # one-click apply — it goes behind the same typed-confirm gate as a delete.
  # Keyed by table so an innocuous same-named column elsewhere (e.g.
  # newsroom_memberships.role) doesn't trip the gate.
  SENSITIVE_FIELDS = {
    "users" => %w[admin password_digest blocked_at]
  }.freeze
  # Past this many ops a single proposal is a smell — still appliable, but
  # only behind the typed-confirm gate so a runaway batch can't one-click.
  LARGE_OPS_THRESHOLD = 15
  # Hard ceiling. Bigger than this is rejected at save AND at apply — no
  # human path unlocks it; it must be split.
  MAX_OPS = 50

  belongs_to :applied_by, class_name: "User", optional: true

  validates :status, inclusion: { in: STATUSES }
  validate :ops_well_formed
  validate :ops_within_hard_cap

  scope :proposed, -> { where(status: "proposed") }
  scope :applied,  -> { where(status: "applied") }

  # operator drives the permission gate (the authenticated API principal —
  # the key the write request was made with). applied_by is the audit
  # record; it defaults to operator (the controller no longer accepts a
  # separate, unauthenticated actor — see Api::ChangeSetsController).
  def apply!(operator:, applied_by: nil, allow_force: false)
    raise "not proposed (#{status})" unless status == "proposed"
    if Array(ops).size > MAX_OPS
      raise ChangeSetOpExecutor::BlastRadiusExceeded,
        "change_set #{id} has #{Array(ops).size} ops (max #{MAX_OPS}); split it into smaller batches"
    end

    captured = []
    with_lock do
      transaction(requires_new: true) do
        ex = ChangeSetOpExecutor.new(operator: operator, allow_force: allow_force)
        Array(ops).each_with_index do |op, idx|
          inv = ex.execute!(op, idx: idx)
          captured << inv if inv
        end
        update!(status: "applied", inverse_ops: captured.reverse,
                applied_at: Time.current, applied_by: applied_by || operator,
                blast_radius: ex.blast_total)
      end
    end
    self
  end

  def revert!(operator:, applied_by: nil)
    raise "not applied (#{status})" unless status == "applied"

    # No MAX_OPS check here (unlike apply!): inverse_ops was captured from a
    # batch that already passed the cap at apply time, so it cannot exceed it.
    with_lock do
      transaction(requires_new: true) do
        ex = ChangeSetOpExecutor.new(operator: operator)
        Array(inverse_ops).each { |op| ex.execute_inverse!(op) }
        update!(status: "reverted", reverted_at: Time.current, applied_by: applied_by || operator)
      end
    end
    self
  end

  def reject!
    raise "not proposed (#{status})" unless status == "proposed"
    update!(status: "rejected")
    self
  end

  # Resolve refs + simulate each op against the *current* rows without
  # writing, returning before/after row snapshots for the operator preview.
  def dry_run!
    ex = ChangeSetOpExecutor.new(operator: nil)
    out = []
    transaction(requires_new: true) do
      Array(ops).each_with_index do |op, idx|
        op = op.deep_stringify_keys
        before = snapshot_target(ex, op)
        ex.execute!(op, idx: idx)
        out << { "op" => op["op"], "table" => op["table"],
                 "before" => before, "after" => snapshot_target(ex, op, created: true) }
      end
      raise ActiveRecord::Rollback
    end
    out
  end

  def preview_lines
    Array(ops).each_with_index.map do |op, i|
      op = op.deep_stringify_keys
      case op["op"]
      when "create" then "##{i + 1} CREATE #{op['table']} — #{op.dig('attrs', 'name') || op['attrs']&.keys&.join(', ')}"
      when "update" then "##{i + 1} UPDATE #{op['table']}##{op['id']} — #{Array(op['fields']&.keys).join(', ')}"
      when "delete" then "##{i + 1} DELETE #{op['table']}##{op['id']}"
      when "jsonb_array_upsert" then "##{i + 1} UPSERT #{op['table']}##{op['id']}.#{op['field']}[#{op['match_key']}=#{op.dig('entry', op['match_key']).inspect}]"
      when "jsonb_array_remove" then "##{i + 1} REMOVE #{op['table']}##{op['id']}.#{op['field']}[#{op['match'].inspect}]"
      else "##{i + 1} #{op['op'].upcase} #{op['table']}"
      end
    end
  end

  # ── Bulk/destructive classification (read by the operator UI) ──────

  def op_kinds
    Array(ops).map { |o| (o.respond_to?(:deep_stringify_keys) ? o.deep_stringify_keys : o)["op"] }
  end

  def destructive? = (op_kinds & DESTRUCTIVE_OP_KINDS).any?

  def large? = Array(ops).size > LARGE_OPS_THRESHOLD

  # True if any op writes an auth/permission column (see SENSITIVE_FIELDS) —
  # e.g. granting admin or clearing a block. Forces the typed-confirm gate.
  def sensitive?
    Array(ops).any? do |op|
      o = op.respond_to?(:deep_stringify_keys) ? op.deep_stringify_keys : op
      cols = SENSITIVE_FIELDS[o["table"].to_s]
      next false unless cols

      written = Array(o["fields"]&.keys) + Array(o["attrs"]&.keys)
      (written & cols).any?
    end
  end

  # A destructive, large, or auth-touching batch must NOT be a one-click
  # apply. The operator types a word to confirm — informational+physical
  # friction proportional to blast radius. Small safe edits stay 1-click.
  def requires_elevated_confirm? = destructive? || large? || sensitive?

  # The word the operator must type to apply a destructive/large batch.
  # NOT a security control — it's a static literal, not a nonce, so a
  # script could trivially supply it. It is purely a human speed bump:
  # the actual write gate is the `change_sets:write` API scope. Never
  # market type-to-confirm as anything stronger than friction.
  def confirm_token
    return nil unless requires_elevated_confirm?
    destructive? ? "DELETE" : "APPLY"
  end

  # Spell out what a delete actually destroys (cascade fan-out) so the
  # operator sees blast radius BEFORE the button, not after. Read-only;
  # never writes. Non-destructive ops get a one-line count.
  def consequence_lines
    Array(ops).each_with_index.flat_map do |op, i|
      op = op.respond_to?(:deep_stringify_keys) ? op.deep_stringify_keys : op
      next [] unless op["op"] == "delete"
      delete_consequences(op, i)
    end
  rescue StandardError => e
    Rails.logger.warn("[ChangeSet##{id}] consequence_lines failed: #{e.message}")
    []
  end

  # Rich per-op preview the operator sees BEFORE clicking Confirm: the
  # exact table/row, and for updates the current value → proposed value
  # (read-only — current values are read straight off the row, NOT via
  # the executor/dry_run, so this is safe on the render/poll path).
  # Deletes reuse the cascade line so blast radius is spelled out.
  def detail_lines
    ex = ChangeSetOpExecutor.new(operator: nil)
    Array(ops).each_with_index.map do |op, i|
      op = op.deep_stringify_keys
      n = i + 1
      case op["op"]
      when "update"
        klass = ex.klass_for(op["table"])
        row = klass.find_by(id: op["id"])
        label = row.try(:name).presence
        diffs = (op["fields"] || {}).map do |f, newv|
          "#{f}: #{fmt_val(row && row[f])} → #{fmt_val(newv)}"
        end
        "##{n} UPDATE #{op['table']}##{op['id']}#{label ? " (#{label})" : ''} — #{diffs.join('; ')}"
      when "create"
        attrs = (op["attrs"] || {}).map { |k, v| "#{k}=#{fmt_val(v)}" }.join(", ")
        "##{n} CREATE #{op['table']} — #{attrs}"
      when "delete"
        delete_consequences(op, i).first
      when "jsonb_array_upsert"
        "##{n} UPSERT #{op['table']}##{op['id']}.#{op['field']} [#{op['match_key']}=#{op.dig('entry', op['match_key']).inspect}]"
      when "jsonb_array_remove"
        "##{n} REMOVE #{op['table']}##{op['id']}.#{op['field']} [#{op['match'].inspect}]"
      else
        "##{n} #{op['op'].to_s.upcase} #{op['table']}"
      end
    end
  rescue StandardError => e
    Rails.logger.warn("[ChangeSet##{id}] detail_lines failed: #{e.message}")
    preview_lines
  end

  private

  # Compact, safe rendering of a field value for the preview. Strings get
  # quotes; everything else to_s; long/blob values truncated so a jsonb
  # column can't blow up the card.
  def fmt_val(v)
    return "(nil)" if v.nil?
    s = v.is_a?(String) ? v : v.inspect
    s = "#{s[0, 117]}…" if s.length > 120
    v.is_a?(String) ? %("#{s}") : s
  end

  def delete_consequences(op, idx)
    ex = ChangeSetOpExecutor.new(operator: nil)
    klass = ex.klass_for(op["table"])
    row = klass.find_by(id: op["id"])
    return ["##{idx + 1} DELETE #{op['table']}##{op['id']} — row not found (no-op)"] unless row

    label = row.try(:name).presence || "#{op['table']}##{op['id']}"
    parts = []
    ex.cascades_for(op["table"]).each do |c|
      ck = ex.klass_for(c[:table])
      n =
        case c[:kind]
        when :child_row
          ck.where(c[:fk] => op["id"]).count
        when :jsonb_array_entry
          ck.where("#{c[:field]} @> ?", [{ c[:match_key] => op["id"] }].to_json).count
        else 0
        end
      parts << "#{n} #{c[:table].humanize.downcase} #{c[:kind] == :jsonb_array_entry ? 'endorsement entries' : 'rows'}" if n.positive?
    end
    tail = parts.any? ? " — also removes #{parts.join(' AND ')}" : ""
    ["##{idx + 1} DELETE #{op['table']} '#{label}'#{tail}"]
  end

  def ops_within_hard_cap
    return unless ops.is_a?(Array)
    return if ops.size <= MAX_OPS

    errors.add(:ops, "has #{ops.size} ops (max #{MAX_OPS}) — split into smaller change sets")
  end

  def snapshot_target(ex, op, created: false)
    return nil if op["op"] == "create" && !created
    klass = ex.klass_for(op["table"])
    id = op["id"] && ex.deep_resolve_refs(op["id"])
    id ||= (created && op["op"] == "create" ? klass.order(id: :desc).limit(1).pick(:id) : nil)
    id && klass.find_by(id: id)&.attributes
  rescue StandardError
    nil
  end

  def ops_well_formed
    unless ops.is_a?(Array) && ops.any?
      return errors.add(:ops, "must be a non-empty array")
    end
    ops.each_with_index do |op, i|
      o = op.respond_to?(:deep_stringify_keys) ? op.deep_stringify_keys : {}
      errors.add(:ops, "##{i} missing :op") if o["op"].blank?
      errors.add(:ops, "##{i} missing :table") if o["table"].blank? && o["op"] != "restore"
    end
  end
end
