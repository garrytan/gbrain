namespace :cache do
  desc "Clear page caches (homepage + all post show pages)"
  task clear_pages: :environment do
    count = Post.clear_all_page_caches
    puts "Cleared homepage cache + #{count} post show caches"
  rescue ActiveRecord::StatementInvalid => e
    puts "Skipping cache clear (tables not ready): #{e.message}"
  end
end
