namespace :feed do
  desc "Backfill ContentBundles for all feedable content sources"
  task backfill_bundles: :environment do
    source_types = ContentBundleBuilder::FEEDABLE_SOURCE_TYPES

    puts "Backfilling ContentBundles for source types: #{source_types.join(', ')}"

    total = ContentSource.where(source_type: source_types).count
    processed = 0
    created = 0
    skipped = 0

    ContentSource.where(source_type: source_types).find_each do |source|
      processed += 1

      # Check if bundle already exists
      existing = ContentBundle.joins(:content_bundle_items)
        .where(content_bundle_items: { content_source_id: source.id, role: :root })
        .exists?

      if existing
        skipped += 1
      else
        bundle = ContentBundleBuilder.new(source).build
        created += 1 if bundle
      end

      if processed % 100 == 0
        puts "Progress: #{processed}/#{total} (created: #{created}, skipped: #{skipped})"
      end
    end

    puts "Done! Processed: #{processed}, Created: #{created}, Skipped: #{skipped}"
  end
end
