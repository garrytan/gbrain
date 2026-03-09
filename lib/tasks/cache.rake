namespace :cache do
  desc "Clear page caches (homepage + all post show pages)"
  task clear_pages: :environment do
    Post.clear_all_page_caches
    puts "Cleared homepage, feed, and post show caches"
  rescue ActiveRecord::StatementInvalid => e
    puts "Skipping cache clear (tables not ready): #{e.message}"
  end
end
