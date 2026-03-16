require "test_helper"

class PostNoteTest < ActiveSupport::TestCase
  test "valid with just post and author" do
    note = PostNote.new(post: posts(:draft_post), author: users(:admin_user))
    assert note.valid?
  end

  test "valid with body and priority" do
    note = PostNote.new(
      post: posts(:draft_post),
      author: users(:admin_user),
      body: "Needs work",
      priority: 3
    )
    assert note.valid?
  end

  test "invalid without post" do
    note = PostNote.new(author: users(:admin_user))
    assert_not note.valid?
  end

  test "invalid without author" do
    note = PostNote.new(post: posts(:draft_post))
    assert_not note.valid?
  end

  test "valid with priority 1 through 5" do
    (1..5).each do |p|
      note = PostNote.new(post: posts(:draft_post), author: users(:admin_user), priority: p)
      assert note.valid?, "Expected priority #{p} to be valid"
    end
  end

  test "valid with nil priority" do
    note = PostNote.new(post: posts(:draft_post), author: users(:admin_user), priority: nil)
    assert note.valid?
  end

  test "invalid with priority 0" do
    note = PostNote.new(post: posts(:draft_post), author: users(:admin_user), priority: 0)
    assert_not note.valid?
    assert note.errors[:priority].any?
  end

  test "invalid with priority 6" do
    note = PostNote.new(post: posts(:draft_post), author: users(:admin_user), priority: 6)
    assert_not note.valid?
    assert note.errors[:priority].any?
  end

  test "invalid with body exceeding 5000 characters" do
    note = PostNote.new(post: posts(:draft_post), author: users(:admin_user), body: "x" * 5001)
    assert_not note.valid?
    assert_includes note.errors[:body], "is too long (maximum is 5000 characters)"
  end

  test "strips blank body to nil" do
    note = PostNote.create!(post: posts(:draft_post), author: users(:garry_tan), body: "   ")
    assert_nil note.body
  end

  test "strips whitespace from body" do
    note = PostNote.create!(post: posts(:draft_post), author: users(:garry_tan), body: "  needs work  ")
    assert_equal "needs work", note.body
  end

  test "unique constraint on post_id and author_id" do
    PostNote.create!(post: posts(:draft_post), author: users(:garry_tan))
    duplicate = PostNote.new(post: posts(:draft_post), author: users(:garry_tan))
    assert_raises(ActiveRecord::RecordNotUnique) { duplicate.save!(validate: false) }
  end

  test "resolved? returns false when resolved_at is nil" do
    note = post_notes(:bookmark_on_published)
    assert_not note.resolved?
  end

  test "resolved? returns true when resolved_at is set" do
    note = post_notes(:resolved_bookmark)
    assert note.resolved?
  end

  test "resolve! sets resolved_at and resolved_by" do
    note = post_notes(:bookmark_on_published)
    admin = users(:admin_user)
    note.resolve!(by: admin)
    note.reload
    assert note.resolved?
    assert_equal admin, note.resolved_by
    assert_in_delta Time.current, note.resolved_at, 5.seconds
  end

  test "unresolve! clears resolved_at and resolved_by" do
    note = post_notes(:resolved_bookmark)
    note.unresolve!
    note.reload
    assert_not note.resolved?
    assert_nil note.resolved_by
  end

  test "unresolved scope returns only unresolved notes" do
    unresolved = PostNote.unresolved
    unresolved.each { |n| assert_nil n.resolved_at }
  end

  test "resolved scope returns only resolved notes" do
    resolved = PostNote.resolved
    resolved.each { |n| assert_not_nil n.resolved_at }
  end

  test "newest_first scope orders by created_at desc" do
    notes = PostNote.newest_first
    assert notes.first.created_at >= notes.last.created_at
  end

  test "post.bookmarked_by? returns true when bookmark exists" do
    post = posts(:published_post)
    admin = users(:admin_user)
    assert post.bookmarked_by?(admin)
  end

  test "post.bookmarked_by? returns false when no bookmark" do
    post = posts(:draft_post)
    admin = users(:admin_user)
    assert_not post.bookmarked_by?(admin)
  end

  test "post.bookmark_for returns the note" do
    post = posts(:published_post)
    admin = users(:admin_user)
    note = post.bookmark_for(admin)
    assert_equal post_notes(:bookmark_on_published), note
  end

  test "post.bookmark_for returns nil when no bookmark" do
    post = posts(:draft_post)
    admin = users(:admin_user)
    assert_nil post.bookmark_for(admin)
  end

  test "valid with bookmark_folder" do
    note = PostNote.new(
      post: posts(:draft_post),
      author: users(:admin_user),
      bookmark_folder: bookmark_folders(:editor_review)
    )
    assert note.valid?
  end

  test "bookmark_folder is optional" do
    note = PostNote.new(post: posts(:draft_post), author: users(:admin_user))
    assert note.valid?
    assert_nil note.bookmark_folder
  end

  test "dependent destroy removes notes when post is deleted" do
    post = Post.create!(title: "Temp Post", author: users(:admin_user), status: "draft", visibility: "public")
    PostNote.create!(post: post, author: users(:admin_user), body: "Will be deleted")
    post.destroy!
    assert_equal 0, PostNote.where(post_id: post.id).count
  end
end
