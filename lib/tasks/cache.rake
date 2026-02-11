namespace :cache do
  desc "Clear page caches (homepage + all post show pages)"
  task clear_pages: :environment do
    Rails.cache.delete(Post::HOMEPAGE_CACHE_KEY)
    count = 0
    Post.published.select(:id, :slug).find_each do |post|
      Rails.cache.delete(Post.show_cache_key(post.slug))
      count += 1
    end
    puts "Cleared homepage cache + #{count} post show caches"
  end
end
