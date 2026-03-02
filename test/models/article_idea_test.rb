require "test_helper"

class ArticleIdeaTest < ActiveSupport::TestCase
  # ─── Validations ─────────────────────────────────────────────

  test "valid with body and user" do
    idea = ArticleIdea.new(user: users(:verified_user), body: "Write about housing reform")
    assert idea.valid?
  end

  test "invalid without body" do
    idea = ArticleIdea.new(user: users(:verified_user), body: nil)
    assert_not idea.valid?
    assert_includes idea.errors[:body], "can't be blank"
  end

  test "invalid with blank body" do
    idea = ArticleIdea.new(user: users(:verified_user), body: "")
    assert_not idea.valid?
    assert_includes idea.errors[:body], "can't be blank"
  end

  test "belongs to user" do
    idea = article_ideas(:pending_idea)
    assert_equal users(:verified_user), idea.user
  end

  test "optionally belongs to post" do
    idea = article_ideas(:pending_idea)
    assert_nil idea.post

    idea_with_post = article_ideas(:generated_idea)
    assert_not_nil idea_with_post.post
  end

  # ─── Default status ─────────────────────────────────────────

  test "defaults to pending status" do
    idea = ArticleIdea.create!(user: users(:verified_user), body: "New idea")
    assert_equal "pending", idea.status
  end

  # ─── Status enum ─────────────────────────────────────────────

  test "status enum includes all expected values" do
    expected = %w[pending enriching enriched generating generated skipped failed]
    assert_equal expected.sort, ArticleIdea.statuses.keys.sort
  end

  test "status predicate methods work" do
    assert article_ideas(:pending_idea).pending?
    assert article_ideas(:enriching_idea).enriching?
    assert article_ideas(:enriched_idea).enriched?
    assert article_ideas(:generating_idea).generating?
    assert article_ideas(:generated_idea).generated?
    assert article_ideas(:skipped_idea).skipped?
    assert article_ideas(:failed_idea).failed?
  end

  # ─── Status transitions ────────────────────────────────────

  test "pending to enriching" do
    idea = article_ideas(:pending_idea)
    idea.update!(status: "enriching")
    assert idea.enriching?
  end

  test "enriching to enriched" do
    idea = article_ideas(:enriching_idea)
    idea.update!(status: "enriched", enrichment_data: { clusters: [] })
    assert idea.enriched?
  end

  test "enriching to failed" do
    idea = article_ideas(:enriching_idea)
    idea.update!(status: "failed")
    assert idea.failed?
  end

  test "enriched to generating" do
    idea = article_ideas(:enriched_idea)
    post = posts(:draft_post)
    idea.update!(status: "generating", post: post)
    assert idea.generating?
    assert_equal post, idea.post
  end

  test "generating to generated" do
    idea = article_ideas(:generating_idea)
    idea.update!(status: "generated")
    assert idea.generated?
  end

  test "pending to skipped" do
    idea = article_ideas(:pending_idea)
    idea.update!(status: "skipped")
    assert idea.skipped?
  end

  test "skipped back to enriching (unskip)" do
    idea = article_ideas(:skipped_idea)
    idea.update!(status: "enriching")
    assert idea.enriching?
  end

  # ─── Scopes ─────────────────────────────────────────────────

  test "needs_review returns enriched ideas without admin_read_at" do
    results = ArticleIdea.needs_review

    # enriched_unread_idea has status=enriched and admin_read_at=nil
    assert_includes results, article_ideas(:enriched_unread_idea)

    # enriched_read_idea has status=enriched but admin_read_at is set
    assert_not_includes results, article_ideas(:enriched_read_idea)

    # pending_idea is not enriched
    assert_not_includes results, article_ideas(:pending_idea)

    # generated_idea is not enriched
    assert_not_includes results, article_ideas(:generated_idea)

    # skipped_idea is not enriched
    assert_not_includes results, article_ideas(:skipped_idea)
  end

  test "for_inbox excludes generating, generated, and skipped ideas" do
    results = ArticleIdea.for_inbox

    # Should include pending, enriching, enriched, failed
    assert_includes results, article_ideas(:pending_idea)
    assert_includes results, article_ideas(:enriching_idea)
    assert_includes results, article_ideas(:enriched_idea)
    assert_includes results, article_ideas(:failed_idea)

    # Should exclude generating (post in progress), generated, and skipped
    assert_not_includes results, article_ideas(:generating_idea)
    assert_not_includes results, article_ideas(:generated_idea)
    assert_not_includes results, article_ideas(:skipped_idea)
  end

  # ─── Associations ───────────────────────────────────────────

  test "user has_many article_ideas" do
    user = users(:verified_user)
    assert user.article_ideas.count > 0
    assert_kind_of ArticleIdea, user.article_ideas.first
  end

  test "destroying user destroys article ideas" do
    user = User.create!(email_address: "disposable@example.com", name: "Disposable")
    idea = user.article_ideas.create!(body: "Will be destroyed")

    assert_difference "ArticleIdea.count", -1 do
      user.destroy!
    end
  end

  # ─── enrichment_data ────────────────────────────────────────

  test "enrichment_data defaults to empty hash" do
    idea = ArticleIdea.create!(user: users(:verified_user), body: "Test idea")
    assert_equal({}, idea.enrichment_data)
  end

  test "enrichment_data stores JSON" do
    data = { "clusters" => [{ "headline" => "Test", "articles" => [] }], "query" => "test", "article_count" => 0 }
    idea = ArticleIdea.create!(user: users(:verified_user), body: "Test", enrichment_data: data)
    idea.reload
    assert_equal data, idea.enrichment_data
  end
end
