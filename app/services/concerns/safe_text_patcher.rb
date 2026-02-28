# Safe text patching: exact-match string replacement with unique-occurrence guard.
#
# Extracted from SourceAuditService for reuse across:
# - SourceAuditService (Phase 3 source audit, auto-apply)
# - apply_fact_check controller action (fact-check review, admin-accepted corrections)
#
# Each patch must have :original_text and :patched_text.
# Only applied if original_text appears exactly once in the body (prevents ambiguous edits).
#
# Usage:
#   result = SafeTextPatcher.apply_patches(body, patches)
#   result[:patched_body]   # the modified body
#   result[:applied_count]  # how many patches were applied
#   result[:skipped_count]  # how many were skipped (missing, duplicate, or unchanged)
#
module SafeTextPatcher
  module_function

  def apply_patches(body, patches)
    result = body.dup
    applied = 0
    skipped = 0

    patches.each do |patch|
      original = patch[:original_text]
      replacement = patch[:patched_text]

      if original.blank? || replacement.blank? || original == replacement
        skipped += 1
        next
      end

      occurrences = result.scan(original).size
      if occurrences == 1
        result = result.sub(original, replacement)
        patch[:applied] = true
        applied += 1
      else
        skipped += 1
      end
    end

    { patched_body: result, applied_count: applied, skipped_count: skipped }
  end
end
