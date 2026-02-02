namespace :fix do
  desc "Fix XPosts incorrectly marked complete when post generation failed"
  task generation_status: :environment do
    puts "Looking for XPosts marked complete with failed posts..."

    bad_xposts = XPost.where(processing_step: "complete")
                      .joins(:post)
                      .where(posts: { generation_status: "failed" })

    count = bad_xposts.count
    puts "Found #{count} XPosts with incorrect status"

    if count == 0
      puts "Nothing to fix!"
      exit 0
    end

    bad_xposts.find_each.with_index do |xpost, idx|
      puts "[#{idx + 1}/#{count}] Fixing XPost##{xpost.id} (Post##{xpost.post_id})"
      xpost.update!(
        processing_step: :failed,
        processing_error: "Post generation failed (fixed by rake task)"
      )
    end

    puts ""
    puts "Done! Fixed #{count} XPosts."
  end
end
