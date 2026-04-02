namespace :media do
  desc "Re-generate web variants as WebP for all photo ContentMedia records"
  task backfill_webp_variants: :environment do
    scope = ContentMedia.photos.joins(:file_attachment)
    total = scope.count
    puts "Enqueuing PreprocessWebVariantJob for #{total} photo records..."

    scope.find_each.with_index do |media, i|
      PreprocessWebVariantJob.perform_later(media.id)
      puts "Enqueued #{i + 1}/#{total}" if (i + 1) % 100 == 0
    end

    puts "Done. Enqueued #{total} jobs on :low queue."
  end
end
