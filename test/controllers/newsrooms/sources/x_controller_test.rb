# frozen_string_literal: true

require "test_helper"

class Newsrooms::Sources::XControllerTest < ActionDispatch::IntegrationTest
  setup do
    @newsroom = newsrooms(:garrys_list)
    @other_newsroom = newsrooms(:root_access)
    @admin = users(:garry_tan)
    @x_account = x_accounts(:growsf)
    # Reset to a known state: only growsf is joined to @newsroom. Tests build from there.
    NewsroomXAccount.where(newsroom: @newsroom).where.not(x_account: @x_account).destroy_all
    @join = NewsroomXAccount.find_or_create_by!(newsroom: @newsroom, x_account: @x_account)
    sign_in_as @admin
  end

  # -- Auth --

  test "unauthenticated redirected" do
    sign_out
    get newsrooms_sources_x_index_path(@newsroom)
    assert_response :redirect
  end

  test "non-admin denied on index" do
    author = users(:applicant_user)
    @newsroom.newsroom_memberships.create!(user: author, role: "author")
    sign_in_as author
    get newsrooms_sources_x_index_path(@newsroom)
    assert_response :redirect
  end

  test "non-admin denied on create" do
    author = users(:applicant_user)
    @newsroom.newsroom_memberships.create!(user: author, role: "author")
    sign_in_as author
    post newsrooms_sources_x_index_path(@newsroom),
      params: { newsroom_x_account: { username: "newhandle" } }
    assert_response :redirect
    assert_not XAccount.exists?(username: "newhandle")
  end

  test "newsroom-role admin (non-super-admin) can access" do
    nr_admin = users(:regular_user)
    refute nr_admin.admin?, "fixture must not be a super-admin"
    membership = @newsroom.newsroom_memberships.find_or_initialize_by(user: nr_admin)
    membership.role = "admin"
    membership.save!
    sign_in_as nr_admin
    get newsrooms_sources_x_index_path(@newsroom)
    assert_response :success
  end

  # -- Index --

  test "index lists handles tracked by this newsroom" do
    get newsrooms_sources_x_index_path(@newsroom)
    assert_response :success
    assert_select "a", text: "@#{@x_account.username}"
  end

  # -- Create --

  test "create with new username creates XAccount and join" do
    assert_difference -> { NewsroomXAccount.count }, 1 do
      assert_difference -> { XAccount.count }, 1 do
        post newsrooms_sources_x_index_path(@newsroom),
          params: { newsroom_x_account: { username: "brandnew" } }
      end
    end
    assert XAccount.find_by(username: "brandnew")
    assert_redirected_to newsrooms_sources_x_index_path(@newsroom)
  end

  test "create strips leading @" do
    post newsrooms_sources_x_index_path(@newsroom),
      params: { newsroom_x_account: { username: "@strippedname" } }
    assert XAccount.find_by(username: "strippedname")
  end

  test "create with existing handle reuses XAccount and creates join" do
    other = x_accounts(:cayimby)
    assert_no_difference -> { XAccount.count } do
      assert_difference -> { NewsroomXAccount.count }, 1 do
        post newsrooms_sources_x_index_path(@newsroom),
          params: { newsroom_x_account: { username: other.username } }
      end
    end
  end

  test "create is idempotent for same newsroom + handle" do
    assert_no_difference -> { NewsroomXAccount.count } do
      post newsrooms_sources_x_index_path(@newsroom),
        params: { newsroom_x_account: { username: @x_account.username } }
    end
    assert_redirected_to newsrooms_sources_x_index_path(@newsroom)
  end

  test "create reactivates an inactive XAccount so it resumes syncing" do
    inactive = XAccount.create!(username: "dormant_handle", active: false)
    post newsrooms_sources_x_index_path(@newsroom),
      params: { newsroom_x_account: { username: inactive.username } }
    assert inactive.reload.active?, "XAccount should be reactivated on re-add"
    assert NewsroomXAccount.find_by(newsroom: @newsroom, x_account: inactive)&.active?
  end

  test "create with blank username shows alert" do
    assert_no_difference -> { XAccount.count } do
      post newsrooms_sources_x_index_path(@newsroom),
        params: { newsroom_x_account: { username: "" } }
    end
    assert_redirected_to new_newsrooms_sources_x_path(@newsroom)
    assert_equal "Enter an X username.", flash[:alert]
  end

  test "create with invalid username format shows alert instead of 500" do
    assert_no_difference -> { XAccount.count } do
      post newsrooms_sources_x_index_path(@newsroom),
        params: { newsroom_x_account: { username: "bad.handle" } }
    end
    assert_redirected_to new_newsrooms_sources_x_path(@newsroom)
    assert_match(/valid X handle/i, flash[:alert])
  end

  test "create with too-long username shows alert instead of 500" do
    assert_no_difference -> { XAccount.count } do
      post newsrooms_sources_x_index_path(@newsroom),
        params: { newsroom_x_account: { username: "a" * 20 } }
    end
    assert_redirected_to new_newsrooms_sources_x_path(@newsroom)
    assert_match(/valid X handle/i, flash[:alert])
  end

  # -- New --

  test "new renders the form" do
    get new_newsrooms_sources_x_path(@newsroom)
    assert_response :success
    assert_select "form[action=?]", newsrooms_sources_x_index_path(@newsroom)
    assert_select "input[name='newsroom_x_account[username]']"
  end

  test "non-admin denied on new" do
    author = users(:applicant_user)
    @newsroom.newsroom_memberships.create!(user: author, role: "author")
    sign_in_as author
    get new_newsrooms_sources_x_path(@newsroom)
    assert_response :redirect
  end

  # -- Show --

  test "show renders details for a tracked handle" do
    get newsrooms_sources_x_path(@newsroom, @join)
    assert_response :success
    assert_select "h1", text: "@#{@x_account.username}"
    assert_select "form[action=?]", newsrooms_sources_x_path(@newsroom, @join)
  end

  test "show of another newsroom's join returns 404" do
    other_join = NewsroomXAccount.find_or_create_by!(newsroom: @other_newsroom, x_account: @x_account)
    get newsrooms_sources_x_path(@newsroom, other_join)
    assert_response :not_found
  end

  # -- Posts --

  test "posts renders posts pulled from the tracked X account" do
    post = create_post_from_x_account(@x_account, title: "Tracked GrowSF Post")
    get newsrooms_sources_x_posts_path(@newsroom, @join)
    assert_response :success
    assert_select "h1", /@#{@x_account.username}/
    assert_match post.title, response.body
  end

  test "posts shows empty state when handle has no posts in this newsroom" do
    get newsrooms_sources_x_posts_path(@newsroom, @join)
    assert_response :success
    assert_select "td", text: "No posts found."
  end

  test "posts of another newsroom's join returns 404" do
    other_join = NewsroomXAccount.find_or_create_by!(newsroom: @other_newsroom, x_account: @x_account)
    get newsrooms_sources_x_posts_path(@newsroom, other_join)
    assert_response :not_found
  end

  test "non-admin denied on posts" do
    author = users(:applicant_user)
    @newsroom.newsroom_memberships.create!(user: author, role: "author")
    sign_in_as author
    get newsrooms_sources_x_posts_path(@newsroom, @join)
    assert_response :redirect
  end

  test "unauthenticated redirected from posts" do
    sign_out
    get newsrooms_sources_x_posts_path(@newsroom, @join)
    assert_response :redirect
  end

  # -- Sync (status + create) --

  test "sync GET renders status page for the join's account" do
    get newsrooms_sources_x_sync_path(@newsroom, @join)
    assert_response :success
    assert_select "h1", /@#{@x_account.username}/
  end

  test "sync GET surfaces stuck and failed ingestions in Needs Attention; hides healthy ones" do
    stuck = XPost.create!(x_account: @x_account, tweet_id: "needs_stuck", author_username: @x_account.username,
      text: "stuck tweet", tweeted_at: 3.hours.ago,
      processing_step: "evaluating", processing_attempted_at: 3.hours.ago)
    XPostIngestion.create!(x_post: stuck, newsroom: @newsroom,
      processing_step: "evaluating", processing_attempted_at: 3.hours.ago)

    failed = XPost.create!(x_account: @x_account, tweet_id: "needs_failed", author_username: @x_account.username,
      text: "failed tweet", tweeted_at: 1.hour.ago,
      processing_step: "failed")
    XPostIngestion.create!(x_post: failed, newsroom: @newsroom,
      processing_step: "failed", processing_error: "boom")

    healthy = XPost.create!(x_account: @x_account, tweet_id: "needs_healthy", author_username: @x_account.username,
      text: "in-flight tweet", tweeted_at: 10.minutes.ago,
      processing_step: "evaluating", processing_attempted_at: 10.minutes.ago)
    XPostIngestion.create!(x_post: healthy, newsroom: @newsroom,
      processing_step: "evaluating", processing_attempted_at: 10.minutes.ago)

    done = XPost.create!(x_account: @x_account, tweet_id: "needs_done", author_username: @x_account.username,
      text: "complete tweet", tweeted_at: 1.day.ago,
      processing_step: "complete")
    XPostIngestion.create!(x_post: done, newsroom: @newsroom, processing_step: "complete")

    get newsrooms_sources_x_sync_path(@newsroom, @join)
    assert_response :success

    body = response.body
    assert_match(/needs_stuck/, body, "stuck ingestion (active step >2h) must surface")
    assert_match(/needs_failed/, body, "failed ingestion must surface")
    refute_match(/needs_healthy/, body, "in-flight ingestion <2h must NOT surface")
    refute_match(/needs_done/, body, "complete ingestion must NOT surface")
  end

  test "sync POST enqueues XIngestionJob scoped to this newsroom" do
    assert_enqueued_with(job: XIngestionJob, args: [@x_account.id, { newsroom_id: @newsroom.id }]) do
      post newsrooms_sources_x_sync_path(@newsroom, @join)
    end
    assert_redirected_to newsrooms_sources_x_sync_path(@newsroom, @join)
  end

  test "sync of another newsroom's join returns 404" do
    other_join = NewsroomXAccount.find_or_create_by!(newsroom: @other_newsroom, x_account: @x_account)
    get newsrooms_sources_x_sync_path(@newsroom, other_join)
    assert_response :not_found
  end

  test "non-admin denied on sync GET" do
    author = users(:applicant_user)
    @newsroom.newsroom_memberships.create!(user: author, role: "author")
    sign_in_as author
    get newsrooms_sources_x_sync_path(@newsroom, @join)
    assert_response :redirect
  end

  test "non-admin denied on sync POST" do
    author = users(:applicant_user)
    @newsroom.newsroom_memberships.create!(user: author, role: "author")
    sign_in_as author
    assert_no_enqueued_jobs only: XIngestionJob do
      post newsrooms_sources_x_sync_path(@newsroom, @join)
    end
    assert_response :redirect
  end

  # -- Sync retry --

  test "retry POST enqueues a scoped ProcessJob for the ingestion's tweet" do
    xpost = XPost.create!(x_account: @x_account, tweet_id: "999000111", author_username: @x_account.username,
      text: "stuck tweet", tweeted_at: 3.hours.ago, processing_step: "ingesting", processing_attempted_at: 3.hours.ago)
    ingestion = XPostIngestion.create!(x_post: xpost, newsroom: @newsroom,
      processing_step: "ingesting", processing_attempted_at: 3.hours.ago)
    expected_key = "#{@newsroom.id}:#{xpost.tweet_id}"
    assert_enqueued_with(
      job: ProcessJob,
      args: [xpost.id, expected_key, { newsroom_id: @newsroom.id }]
    ) do
      post retry_newsrooms_sources_x_sync_path(@newsroom, @join, ingestion_id: ingestion.id)
    end
    assert_redirected_to newsrooms_sources_x_sync_path(@newsroom, @join)
  end

  test "retry of a cross-newsroom ingestion returns 404" do
    xpost = XPost.create!(x_account: @x_account, tweet_id: "999000222", author_username: @x_account.username,
      text: "other newsroom", tweeted_at: 3.hours.ago, processing_step: "failed")
    other_ingestion = XPostIngestion.create!(x_post: xpost, newsroom: @other_newsroom,
      processing_step: "failed")
    assert_no_enqueued_jobs only: ProcessJob do
      post retry_newsrooms_sources_x_sync_path(@newsroom, @join, ingestion_id: other_ingestion.id)
    end
    assert_response :not_found
  end

  test "retry of a cross-account ingestion returns 404" do
    other_account = XAccount.create!(username: "other_handle_#{SecureRandom.hex(4)}", active: true)
    xpost = XPost.create!(x_account: other_account, tweet_id: "999000333", author_username: other_account.username,
      text: "wrong account", tweeted_at: 3.hours.ago, processing_step: "failed")
    ingestion = XPostIngestion.create!(x_post: xpost, newsroom: @newsroom, processing_step: "failed")
    assert_no_enqueued_jobs only: ProcessJob do
      post retry_newsrooms_sources_x_sync_path(@newsroom, @join, ingestion_id: ingestion.id)
    end
    assert_response :not_found
  end

  test "non-admin denied on retry" do
    author = users(:applicant_user)
    @newsroom.newsroom_memberships.create!(user: author, role: "author")
    sign_in_as author
    xpost = XPost.create!(x_account: @x_account, tweet_id: "999000444", author_username: @x_account.username,
      text: "stuck", tweeted_at: 3.hours.ago, processing_step: "failed")
    ingestion = XPostIngestion.create!(x_post: xpost, newsroom: @newsroom, processing_step: "failed")
    assert_no_enqueued_jobs only: ProcessJob do
      post retry_newsrooms_sources_x_sync_path(@newsroom, @join, ingestion_id: ingestion.id)
    end
    assert_response :redirect
  end

  # -- Destroy --

  test "destroy removes the join row" do
    assert_difference -> { NewsroomXAccount.count }, -1 do
      delete newsrooms_sources_x_path(@newsroom, @join)
    end
  end

  test "destroy does NOT delete the XAccount" do
    assert_no_difference -> { XAccount.count } do
      delete newsrooms_sources_x_path(@newsroom, @join)
    end
  end

  test "destroy of another newsroom's join returns 404" do
    other_join = NewsroomXAccount.find_or_create_by!(newsroom: @other_newsroom, x_account: @x_account)
    assert_no_difference -> { NewsroomXAccount.count } do
      delete newsrooms_sources_x_path(@newsroom, other_join)
    end
    assert_response :not_found
  end

  private

  # Builds the chain Post → ContentBundle → ContentSource → XPost → XAccount
  # required for Post.from_x_account scope to find the post.
  def create_post_from_x_account(x_account, title:)
    tweet_id = "ctrl_test_#{SecureRandom.hex(6)}"
    source = ContentSource.create!(
      source_url: "https://x.com/#{x_account.username}/status/#{tweet_id}",
      source_type: :tweet,
      raw_content: "tweet content for #{title}"
    )
    XPost.create!(
      tweet_id: tweet_id,
      x_account: x_account,
      content_source: source,
      author_username: x_account.username,
      text: "tweet content",
      tweeted_at: 1.day.ago
    )
    bundle = ContentBundle.create!(root_content_source: source, bundle_type: :single)
    Post.create!(
      title: title,
      newsroom: @newsroom,
      author: @admin,
      status: "published",
      visibility: "public",
      published_at: 1.hour.ago,
      content_bundle: bundle
    )
  end
end
