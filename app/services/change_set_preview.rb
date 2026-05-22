# Renders the human-readable proposal text the propose tools return to the
# MCP caller. Single source so both propose tools stay identical.
#
# This is prose for the agent/operator to read. The authoritative,
# machine-readable status + severity + previews come from
# GET /api/change_sets/:id — a host UI should fetch that, never parse this.
# (The old `[GL-CHANGESET id=… confirm=…]` marker line was a hook for the
# now-closed gbrain LiveView regex; nothing parses it anymore, so it's gone.
# Brad review.)
module ChangeSetPreview
  module_function

  def render(cs)
    lines = []
    lines << "Proposed change_set #{cs.id} (#{cs.ops.size} ops):"
    lines.concat(cs.preview_lines)

    consequences = cs.consequence_lines
    if consequences.any?
      lines << "Consequences:"
      lines.concat(consequences)
    end

    if cs.requires_elevated_confirm?
      why = cs.destructive? ? "destructive (deletes data)" : "large (#{cs.ops.size} ops)"
      lines << "⚠ This change set is #{why}. The operator must TYPE " \
               "\"#{cs.confirm_token}\" to confirm — it cannot be one-click applied."
    end

    # The host UI renders a Confirm/Reject card when the operator-facing
    # reply names the change set by number — so the brain MUST echo it.
    lines << "When you reply to the operator, refer to this explicitly as " \
             "\"change set ##{cs.id}\" so the review card appears for them. " \
             "Do NOT apply it yourself — only the operator can, from that card."
    lines.join("\n")
  end
end
