namespace :bundle do
  desc "Retroactive dedup: find and merge/flag existing duplicate pending bundles"
  task dedup_pending: :environment do
    dry_run = ENV["DRY_RUN"] != "0"

    puts dry_run ? "DRY RUN (set DRY_RUN=0 to execute)" : "LIVE RUN — will merge/flag bundles"
    puts ""

    # Configurable window: default 72h (2x live pipeline's 36h).
    # Old 7-day behavior via DEDUP_HOURS=168.
    time_range_hours = ENV.fetch("DEDUP_HOURS", "72").to_i
    time_range = time_range_hours.hours
    puts "Time range: #{time_range_hours}h"

    bundles = ContentBundle
      .not_merged
      .joins(:post)
      .where(posts: { status: "draft", generation_status: %w[generated edited] })
      .order(created_at: :asc)
      .includes(:content_bundle_items, :post)

    puts "Scanning #{bundles.count} pending draft bundles..."
    puts ""

    stats = { merged: 0, flagged: 0, no_match: 0, skipped: 0, errors: 0 }

    bundles.find_each do |bundle|
      service = BundleDedupService.new(bundle, time_range_override: time_range)

      if dry_run
        # Dry run: detect but don't execute
        result = detect_only(service, bundle, time_range)
        action = result || :no_match
        stats[action] += 1
      else
        result = service.check!
        stats[result.action] += 1
        puts "  Bundle##{bundle.id} (Post##{bundle.post&.id}): #{result.action} — #{result.reason}"
      end
    rescue => e
      stats[:errors] += 1
      puts "  Bundle##{bundle.id}: ERROR — #{e.class}: #{e.message}"
    end

    puts ""
    puts "Results: #{stats.inspect}"
  end
end

# Dry-run detection: find candidates without executing merges
def detect_only(service, bundle, time_range)
  source_ids = bundle.content_bundle_items.pluck(:content_source_id)
  return :skipped if source_ids.empty?

  candidates = ContentBundle
    .where.not(merged_into_id: nil).or(ContentBundle.where(merged_into_id: nil))
    .where(merged_into_id: nil)
    .joins(:content_bundle_items)
    .where(content_bundle_items: { content_source_id: source_ids })
    .where.not(id: bundle.id)
    .where("content_bundles.created_at > ?", time_range.ago)
    .distinct
    .includes(:post)
    .to_a

  return :no_match if candidates.empty?

  new_source_ids = Set.new(source_ids)
  candidates.each do |candidate|
    candidate_source_ids = Set.new(candidate.content_bundle_items.pluck(:content_source_id))
    shared = new_source_ids & candidate_source_ids
    overlap = shared.size.to_f / new_source_ids.size

    if overlap >= 0.5
      target_post = candidate.post
      bookmarked = target_post && PostNote.where(post_id: target_post.id).unresolved.exists?
      action = bookmarked ? :flagged : :merged
      puts "  Bundle##{bundle.id} → #{action} into Bundle##{candidate.id} " \
           "(overlap: #{(overlap * 100).round}%, post: #{target_post&.title&.truncate(50)})"
      return action
    end
  end

  :no_match
end
