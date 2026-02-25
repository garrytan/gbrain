require "test_helper"

class Admin::BallotpediaImportsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @non_admin = users(:verified_user)
    sign_in_as @admin
  end

  # ── Access control ──

  test "non-admin is redirected from index" do
    sign_in_as @non_admin
    get admin_ballotpedia_imports_path
    assert_redirected_to root_path
  end

  # ── Index ──

  test "index renders successfully" do
    get admin_ballotpedia_imports_path
    assert_response :success
    assert_match "Ballotpedia Import", response.body
  end

  test "index shows import history" do
    import = BallotpediaImport.create!(
      user: @admin,
      urls: ["https://ballotpedia.org/test"],
      status: "complete",
      races_created: 3,
      candidates_created: 10
    )

    get admin_ballotpedia_imports_path
    assert_response :success
    assert_match "3", response.body
  end

  # ── Create ──

  test "create with valid ballotpedia URLs creates import and enqueues job" do
    assert_enqueued_with(job: BallotpediaImportJob) do
      post admin_ballotpedia_imports_path, params: {
        urls: "https://ballotpedia.org/City_elections_in_San_Francisco\nhttps://ballotpedia.org/Some_other_page"
      }
    end

    import = BallotpediaImport.last
    assert_equal 2, import.urls.size
    assert_equal @admin, import.user
    assert_redirected_to admin_ballotpedia_import_path(import)
  end

  test "create with non-ballotpedia URLs is rejected" do
    post admin_ballotpedia_imports_path, params: {
      urls: "https://example.com/not-ballotpedia"
    }

    assert_redirected_to admin_ballotpedia_imports_path
    assert_match "ballotpedia.org", flash[:alert]
  end

  test "create with blank URLs is rejected" do
    post admin_ballotpedia_imports_path, params: { urls: "" }

    assert_redirected_to admin_ballotpedia_imports_path
    assert_match "at least one", flash[:alert]
  end

  test "create deduplicates URLs" do
    assert_enqueued_with(job: BallotpediaImportJob) do
      post admin_ballotpedia_imports_path, params: {
        urls: "https://ballotpedia.org/test\nhttps://ballotpedia.org/test\nhttps://ballotpedia.org/other"
      }
    end

    import = BallotpediaImport.last
    assert_equal 2, import.urls.size
  end

  # ── Show ──

  test "show renders import details" do
    import = BallotpediaImport.create!(
      user: @admin,
      urls: ["https://ballotpedia.org/test"],
      status: "complete",
      results: [{
        "url" => "https://ballotpedia.org/test",
        "status" => "complete",
        "page_title" => "City elections in SF",
        "races" => [{ "race_id" => 1, "name" => "Mayor", "candidates_imported" => 3 }],
        "elections" => [{ "election_id" => 1, "election_name" => "Nov 2026" }],
        "errors" => []
      }]
    )

    get admin_ballotpedia_import_path(import)
    assert_response :success
    assert_match "City elections in SF", response.body
    assert_match "Mayor", response.body
  end

  # ── Import Status (JSON) ──

  test "import_status returns JSON" do
    import = BallotpediaImport.create!(
      user: @admin,
      urls: ["https://ballotpedia.org/test"],
      status: "processing",
      races_created: 2,
      candidates_created: 5
    )

    get import_status_admin_ballotpedia_import_path(import), headers: { "Accept" => "application/json" }
    assert_response :success

    json = JSON.parse(response.body)
    assert_equal "processing", json["status"]
    assert_equal 2, json["races_created"]
    assert_equal 5, json["candidates_created"]
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
