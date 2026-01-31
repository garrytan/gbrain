require "test_helper"

class PostBundleAssociationTest < ActiveSupport::TestCase
  setup do
    @user = users(:admin_user)
    @source = content_sources(:garry_tweet)
    @bundle = ContentBundle.create!(
      root_content_source: @source,
      bundle_type: :single
    )
    @other_bundle = ContentBundle.create!(
      root_content_source: @source,
      bundle_type: :single
    )
    @post = Post.create!(
      title: "Test Post",
      author: @user,
      status: "draft",
      visibility: "public"
    )
  end

  test "validates uniqueness of content_bundle_id scoped to post_id" do
    # Create first association
    assoc1 = PostBundleAssociation.create!(post: @post, content_bundle: @bundle)
    assert assoc1.persisted?

    # Second association with same post and bundle should fail
    assoc2 = PostBundleAssociation.new(post: @post, content_bundle: @bundle)
    assert_not assoc2.valid?
    assert_includes assoc2.errors[:content_bundle_id], "has already been taken"
  end

  test "allows same bundle on different posts" do
    other_post = Post.create!(
      title: "Other Post",
      author: @user,
      status: "draft",
      visibility: "public"
    )

    assoc1 = PostBundleAssociation.create!(post: @post, content_bundle: @bundle)
    assoc2 = PostBundleAssociation.create!(post: other_post, content_bundle: @bundle)

    assert assoc1.persisted?
    assert assoc2.persisted?
  end

  test "post.associated_bundles returns linked bundles" do
    PostBundleAssociation.create!(post: @post, content_bundle: @bundle)
    PostBundleAssociation.create!(post: @post, content_bundle: @other_bundle)

    assert_equal 2, @post.associated_bundles.count
    assert_includes @post.associated_bundles, @bundle
    assert_includes @post.associated_bundles, @other_bundle
  end
end
