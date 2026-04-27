# Executes admin-initiated merge of duplicate bundles.
#
# Called when admin clicks "Merge" on the Merge Review page.
# For each pending candidate in the group:
#   1. Copy unique ContentBundleItems to anchor's bundle
#   2. Reject the candidate's post (audit trail, not deleted)
#   3. Mark candidate as merged
# Then:
#   4. Mark group as merged
#   5. Rebuild anchor bundle metadata + clear context cache
#   6. Queue PostReingestJob for anchor post regen
#
class BundleMergeService
  def initialize(group, merged_by:)
    @group = group
    @anchor_post = group.anchor_post
    @anchor_bundle = @anchor_post.content_bundle
    @merged_by = merged_by
  end

  def merge!
    raise "Group is not pending" unless @group.pending?
    raise "Anchor post has no content bundle" unless @anchor_bundle

    ActiveRecord::Base.transaction do
      @group.bundle_merge_candidates.pending.includes(content_bundle: :content_bundle_items).each do |candidate|
        merge_candidate!(candidate)
      end

      @group.update!(
        status: :merged,
        merged_at: Time.current,
        merged_by: @merged_by
      )
    end

    # After transaction: rebuild metadata and queue regen
    @anchor_bundle.update!(formatted_context: nil, context_generated_at: nil)
    ContentBundleBuilder.rebuild_metadata(@anchor_bundle)
    PostReingestJob.perform_later(@anchor_post.id)
  end

  private

  def merge_candidate!(candidate)
    bundle = candidate.content_bundle
    # Lock in ID order — consistent with BundleDedupService to prevent deadlocks
    first, second = [bundle, @anchor_bundle].sort_by(&:id)
    first.lock!
    second.lock!
    return if bundle.merged?  # Already handled by another process
    return if @anchor_bundle.merged?  # Anchor was deduped into another bundle

    # Defense-in-depth: refuse cross-newsroom merges. The model validation
    # already blocks the update, but bailing here avoids partial state and
    # surfaces the misuse loud and early.
    if bundle.newsroom_id != @anchor_bundle.newsroom_id
      Rails.logger.error(
        "[BundleMergeService] refusing cross-newsroom merge: bundle##{bundle.id}=newsroom##{bundle.newsroom_id}, anchor##{@anchor_bundle.id}=newsroom##{@anchor_bundle.newsroom_id}"
      )
      Sentry.capture_message(
        "BundleMergeService: cross-newsroom merge attempted",
        level: :error,
        extra: {
          source_bundle_id: bundle.id,
          source_newsroom_id: bundle.newsroom_id,
          anchor_bundle_id: @anchor_bundle.id,
          anchor_newsroom_id: @anchor_bundle.newsroom_id,
          group_id: @group.id
        }
      ) if defined?(Sentry)
      raise "BundleMergeService: cross-newsroom merge refused (bundle##{bundle.id} -> anchor##{@anchor_bundle.id})"
    end

    # Copy unique items (uses shared method on ContentBundle)
    copied_ids = @anchor_bundle.copy_items_from!(bundle)

    # Mark the source bundle as merged into anchor
    bundle.update!(merged_into: @anchor_bundle, merged_at: Time.current)

    # Archive the candidate's post (merged, not rejected by admin judgment)
    if bundle.post&.draft?
      bundle.post.update!(status: "archived")
    end

    candidate.update!(status: :merged)

    # Audit log (non-fatal — merge already succeeded in transaction)
    begin
      DedupMergeLog.create!(
        source_bundle: bundle,
        target_bundle: @anchor_bundle,
        action: "merged",
        similarity_score: candidate.similarity_score,
        reason: "Admin merge by #{@merged_by&.email_address}",
        copied_source_ids: copied_ids
      )
    rescue => e
      Rails.logger.warn("BundleMergeService: audit log write failed: #{e.message}")
    end
  end
end
