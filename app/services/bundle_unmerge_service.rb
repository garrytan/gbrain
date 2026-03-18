# Reverses a bundle merge by removing copied items from the target
# and restoring the source bundle to unmerged state.
#
# Uses DedupMergeLog.copied_source_ids when available (primary path).
# Falls back to source/target intersection when audit log is missing
# (pre-audit-log merges only — logs a warning since this can over-remove).
#
# Blocked when the target post is published (live content shouldn't change).
#
class BundleUnmergeService
  def initialize(source_bundle)
    @source_bundle = source_bundle
    @target_bundle = source_bundle.merged_into
  end

  def unmerge!
    raise "Bundle is not merged" unless @source_bundle.merged?
    raise "No target bundle" unless @target_bundle
    raise "Target post is published — cannot undo merge" if @target_bundle.post&.published?

    copied_ids = find_copied_source_ids

    ActiveRecord::Base.transaction do
      # Remove copied items from target
      if copied_ids.any?
        @target_bundle.content_bundle_items
          .where(content_source_id: copied_ids)
          .destroy_all
      end

      # Restore source bundle
      @source_bundle.update!(merged_into: nil, merged_at: nil)

      # Restore source post to draft
      if @source_bundle.post&.archived?
        @source_bundle.post.update!(status: "draft")
      end
    end

    # After transaction: rebuild target metadata + queue regen
    ContentBundleBuilder.rebuild_metadata(@target_bundle)
    @target_bundle.update!(formatted_context: nil, context_generated_at: nil)
    PostReingestJob.perform_later(@target_bundle.post.id) if @target_bundle.post
  end

  private

  def find_copied_source_ids
    # Primary: from audit log
    log = DedupMergeLog.find_by(
      source_bundle: @source_bundle,
      target_bundle: @target_bundle,
      action: "merged"
    )
    return log.copied_source_ids if log&.copied_source_ids.present?

    # Fallback: reconstruct from source bundle's items (may over-remove shared items)
    Rails.logger.warn(
      "BundleUnmergeService: no audit log for Bundle##{@source_bundle.id} → " \
      "Bundle##{@target_bundle.id}, using fallback reconstruction"
    )
    source_ids = @source_bundle.content_bundle_items.pluck(:content_source_id).to_set
    target_ids = @target_bundle.content_bundle_items.pluck(:content_source_id).to_set
    (source_ids & target_ids).to_a
  end
end
