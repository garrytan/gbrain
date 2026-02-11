namespace :cache do
  desc "Clear page caches (homepage + all post show pages)"
  task clear_pages: :environment do
    Rails.cache.delete(Post::HOMEPAGE_CACHE_KEY)
    count = 0
    Permaslug.where(primary: true).joins(:post).where(posts: { status: "published" }).find_each do |ps|
      Rails.cache.delete(Post.show_cache_key(ps.slug))
      count += 1
    end
    puts "Cleared homepage cache + #{count} post show caches"
  end
end
